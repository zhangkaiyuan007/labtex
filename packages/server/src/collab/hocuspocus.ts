// The collaboration server (ARCH §5.1, §5.4): Hocuspocus behind crossws on core's own HTTP server, the
// hooks that tie it to labtex (sessions, roles, persistence, presence, NetPing), and CollabAdmin.
//
// Wiring follows Hocuspocus 4.7.1 packages/server/src/Server.ts (MIT): crossws hands each socket to
// handleConnection(), messages and closes go to the ClientConnection, and a WebSocket pong counts as
// activity (touch()), so a healthy but silent client never hits Hocuspocus' idle timeout.
//
// Persistence (§3.4): every inbound update is appended to doc_updates synchronously in onChange; the
// debounced onStoreDocument merges them into doc_state and deletes the merged rows in one transaction.
// When a write fails (disk full), the document is marked unsaved: it stays loaded after its last client
// leaves (beforeUnloadDocument refuses), and a timer retries the store every storeRetryMs until it succeeds —
// otherwise the edit would survive only in the browsers' local copies.

/** How often a document whose store failed is stored again (CollabOptions.storeRetryMs). */
export const STORE_RETRY_MS = 15_000;

import type * as http from 'node:http';
import type { Duplex } from 'node:stream';
import { Hocuspocus, type Connection, type Document, type Extension } from '@hocuspocus/server';
import {
  AWARENESS_STATE_MAX_BYTES, awarenessColors, can, fileDoc, parseDocName, parseNetPing, presenceDoc, ProjectPresenceStateSchema,
  WS_MAX_PAYLOAD_BYTES, YDOC_TEXT,
  type AwarenessUser, type NetPong, type ProjectPresenceState, type ProjectRole,
} from '@labtex/shared';
import crossws from 'crossws/adapters/node';
import * as Y from 'yjs';
import type { CollabAdmin, Deps } from '../contracts.ts';
import { clientIpOf } from '../http/client-ip.ts';
import { originAllowed } from '../http/middleware.ts';
import { sessionFromCookieHeader } from '../http/session.ts';
import { log as rootLog } from '../log.ts';
import { sha256hex } from '../storage/blobs.ts';
import { isDbClosed } from './db-closed.ts';
import { LabtexDocService } from './docs.ts';
import { CollabPresence, InputStamps } from './presence.ts';
import { changedChars, originReason, originUserId, pruneRecent } from './text.ts';

const log = rootLog.child({ module: 'collab' });

/** What onAuthenticate establishes for a connection (§5.4). */
export interface CollabContext {
  userId: number;
  sessionId: number;
  projectId: number;
  fileId: number | null;
  role: ProjectRole;
  user: AwarenessUser;
}

/**
 * crossws heartbeat (§5.1, latency-verify.md G9): a ping every IDLE_TIMEOUT_S seconds, and a socket that did
 * not answer the previous one is terminated — a dead connection is gone within 20–40 s, and the pings keep
 * idle connections alive through proxies (REQUIREMENTS: WebSocket ping ≤ 25 s; Cloudflare drops ~100 s).
 */
export const COLLAB_IDLE_TIMEOUT_S = 20;

/**
 * permessage-deflate for /collab: on. Measured (deflate-measure.test.ts, docs/wp/WP3.md): the first sync of
 * a 70–680 KB document goes over the wire 2.2–2.4× smaller — 37–386 KiB less per cold open, hundreds of ms
 * on a slow link. Nothing else on the way compresses WebSocket frames: TLS does not, and HTTP-level
 * compression (Caddy's `encode`, CDNs) never sees them. Keystroke latency A → B on localhost does not move
 * beyond noise (p50 about 1 ms either way): messages below 1 KiB — keystrokes, awareness, NetPing — are sent
 * as they are. Level 3 and no context takeover keep the CPU and the per-socket zlib memory small (ws limits
 * concurrent zlib jobs to 10).
 */
export const COLLAB_PER_MESSAGE_DEFLATE = true;
export const COLLAB_DEFLATE_OPTIONS = { threshold: 1024, zlibDeflateOptions: { level: 3 }, serverNoContextTakeover: true } as const;

export interface CollabOptions {
  /** crossws idleTimeout in seconds (default COLLAB_IDLE_TIMEOUT_S). Tests shorten it. */
  idleTimeoutS?: number;
  /** Hocuspocus' own idle close in ms (default 60 000). */
  timeoutMs?: number;
  /** permessage-deflate (default COLLAB_PER_MESSAGE_DEFLATE). */
  perMessageDeflate?: boolean;
  /** Presence summary timings (tests). */
  presence?: { throttleMs?: number; idleScanMs?: number };
  /** Retry interval for a document whose store failed (default STORE_RETRY_MS). Tests shorten it. */
  storeRetryMs?: number;
}

/** The crossws options /collab is served with (exported so the configuration itself can be tested). */
export function crosswsOptions(opts: Pick<CollabOptions, 'idleTimeoutS' | 'perMessageDeflate'> = {}) {
  return {
    // Top-level adapter option, in seconds — not part of serverOptions (that is the `ws` server's config).
    idleTimeout: opts.idleTimeoutS ?? COLLAB_IDLE_TIMEOUT_S,
    serverOptions: {
      maxPayload: WS_MAX_PAYLOAD_BYTES,
      ...((opts.perMessageDeflate ?? COLLAB_PER_MESSAGE_DEFLATE) ? { perMessageDeflate: { ...COLLAB_DEFLATE_OPTIONS } } : {}),
    },
  };
}

/** Thrown from onAuthenticate; Hocuspocus answers with permission-denied and this reason. */
function denied(reason: 'unauthenticated' | 'forbidden'): Error {
  return Object.assign(new Error(reason), { reason });
}


/**
 * Awareness entries a connection may write (§5.4: no impersonation, no flooding). A provider has one
 * awareness client id per document, so a connection may set or remove:
 *   - ids it introduced itself (Hocuspocus records them per connection: `document.connections`);
 *   - ids held by another connection of the same user — a tab that reconnected before the server noticed
 *     its old socket die keeps its client id, and must not freeze for the 20–40 s until that one is gone;
 *   - one id nobody holds, while it has none: its own first state (or the first after a removal).
 * Anything else — other people's states, or a flood of invented ids — is deleted from the update in place.
 */
function dropForeignClients(
  document: Document, connection: Connection, userId: number, states: Map<number, unknown>, removedClients: Set<number>,
): void {
  const mine: ReadonlySet<number> = document.connections.get(connection)?.clients ?? new Set<number>();
  let canClaim = mine.size === 0;
  // Who holds the other ids, built once per update (a flood frame must not cost ids × connections).
  let others: Map<number, number | undefined> | null = null;
  /** true / false for an id some connection holds (this user's or not); null for an id nobody holds. */
  const held = (clientId: number): boolean | null => {
    if (mine.has(clientId)) return true;
    if (!others) {
      others = new Map();
      for (const [other, { clients }] of document.connections) {
        if (other === connection) continue;
        const owner = (other.context as CollabContext | undefined)?.userId;
        for (const id of clients) others.set(id, owner);
      }
    }
    return others.has(clientId) ? others.get(clientId) === userId : null;
  };
  for (const clientId of [...states.keys()]) {
    let ok = held(clientId);
    if (ok === null) {
      ok = canClaim;
      canClaim = false;
    }
    if (!ok) states.delete(clientId);
  }
  // Removing an id nobody holds changes nothing; only the connection's own (or its user's) may go.
  for (const clientId of [...removedClients]) if (held(clientId) !== true) removedClients.delete(clientId);
}

/** The WebSocket of a Hocuspocus connection (crossws peer.websocket), closable as a whole. */
interface ClosableSocket { close(code?: number, reason?: string): void }

export class Collab {
  readonly hocuspocus: Hocuspocus<CollabContext>;
  readonly docs: LabtexDocService;
  readonly presence: CollabPresence;
  readonly admin: CollabAdmin;
  readonly #deps: Deps;
  readonly #opts: CollabOptions;
  /** lastInputAt of presence states in the server's clock (presence.ts InputStamps). */
  readonly #inputStamps = new InputStamps();
  /** File documents whose latest changes may not be in doc_state (a failed store or log insert) → retry timer. */
  readonly #unsaved = new Map<string, ReturnType<typeof setTimeout> | null>();
  #ws: ReturnType<typeof crossws> | null = null;
  #stopping = false;

  constructor(deps: Deps, opts: CollabOptions = {}) {
    this.#deps = deps;
    this.#opts = opts;
    this.docs = new LabtexDocService(deps, () => this.hocuspocus);
    this.docs.closeFile = fileId => this.closeFile(fileId);
    this.presence = new CollabPresence(deps, {
      states: projectId => this.hocuspocus.documents.get(presenceDoc(projectId))?.awareness.getStates() ?? null,
      projectIds: () => [...this.hocuspocus.documents.keys()].flatMap(name => {
        const dn = parseDocName(name);
        return dn?.kind === 'presence' ? [dn.id] : [];
      }),
    }, opts.presence);
    this.hocuspocus = new Hocuspocus<CollabContext>({
      name: 'labtex',
      quiet: true,
      // The v4 defaults, written out (§5.4).
      timeout: opts.timeoutMs ?? 60_000,
      debounce: 2_000,
      maxDebounce: 10_000,
      unloadImmediately: true,
      // MUST stay 0: broadcasts are only merged within one event-loop turn. A positive value makes every
      // keystroke wait that long before the other editors see it (latency-verify.md G9).
      flushDelay: 0,
      extensions: [this.#hooks()],
    });
    this.admin = {
      disconnectUser: (projectId, userId) => this.disconnectUser(projectId, userId),
      disconnectSession: sessionId => this.disconnectSession(sessionId),
      closeFile: fileId => this.closeFile(fileId),
      shutdown: () => this.shutdown(),
    };
    this.presence.start();
  }

  // ------------------------------------------------------------------------------------------ wiring

  /** Serves `GET /collab` (WebSocket upgrade, §4.4 #86) on core's HTTP server. */
  attach(server: http.Server): void {
    const hp = this.hocuspocus;
    const ws = crossws({
      ...crosswsOptions(this.#opts),
      hooks: {
        open(peer) {
          const c = hp.handleConnection(peer.websocket as never, peer.request as Request);
          (peer as unknown as { _c?: typeof c })._c = c;
          // Count WebSocket pongs as activity: crossws filters its own heartbeat pongs out of its pong hook.
          (peer.websocket as { on?: (event: string, cb: () => void) => void }).on?.('pong', () => c.touch());
        },
        message(peer, m) {
          (peer as unknown as { _c?: { handleMessage(d: Uint8Array): void } })._c?.handleMessage(m.uint8Array());
        },
        close(peer, e) {
          (peer as unknown as { _c?: { handleClose(e: { code?: number; reason?: string }): void } })._c
            ?.handleClose({ code: e.code, reason: e.reason });
        },
        error(peer, err) {
          log.warn('ws error', { peer: peer.id, err: String(err) });
        },
      },
    });
    this.#ws = ws;
    server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      const { pathname } = new URL(req.url ?? '/', 'http://x');
      if (pathname !== '/collab' || !originAllowed(this.#deps.config, req.headers.origin)) {
        log.info('collab upgrade refused', { path: pathname, origin: req.headers.origin ?? null, ip: clientIpOf(req, this.#deps.config) });
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      if (this.#stopping) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        return;
      }
      ws.handleUpgrade(req, socket, head).catch(err => {
        log.warn('collab upgrade failed', { err });
        socket.destroy();
      });
    });
  }

  #hooks(): Extension<CollabContext> {
    const deps = this.#deps;
    const docs = this.docs;
    const presence = this.presence;
    return {
      extensionName: 'labtex',

      onAuthenticate: async ({ documentName, token, requestHeaders, connectionConfig }) => {
        // Browsers send the session cookie with the handshake (token ''); Node tests pass the token itself.
        const sess = token ? deps.sessions.lookup(token) : sessionFromCookieHeader(deps.sessions, requestHeaders.get('cookie'))?.info ?? null;
        if (!sess) throw denied('unauthenticated');
        const dn = parseDocName(documentName);
        const projectId = dn?.kind === 'file' ? this.#textFileProject(dn.id) : dn?.kind === 'presence' ? dn.id : null;
        const role = projectId ? deps.access.projectRole(sess.userId, projectId) : null;
        if (!dn || !projectId || !role) throw denied('forbidden');
        const archived = deps.db.get<{ a: number | null }>(`SELECT archived_at AS a FROM projects WHERE id = ?`, projectId)?.a != null;
        connectionConfig.readOnly = dn.kind === 'presence' ? true : !can(role, 'file.write', { archived });
        const context: CollabContext = {
          userId: sess.userId, sessionId: sess.sessionId, projectId, fileId: dn.kind === 'file' ? dn.id : null, role,
          user: { id: sess.userId, name: sess.user.displayName, colorIndex: sess.user.colorIndex, ...awarenessColors(sess.user.colorIndex) },
        };
        return context;
      },

      onLoadDocument: async ({ documentName, document }) => {
        const dn = parseDocName(documentName);
        if (!dn) throw new Error(`bad document name ${documentName}`);
        if (dn.kind === 'presence') return document;
        const st = deps.db.get<{ ystate: Uint8Array; last_seq: number }>(`SELECT ystate, last_seq FROM doc_state WHERE file_id = ?`, dn.id);
        if (!st) throw new Error('doc_state missing');   // written with the files row (§5.4.1)
        Y.applyUpdate(document, st.ystate);
        // Crash recovery: replay the log rows that were never merged. This runs before Hocuspocus registers
        // its update handler, so none of it reaches onChange or the log again.
        for (const u of deps.db.all<{ payload: Uint8Array }>(
          `SELECT payload FROM doc_updates WHERE file_id = ? AND seq > ? ORDER BY seq`, dn.id, st.last_seq)) {
          Y.applyUpdate(document, u.payload);
        }
        pruneRecent(document, deps.settings.get().editor.recentEditWindowMin, Date.now());
        // The applies above went through the Document's own update handler, which queued them for a batched
        // broadcast (flushDelay 0 = setImmediate). Left alone, that broadcast fires after the first connection
        // has been added and synced, and sends it the whole document a second time (an Update right after the
        // SyncStep2 that already carried it): twice the bytes on every cold open. No connection is attached
        // while the document is loading, so flushing now drops the batch without sending anything.
        document.flush();
        return document;
      },

      afterLoadDocument: async ({ documentName, document }) => {
        const dn = parseDocName(documentName);
        if (dn?.kind !== 'file') return;
        const projectId = docs.projectOfFile(dn.id);
        if (projectId === null) return;
        // Only the text: writes to Y.Array('recent') are not edits (history, auto-compile ignore them).
        document.getText(YDOC_TEXT).observe((evt, tr) => {
          docs.emitChanged({
            projectId, fileId: dn.id, userId: originUserId(tr.origin), kind: 'edit', chars: changedChars(evt.delta), reason: originReason(tr.origin),
          });
        });
      },

      onChange: async ({ documentName, update, transactionOrigin }) => {
        const dn = parseDocName(documentName);
        if (dn?.kind !== 'file' || isDbClosed(deps.db)) return;
        try {
          // Synchronous: in WAL mode an acknowledged keystroke survives a crash (§3.4).
          deps.db.run(`INSERT INTO doc_updates(file_id, payload, user_id, created_at) VALUES (?, ?, ?, ?)`,
            dn.id, update, originUserId(transactionOrigin), Date.now());
        } catch (err) {
          log.error('doc_updates insert failed', { err, documentName });
          this.#markUnsaved(documentName);   // the next successful store writes the whole state
        }
      },

      onStoreDocument: async ({ documentName, document }) => {
        const dn = parseDocName(documentName);
        if (dn?.kind !== 'file' || docs.isDeleting(dn.id)) return;
        if (isDbClosed(deps.db)) return;   // after a simulated crash: the rows stay in doc_updates
        try {
          this.#store(dn.id, document);
        } catch (err) {
          this.#markUnsaved(documentName);
          throw err;                         // Hocuspocus keeps the document in memory and logs it
        }
        this.#clearUnsaved(documentName);
      },

      beforeUnloadDocument: async ({ documentName, document }) => {
        if (!this.#unsaved.has(documentName)) return;
        const dn = parseDocName(documentName);
        if (dn?.kind !== 'file' || docs.isDeleting(dn.id) || isDbClosed(deps.db)) {
          this.#clearUnsaved(documentName);
          return;
        }
        try {
          this.#store(dn.id, document);
          this.#clearUnsaved(documentName);
        } catch (err) {
          log.error('store before unload failed: the document stays loaded', { err, documentName });
          this.#markUnsaved(documentName);
          throw new Error('unsaved changes: the document stays loaded until a store succeeds');
        }
      },

      beforeHandleAwareness: async ({ documentName, context, states, removedClients, document, connection }) => {
        if (!context) return;   // server-side writes
        if (connection) dropForeignClients(document, connection, context.userId, states, removedClients);
        const isPresence = parseDocName(documentName)?.kind === 'presence';
        if (isPresence) for (const clientId of removedClients) this.#inputStamps.forget(documentName, clientId);
        const now = Date.now();
        for (const [clientId, st] of states) {
          if (!st || typeof st !== 'object') continue;
          // Identity is the server's (no impersonation); tabId is the client's.
          st.user = context.user;
          if (isPresence) {
            const r = ProjectPresenceStateSchema.safeParse(st);
            if (!r.success) {
              states.delete(clientId);
              continue;
            }
            this.#sanitizeFileRefs(st as ProjectPresenceState, context.projectId);
            const ps = st as ProjectPresenceState;
            ps.lastInputAt = this.#inputStamps.stamp(documentName, clientId, ps.lastInputAt, now);
          }
          if (Buffer.byteLength(JSON.stringify(st)) > AWARENESS_STATE_MAX_BYTES) states.delete(clientId);
        }
      },

      onAwarenessUpdate: async ({ documentName }) => {
        const dn = parseDocName(documentName);
        if (dn?.kind === 'presence') presence.markDirty(dn.id);
      },

      onDisconnect: async ({ documentName }) => {
        const dn = parseDocName(documentName);
        if (dn?.kind === 'presence') presence.markDirty(dn.id);
      },

      afterUnloadDocument: async ({ documentName }) => {
        const dn = parseDocName(documentName);
        if (dn?.kind === 'presence') {
          this.#inputStamps.forget(documentName);
          presence.markDirty(dn.id);
        }
      },

      onStateless: async ({ connection, documentName, payload }) => {
        // NetPing (§5.5, shared/netq.ts) on the presence document. Read-only connections get stateless
        // messages too (Hocuspocus does not check readOnly for them).
        if (parseDocName(documentName)?.kind !== 'presence') return;
        const ping = parseNetPing(payload);
        if (!ping) return;   // other stateless uses are not ours
        // The pong goes first and synchronously, to this connection only: the client times the round trip.
        connection.sendStateless(JSON.stringify({ t: 'pong', i: ping.i } satisfies NetPong));
        const ctx = connection.context as CollabContext;
        deps.netStats.record(ctx.userId, { rtt: ping.rtt, dlKbps: ping.dlKbps }, Date.now());
      },
    };
  }

  /** A file document's changes may not be persisted: keep it loaded and retry its store until one succeeds. */
  #markUnsaved(documentName: string): void {
    if (this.#unsaved.get(documentName)) return;   // a retry is already scheduled
    const timer = setTimeout(() => this.#retryStore(documentName), this.#opts.storeRetryMs ?? STORE_RETRY_MS);
    timer.unref();
    this.#unsaved.set(documentName, timer);
  }

  #clearUnsaved(documentName: string): void {
    const timer = this.#unsaved.get(documentName);
    if (timer) clearTimeout(timer);
    this.#unsaved.delete(documentName);
  }

  #retryStore(documentName: string): void {
    this.#unsaved.set(documentName, null);
    const document = this.hocuspocus.documents.get(documentName);
    const dn = parseDocName(documentName);
    if (!document || dn?.kind !== 'file' || this.docs.isDeleting(dn.id) || isDbClosed(this.#deps.db)) {
      this.#clearUnsaved(documentName);
      return;
    }
    try {
      this.#store(dn.id, document);
    } catch (err) {
      log.error('store retry failed', { err, documentName });
      this.#markUnsaved(documentName);
      return;
    }
    this.#clearUnsaved(documentName);
    log.info('store retry succeeded', { documentName });
    if (document.getConnectionsCount() === 0) void this.hocuspocus.unloadDocument(document);
  }

  /** onStoreDocument (§5.4): merge into doc_state, drop the merged log rows, refresh files.content_hash. */
  #store(fileId: number, document: Document): void {
    const text = document.getText(YDOC_TEXT).toString();
    const bytes = Buffer.from(text, 'utf8');
    const hash = sha256hex(bytes);
    const now = Date.now();
    const db = this.#deps.db;
    const stored = db.tx(() => {
      const maxSeq = db.get<{ m: number | null }>(`SELECT max(seq) AS m FROM doc_updates WHERE file_id = ?`, fileId)!.m ?? 0;
      const { changes } = db.run(
        `UPDATE doc_state SET ystate = ?, text = ?, text_hash = ?, last_seq = max(last_seq, ?), updated_at = ? WHERE file_id = ?`,
        Y.encodeStateAsUpdate(document), text, hash, maxSeq, now, fileId);
      if (changes === 0) return false;   // the file is gone
      db.run(`DELETE FROM doc_updates WHERE file_id = ? AND seq <= ?`, fileId, maxSeq);
      db.run(`UPDATE files SET content_hash = ?, size = ?, updated_at = ? WHERE id = ?`, hash, bytes.length, now, fileId);
      return true;
    });
    if (!stored) return;
    const maxBytes = this.#deps.settings.get().limits.maxTextFileMb * 1024 * 1024;
    if (bytes.length > maxBytes) log.warn('text file above maxTextFileMb (editing continues)', { fileId, bytes: bytes.length });
    const projectId = this.docs.projectOfFile(fileId);
    if (projectId !== null) this.docs.emitStored({ projectId, fileId, doc: document, text });
  }

  /** The project of a text file, or null (no such file, not text, project deleted). */
  #textFileProject(fileId: number): number | null {
    const r = this.#deps.db.get<{ project_id: number; kind: string; deleted_at: number | null }>(
      `SELECT f.project_id, f.kind, p.deleted_at FROM files f JOIN projects p ON p.id = f.project_id WHERE f.id = ?`, fileId);
    return r && r.kind === 'text' && r.deleted_at === null ? r.project_id : null;
  }

  /** fileId and cursor.fileId must be files of this project; anything else becomes null (no cross-project leaks). */
  #sanitizeFileRefs(st: ProjectPresenceState, projectId: number): void {
    if (st.fileId !== null && this.docs.projectOfFile(st.fileId) !== projectId) st.fileId = null;
    if (st.cursor && this.docs.projectOfFile(st.cursor.fileId) !== projectId) st.cursor = null;
  }

  // ----------------------------------------------------------------------------------- CollabAdmin

  /**
   * Closes the sockets of `userId` that are connected to a document of `projectId` (any project when null).
   * The client reconnects at once and authenticates again, which picks up the new role (or is refused).
   */
  disconnectUser(projectId: number | null, userId: number): void {
    this.#closeSockets(ctx => ctx.userId === userId && (projectId === null || ctx.projectId === projectId), 'access changed');
  }

  disconnectSession(sessionId: number): void {
    this.#closeSockets(ctx => ctx.sessionId === sessionId, 'session ended');
  }

  /** Every connection of a project (archive, channel role change): all reconnect with their new readOnly. */
  disconnectProject(projectId: number): void {
    this.#closeSockets(ctx => ctx.projectId === projectId, 'project changed');
  }

  /** A file is being deleted: close its document's connections and unload it (§5.4.1). */
  closeFile(fileId: number): void {
    this.hocuspocus.closeConnections(fileDoc(fileId));
  }

  /** Flushes every pending onStoreDocument and closes all connections (core shutdown, §10.1). */
  async shutdown(): Promise<void> {
    if (this.#stopping) return;
    this.#stopping = true;
    this.presence.stop();
    for (const timer of this.#unsaved.values()) if (timer) clearTimeout(timer);
    const hp = this.hocuspocus;
    // Closing the document connections runs the last-connection store of every document at once.
    hp.closeConnections();
    hp.flushPendingStores();
    const deadline = Date.now() + 10_000;
    const busy = () => [...hp.documents.values()].some(d => {
      const id = `onStoreDocument-${d.name}`;
      return hp.debouncer.isDebounced(id) || hp.debouncer.isCurrentlyExecuting(id) || d.saveMutex.isLocked();
    });
    while (busy() && Date.now() < deadline) {
      hp.flushPendingStores();
      await new Promise(r => setTimeout(r, 10));
    }
    if (this.#unsaved.size > 0) {
      log.error('shutting down with documents whose last store failed', { documents: [...this.#unsaved.keys()] });
    }
    this.#ws?.closeAll(1001, 'server shutting down', true);
  }

  #closeSockets(match: (ctx: CollabContext) => boolean, reason: string): void {
    const sockets = new Set<ClosableSocket>();
    for (const doc of this.hocuspocus.documents.values()) {
      for (const conn of doc.getConnections()) {
        const ctx = conn.context as CollabContext | undefined;
        if (ctx && match(ctx)) sockets.add(conn.webSocket as ClosableSocket);
      }
    }
    for (const s of sockets) {
      try {
        s.close(4403, reason);
      } catch (err) {
        log.warn('closing a collab socket failed', { err });
      }
    }
  }
}
