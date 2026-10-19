// EventHub (ARCH §2.3, §5.6): the server side of /api/events.
//
// - Every published event gets a sequence number and is stored once in a replay buffer together with
//   its audience, resolved to user ids at publish time, and its optional per-recipient `redact`.
// - Live delivery and Last-Event-ID replay run the same frameFor(): one code path decides what each
//   recipient sees, so a reconnecting client gets exactly what it would have got live.
// - The buffer keeps the newest 4096 events or 10 minutes, whichever is smaller. A reconnect whose
//   Last-Event-ID fell out of it gets `resync{gap}`; one from an earlier process gets `resync{epoch}`;
//   one whose replay would itself exceed the backlog limits gets `resync{overflow}`.
// - Backpressure: a connection whose unsent backlog exceeds 1000 events or 4 MiB is closed. Its reconnect
//   replays what was dropped from the buffer, like any other reconnect.
// - The 25 s ping also carries the current sequence number as an id-only frame (no data, so EventSource
//   updates its last event id without dispatching). A user who receives nothing for a long time thus
//   still resumes from a recent id instead of falling out of the buffer and getting a needless resync.
// - Sequence numbers start at epoch × 1000 (epoch = process start in ms), so ids keep growing across
//   restarts and an id from an earlier process is recognisable without changing the `id: <seq>` frame.

import {
  PRESENCE_OFFLINE_GRACE_MS, SSE_BACKLOG_MAX_BYTES, SSE_BACKLOG_MAX_EVENTS, SSE_PING_MS, SSE_REPLAY_MAX_AGE_MS,
  SSE_REPLAY_MAX_EVENTS,
} from '@labtex/shared';
import type { ServerEvent, TopicKind } from '@labtex/shared';
import type { AccessService, Audience, Db, EventHub, PublishOptions } from '../contracts.ts';
import { log } from '../log.ts';

export interface HubDeps { db: Db; access: AccessService }

export interface HubOptions {
  now?: () => number;
  pingMs?: number;
  replayMaxEvents?: number;
  replayMaxAgeMs?: number;
  backlogMaxEvents?: number;
  backlogMaxBytes?: number;
  presenceGraceMs?: number;
}

export type ResyncReason = Extract<ServerEvent, { type: 'resync' }>['reason'];
export type CloseReason = 'client' | 'session' | 'overflow' | 'server';

interface Buffered {
  seq: number;
  at: number;
  ev: ServerEvent;
  recipients: ReadonlySet<number>;
  redact?: (userId: number) => ServerEvent | null;
  json?: string;                     // JSON of the unredacted event, computed once
}

const encoder = new TextEncoder();

/** Keep-alive comment plus an id-only line: advances the client's Last-Event-ID without an event. */
function pingFrame(seq: number): string {
  return `: ping\nid: ${seq}\n\n`;
}

function frame(id: number | null, type: string, json: string): string {
  return `${id === null ? '' : `id: ${id}\n`}event: ${type}\ndata: ${json}\n\n`;
}

/**
 * One open /api/events response. Frames queue here until the HTTP layer pulls them; the queue length is
 * the connection's backlog, which is what the backpressure limits measure.
 */
export class SseConnection {
  readonly sessionId: number;
  readonly userId: number;
  readonly stream: ReadableStream<Uint8Array>;
  #queue: string[] = [];
  #bytes = 0;
  #closed = false;
  #wake: (() => void) | null = null;
  readonly #limits: { events: number; bytes: number };
  readonly #onClose: (c: SseConnection, reason: CloseReason) => void;

  constructor(sessionId: number, userId: number, limits: { events: number; bytes: number },
              onClose: (c: SseConnection, reason: CloseReason) => void) {
    this.sessionId = sessionId;
    this.userId = userId;
    this.#limits = limits;
    this.#onClose = onClose;
    this.stream = new ReadableStream<Uint8Array>({
      pull: async ctrl => {
        while (this.#queue.length === 0 && !this.#closed) {
          await new Promise<void>(resolve => (this.#wake = resolve));
        }
        try {
          if (this.#queue.length > 0) {
            const chunk = this.#queue.join('');
            this.#queue = [];
            this.#bytes = 0;
            ctrl.enqueue(encoder.encode(chunk));
          } else {
            ctrl.close();
          }
        } catch {
          // The consumer cancelled while we were waiting; nothing left to deliver.
        }
      },
      cancel: () => this.close('client'),
    }, { highWaterMark: 0 });
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Unsent frames (tests, diagnostics). */
  get backlog(): { events: number; bytes: number } {
    return { events: this.#queue.length, bytes: this.#bytes };
  }

  /** Queues a frame; closes the connection instead when that would exceed the backlog limits. */
  send(f: string): void {
    if (this.#closed) return;
    const bytes = Buffer.byteLength(f);
    if (this.#queue.length + 1 > this.#limits.events || this.#bytes + bytes > this.#limits.bytes) {
      this.close('overflow');
      return;
    }
    this.#queue.push(f);
    this.#bytes += bytes;
    this.#wakeReader();
  }

  /** Ends the response now; frames not yet pulled are dropped (the client resyncs on reconnect). */
  close(reason: CloseReason): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#queue = [];
    this.#bytes = 0;
    this.#wakeReader();
    this.#onClose(this, reason);
  }

  #wakeReader(): void {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }
}

export class SseEventHub implements EventHub {
  /** Process start (ms); sent in `hello` so clients notice restarts. */
  readonly epoch: number;
  readonly #firstSeq: number;
  #seq: number;
  #buf: Buffered[] = [];
  #head = 0;                                         // index of the oldest live entry in #buf

  readonly #deps: HubDeps;
  readonly #now: () => number;
  readonly #opts: Required<Omit<HubOptions, 'now'>>;
  readonly #byUser = new Map<number, Set<SseConnection>>();
  readonly #bySession = new Map<number, Set<SseConnection>>();
  /** Users reported online=true and not yet reported offline; only they can go offline. */
  readonly #online = new Set<number>();
  readonly #presenceListeners = new Set<(userId: number, online: boolean) => void>();
  readonly #offlineTimers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly #pingTimer: ReturnType<typeof setInterval>;

  constructor(deps: HubDeps, opts: HubOptions = {}) {
    this.#deps = deps;
    this.#now = opts.now ?? Date.now;
    this.#opts = {
      pingMs: opts.pingMs ?? SSE_PING_MS,
      replayMaxEvents: opts.replayMaxEvents ?? SSE_REPLAY_MAX_EVENTS,
      replayMaxAgeMs: opts.replayMaxAgeMs ?? SSE_REPLAY_MAX_AGE_MS,
      backlogMaxEvents: opts.backlogMaxEvents ?? SSE_BACKLOG_MAX_EVENTS,
      backlogMaxBytes: opts.backlogMaxBytes ?? SSE_BACKLOG_MAX_BYTES,
      presenceGraceMs: opts.presenceGraceMs ?? PRESENCE_OFFLINE_GRACE_MS,
    };
    this.epoch = this.#now();
    this.#firstSeq = this.epoch * 1000;
    this.#seq = this.#firstSeq;
    this.#pingTimer = setInterval(() => this.#ping(), this.#opts.pingMs);
    this.#pingTimer.unref();
  }

  /** The id of the newest event (the baseline a fresh connection resumes from). */
  get lastSeq(): number {
    return this.#seq;
  }

  publish(ev: ServerEvent, audience: Audience, opts: PublishOptions = {}): void {
    let recipients: Set<number>;
    try {
      recipients = this.#resolve(audience);
    } catch (err) {
      log.error('event audience resolution failed; event dropped', { err, type: ev.type, audience });
      return;
    }
    const now = this.#now();
    const entry: Buffered = { seq: ++this.#seq, at: now, ev, recipients, redact: opts.redact };
    this.#buf.push(entry);
    this.#trim(now);

    // Walk whichever side is smaller: the recipients or the users with an open connection.
    const targets = recipients.size <= this.#byUser.size
      ? [...recipients].filter(u => this.#byUser.has(u))
      : [...this.#byUser.keys()].filter(u => recipients.has(u));
    for (const userId of targets) {
      const f = this.#frameFor(entry, userId);
      if (f === null) continue;
      for (const conn of [...this.#byUser.get(userId)!]) conn.send(f);
    }
  }

  closeSession(sessionId: number): void {
    for (const conn of [...(this.#bySession.get(sessionId) ?? [])]) conn.close('session');
  }

  connectedUserIds(): number[] {
    return [...this.#byUser.keys()];
  }

  onPresence(cb: (userId: number, online: boolean) => void): () => void {
    this.#presenceListeners.add(cb);
    return () => {
      this.#presenceListeners.delete(cb);
    };
  }

  /**
   * Opens a stream for an authenticated session. The first frame is always `hello`; with a Last-Event-ID
   * it is followed by the missed events (or a resync), without one it carries the current sequence number
   * as its id so that a later reconnect resumes from here.
   */
  connect(p: { sessionId: number; userId: number; lastEventId: string | null }): SseConnection {
    const now = this.#now();
    this.#trim(now);

    const conn = new SseConnection(p.sessionId, p.userId,
      { events: this.#opts.backlogMaxEvents, bytes: this.#opts.backlogMaxBytes },
      (c, reason) => this.#onClosed(c, reason));
    const firstForUser = !this.#byUser.has(p.userId);
    addTo(this.#byUser, p.userId, conn);
    addTo(this.#bySession, p.sessionId, conn);

    const hello = JSON.stringify({ type: 'hello', epoch: this.epoch, userId: p.userId, serverTime: now } satisfies ServerEvent);
    const last = p.lastEventId === null || p.lastEventId.trim() === '' ? null : Number(p.lastEventId.trim());
    if (last === null) {
      conn.send(frame(this.#seq, 'hello', hello));
    } else {
      const helloFrame = frame(null, 'hello', hello);
      let reason = this.#resyncReason(last);
      let replay: string[] = [];
      if (reason === null) {
        replay = this.#replayFrames(last, p.userId);
        // A replay that would not fit the backlog limits would only get the new connection closed again.
        const bytes = replay.reduce((n, f) => n + Buffer.byteLength(f), Buffer.byteLength(helloFrame));
        if (replay.length + 1 > this.#opts.backlogMaxEvents || bytes > this.#opts.backlogMaxBytes) {
          reason = 'overflow';
          replay = [];
        }
      }
      conn.send(helloFrame);
      if (reason !== null) {
        conn.send(frame(this.#seq, 'resync', JSON.stringify({ type: 'resync', reason } satisfies ServerEvent)));
      } else {
        for (const f of replay) conn.send(f);
      }
    }

    if (firstForUser && !conn.closed) {
      const pending = this.#offlineTimers.get(p.userId);
      if (pending) {
        clearTimeout(pending);                       // back within the grace period: never reported offline
        this.#offlineTimers.delete(p.userId);
      }
      if (!this.#online.has(p.userId)) {
        this.#online.add(p.userId);
        this.#emitPresence(p.userId, true);
      }
    }
    return conn;
  }

  /** Closes every connection and stops the timers (shutdown, test teardown). No presence events. */
  close(): void {
    clearInterval(this.#pingTimer);
    for (const t of this.#offlineTimers.values()) clearTimeout(t);
    this.#offlineTimers.clear();
    this.#presenceListeners.clear();
    this.#online.clear();
    for (const conns of [...this.#byUser.values()]) for (const c of [...conns]) c.close('server');
  }

  // ---------------------------------------------------------------------------------------------------

  #frameFor(e: Buffered, userId: number): string | null {
    if (!e.redact) return frame(e.seq, e.ev.type, (e.json ??= JSON.stringify(e.ev)));
    let ev: ServerEvent | null;
    try {
      ev = e.redact(userId);
    } catch (err) {
      // Fail closed: a recipient whose view cannot be computed gets nothing rather than the raw event.
      log.error('event redact failed', { err, type: e.ev.type, userId });
      return null;
    }
    if (ev === null) return null;
    return frame(e.seq, ev.type, ev === e.ev ? (e.json ??= JSON.stringify(ev)) : JSON.stringify(ev));
  }

  #resyncReason(last: number): ResyncReason | null {
    if (!Number.isSafeInteger(last)) return 'gap';
    if (last < this.#firstSeq || last > this.#seq) return 'epoch';
    const oldest = this.#head < this.#buf.length ? this.#buf[this.#head]!.seq : this.#seq + 1;
    return last < oldest - 1 ? 'gap' : null;
  }

  /** The frames `userId` missed after `last`, computed exactly as live delivery would have. */
  #replayFrames(last: number, userId: number): string[] {
    const out: string[] = [];
    for (let i = this.#head; i < this.#buf.length; i++) {
      const e = this.#buf[i]!;
      if (e.seq <= last || !e.recipients.has(userId)) continue;
      const f = this.#frameFor(e, userId);
      if (f !== null) out.push(f);
    }
    return out;
  }

  #trim(now: number): void {
    const minAt = now - this.#opts.replayMaxAgeMs;
    while (this.#head < this.#buf.length &&
           (this.#buf.length - this.#head > this.#opts.replayMaxEvents || this.#buf[this.#head]!.at < minAt)) {
      this.#buf[this.#head] = undefined as unknown as Buffered;   // release the event for GC
      this.#head++;
    }
    if (this.#head > 1024 && this.#head * 2 > this.#buf.length) {
      this.#buf = this.#buf.slice(this.#head);
      this.#head = 0;
    }
  }

  #onClosed(conn: SseConnection, reason: CloseReason): void {
    removeFrom(this.#bySession, conn.sessionId, conn);
    removeFrom(this.#byUser, conn.userId, conn);
    if (reason === 'overflow') {
      log.warn('sse connection closed: backlog limit', { userId: conn.userId, sessionId: conn.sessionId });
    }
    const userId = conn.userId;
    if (reason !== 'server' && this.#online.has(userId) && !this.#byUser.has(userId) && !this.#offlineTimers.has(userId)) {
      const t = setTimeout(() => {
        this.#offlineTimers.delete(userId);
        if (this.#byUser.has(userId) || !this.#online.delete(userId)) return;
        this.#emitPresence(userId, false);
      }, this.#opts.presenceGraceMs);
      t.unref();
      this.#offlineTimers.set(userId, t);
    }
  }

  #emitPresence(userId: number, online: boolean): void {
    for (const cb of [...this.#presenceListeners]) {
      try {
        cb(userId, online);
      } catch (err) {
        log.error('presence listener failed', { err, userId, online });
      }
    }
  }

  #ping(): void {
    // Every frame up to #seq is already queued on each connection (publish and replay are synchronous),
    // so telling the client it is at #seq never skips anything it should have received.
    const f = pingFrame(this.#seq);
    for (const conns of [...this.#byUser.values()]) for (const c of [...conns]) c.send(f);
  }

  // ----------------------------------------------------------------------------------- audiences

  #resolve(a: Audience): Set<number> {
    const access = this.#deps.access;
    switch (a.kind) {
      case 'users':
        return new Set(a.userIds);
      case 'project':
        return new Set(access.usersForProject(a.projectId));
      case 'channel':
        return this.#channelAudience(a.channelId);
      case 'projectAndChannel': {
        const out = new Set(access.usersForProject(a.projectId));
        const p = this.#deps.db.get<{ channel_id: number }>(`SELECT channel_id FROM projects WHERE id = ?`, a.projectId);
        if (p) for (const u of this.#channelAudience(p.channel_id)) out.add(u);
        return out;
      }
      case 'topic': {
        const t = this.#deps.db.get<{ channel_id: number; kind: TopicKind; project_id: number | null }>(
          `SELECT channel_id, kind, project_id FROM topics WHERE id = ?`, a.topicId);
        if (!t) return new Set();
        const out = this.#channelAudience(t.channel_id);
        if (t.kind === 'paper' && t.project_id !== null) for (const u of access.usersForProject(t.project_id)) out.add(u);
        return out;
      }
      case 'all':
        return new Set(this.#allNonGuest());
    }
  }

  /** usersForChannel, with 'all' expanded: every enabled non-guest user plus the channel's guest members. */
  #channelAudience(channelId: number): Set<number> {
    const r = this.#deps.access.usersForChannel(channelId);
    if (r !== 'all') return new Set(r);
    const out = new Set(this.#allNonGuest());
    for (const row of this.#deps.db.all<{ id: number }>(
      `SELECT cm.user_id AS id FROM channel_members cm JOIN users u ON u.id = cm.user_id
        WHERE cm.channel_id = ? AND u.site_role = 'guest' AND u.disabled_at IS NULL`, channelId)) out.add(row.id);
    return out;
  }

  #allNonGuest(): number[] {
    return this.#deps.db.all<{ id: number }>(`SELECT id FROM users WHERE disabled_at IS NULL AND site_role <> 'guest'`).map(r => r.id);
  }
}

function addTo<K, V>(m: Map<K, Set<V>>, k: K, v: V): void {
  let s = m.get(k);
  if (!s) m.set(k, (s = new Set()));
  s.add(v);
}

function removeFrom<K, V>(m: Map<K, Set<V>>, k: K, v: V): void {
  const s = m.get(k);
  if (!s) return;
  s.delete(v);
  if (s.size === 0) m.delete(k);
}
