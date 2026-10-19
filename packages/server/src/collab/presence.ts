// Presence summary (ARCH §5.7): who is in which paper, in which file and section, from the awareness of the
// `presence:<projectId>` documents. Published as `presence.project` to the paper's audience and to the
// audience of its channel; readers without project.read get the head count only.
//
// - markDirty(projectId) runs the summary throttled to one publish per PRESENCE_THROTTLE_MS per project,
//   first and last call both firing; a scan every PRESENCE_IDLE_SCAN_MS re-runs the active ones through the
//   same throttle, so people who stopped typing turn 'idle' without anyone sending an update. The throttle
//   counts publishes, not runs: a run that finds nothing new does not hold the next change back.
// - pdfViewerCount (distinct users with a visible PDF) is recomputed on every markDirty without the
//   throttle: the compile auto-trigger reacts to its 0 → 1 step.
// - forViewer(viewerId, projectId) (PresenceService) and the per-reader redaction of the event both go through
//   access/redact.ts (presencePaper, redactPresence): one filter for SSE and `GET /api/live`. A deleted paper or one
//   without its paper topic has no summary at all.

import {
  PRESENCE_IDLE_SCAN_MS, PRESENCE_THROTTLE_MS,
  type ProjectPresence, type ProjectPresenceState, type PresenceUser, type ServerEvent,
} from '@labtex/shared';
import { presenceForViewer, presencePaper, redactPresence } from '../access/redact.ts';
import type { Deps, PresenceService } from '../contracts.ts';
import { log } from '../log.ts';
import { isDbClosed } from './db-closed.ts';

/** Where the presence states come from: the awareness of the loaded presence documents. */
export interface PresenceSource {
  /** The states of a project's presence document (null when it is not loaded). */
  states(projectId: number): ReadonlyMap<number, unknown> | null;
  /** Projects whose presence document is loaded. */
  projectIds(): number[];
}

type PresenceEvent = Extract<ServerEvent, { type: 'presence.project' }>;

export interface PresenceOptions {
  now?: () => number;
  throttleMs?: number;
  idleScanMs?: number;
}


/**
 * Server receipt times for the `lastInputAt` of presence states (§5.7 idle rule). The client writes its own
 * Date.now() there, and comparing that with the server's clock made a browser whose clock is a few minutes slow
 * never count as editing (and a fast one stay "editing" long after it stopped). The collab hook therefore
 * replaces the value by the time the server first saw it:
 *
 *   - the same value as last time for this client id (an awareness renewal, a cursor move) keeps its stamp;
 *   - a new value (the user typed again) is stamped with the server's now;
 *   - the first value seen from a client id is taken as it is, but never later than now — it was written
 *     before the server could see it (at tab start or before a reconnect), so "now" would be too recent.
 *
 * Every consumer — the idle check below, the summaries, and the other browsers through the re-broadcast
 * awareness update — then sees one clock, the server's.
 */
export class InputStamps {
  readonly #byDoc = new Map<string, Map<number, { client: number; server: number }>>();

  stamp(documentName: string, clientId: number, clientValue: number, now: number): number {
    let doc = this.#byDoc.get(documentName);
    if (!doc) this.#byDoc.set(documentName, (doc = new Map()));
    const prev = doc.get(clientId);
    if (prev && prev.client === clientValue) return prev.server;
    const server = prev ? now : Math.min(clientValue, now);
    doc.set(clientId, { client: clientValue, server });
    return server;
  }

  /** A client id left (removedClients), or the whole document was unloaded (no id). */
  forget(documentName: string, clientId?: number): void {
    if (clientId === undefined) this.#byDoc.delete(documentName);
    else this.#byDoc.get(documentName)?.delete(clientId);
  }
}

function isPresenceState(v: unknown): v is ProjectPresenceState {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Partial<ProjectPresenceState>;
  return s.v === 1 && typeof s.user === 'object' && s.user !== null && typeof s.user.id === 'number';
}

export class CollabPresence implements PresenceService {
  readonly #deps: Deps;
  readonly #source: PresenceSource;
  readonly #now: () => number;
  readonly #throttleMs: number;
  readonly #idleScanMs: number;
  readonly #listeners = new Set<(projectId: number, pdfViewers: { before: number; after: number }) => void>();
  readonly #pdf = new Map<number, number>();
  /** Per project: when a summary was last published, and the pending trailing run. */
  readonly #throttle = new Map<number, { lastPublishedAt: number; timer: ReturnType<typeof setTimeout> | null }>();
  /** The last published summary per project (JSON of the unredacted event), to skip repeats. */
  readonly #published = new Map<number, string>();
  #scan: ReturnType<typeof setInterval> | null = null;
  #stopped = false;

  constructor(deps: Deps, source: PresenceSource, opts: PresenceOptions = {}) {
    this.#deps = deps;
    this.#source = source;
    this.#now = opts.now ?? Date.now;
    this.#throttleMs = opts.throttleMs ?? PRESENCE_THROTTLE_MS;
    this.#idleScanMs = opts.idleScanMs ?? PRESENCE_IDLE_SCAN_MS;
  }

  /** Starts the idle scan. */
  start(): void {
    if (this.#scan) return;
    this.#scan = setInterval(() => {
      for (const projectId of new Set([...this.#published.keys(), ...this.#source.projectIds()])) this.#schedule(projectId);
    }, this.#idleScanMs);
    this.#scan.unref();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#scan) clearInterval(this.#scan);
    this.#scan = null;
    for (const t of this.#throttle.values()) if (t.timer) clearTimeout(t.timer);
    this.#throttle.clear();
  }

  // ------------------------------------------------------------------------------ PresenceService

  get(projectId: number): PresenceUser[] {
    return this.#users(projectId);
  }

  /** The `presence.project` summary as `viewerId` may see it (without the event's `type`); see access/redact.ts. */
  forViewer(viewerId: number, projectId: number): ProjectPresence | null {
    return presenceForViewer(this.#deps, viewerId, projectId, this.#users(projectId));
  }

  activeProjectIds(): number[] {
    return this.#source.projectIds().filter(id => this.#users(id).length > 0).sort((a, b) => a - b);
  }

  pdfViewerCount(projectId: number): number {
    return this.#pdf.get(projectId) ?? 0;
  }

  onChanged(cb: (projectId: number, pdfViewers: { before: number; after: number }) => void): () => void {
    this.#listeners.add(cb);
    return () => this.#listeners.delete(cb);
  }

  // ------------------------------------------------------------------------------------- updates

  /** Something in the project's presence changed (an awareness update, a disconnect, an unload). */
  markDirty(projectId: number): void {
    if (this.#stopped || isDbClosed(this.#deps.db)) return;
    this.#updatePdfViewers(projectId);
    this.#schedule(projectId);
  }

  /** Runs the summary now, or once the throttle allows the next publish (one trailing run per project). */
  #schedule(projectId: number): void {
    const t = this.#throttleOf(projectId);
    if (t.timer) return;   // the trailing run will pick this change up
    const wait = t.lastPublishedAt + this.#throttleMs - this.#now();
    if (wait <= 0) {
      this.#run(projectId);
      return;
    }
    t.timer = setTimeout(() => {
      t.timer = null;
      this.#run(projectId);
    }, wait);
    t.timer.unref?.();
  }

  #throttleOf(projectId: number): { lastPublishedAt: number; timer: ReturnType<typeof setTimeout> | null } {
    let t = this.#throttle.get(projectId);
    if (!t) this.#throttle.set(projectId, (t = { lastPublishedAt: -Infinity, timer: null }));
    return t;
  }

  #run(projectId: number): void {
    if (this.#stopped || isDbClosed(this.#deps.db)) return;   // shut down, or the database is gone (crash tests)
    try {
      const paper = presencePaper(this.#deps.db, projectId);
      if (!paper) {
        this.#published.delete(projectId);
        return;
      }
      const users = this.#users(projectId);
      const ev: PresenceEvent = { type: 'presence.project', projectId, ...paper, userCount: users.length, users };
      const json = JSON.stringify(ev);
      if (users.length === 0 && !this.#published.has(projectId)) return;   // never shown, nothing to clear
      if (this.#published.get(projectId) === json) return;
      if (users.length === 0) this.#published.delete(projectId);
      else this.#published.set(projectId, json);
      this.#throttleOf(projectId).lastPublishedAt = this.#now();
      this.#deps.events.publish(ev, { kind: 'projectAndChannel', projectId }, {
        redact: uid => redactPresence(this.#deps.access, uid, ev),
      });
    } catch (err) {
      log.error('presence summary failed', { err, projectId });
    }
  }

  #updatePdfViewers(projectId: number): void {
    const viewers = new Set<number>();
    for (const st of this.#source.states(projectId)?.values() ?? []) if (isPresenceState(st) && st.pdfOpen) viewers.add(st.user.id);
    const before = this.#pdf.get(projectId) ?? 0;
    const after = viewers.size;
    if (after === 0) this.#pdf.delete(projectId);
    else this.#pdf.set(projectId, after);
    if (before === after) return;
    for (const cb of [...this.#listeners]) {
      try {
        cb(projectId, { before, after });
      } catch (err) {
        log.error('presence onChanged subscriber failed', { err, projectId });
      }
    }
  }

  /** One entry per user, most recently active first; several tabs of a user merge into the latest one. */
  #users(projectId: number): PresenceUser[] {
    const states = this.#source.states(projectId);
    if (!states || states.size === 0) return [];
    const byUser = new Map<number, { st: ProjectPresenceState; tabs: number; pdfOpen: boolean }>();
    for (const raw of states.values()) {
      if (!isPresenceState(raw)) continue;
      const cur = byUser.get(raw.user.id);
      if (!cur) {
        byUser.set(raw.user.id, { st: raw, tabs: 1, pdfOpen: raw.pdfOpen });
        continue;
      }
      cur.tabs++;
      cur.pdfOpen ||= raw.pdfOpen;
      if (raw.lastInputAt > cur.st.lastInputAt) cur.st = raw;
    }
    const threshold = this.#deps.settings.get().editor.activeThresholdMs;
    const now = this.#now();
    const out: PresenceUser[] = [];
    for (const [userId, { st, tabs, pdfOpen }] of byUser) {
      out.push({
        userId,
        name: st.user.name,
        colorIndex: st.user.colorIndex,
        fileId: st.fileId,
        filePath: st.fileId === null ? null : this.#filePath(projectId, st.fileId),
        section: st.section ? { number: st.section.number, title: st.section.title, level: st.section.level } : null,
        line: st.cursor?.line ?? null,
        mode: now - st.lastInputAt > threshold ? 'idle' : st.mode,
        pdfOpen,
        following: st.following,
        tabs,
        lastInputAt: st.lastInputAt,
      });
    }
    return out.sort((a, b) => b.lastInputAt - a.lastInputAt || a.userId - b.userId);
  }

  /** The path of a file of this project; null for a file of another project (a forged id) or a deleted one. */
  #filePath(projectId: number, fileId: number): string | null {
    return this.#deps.db.get<{ path: string }>(`SELECT path FROM files WHERE id = ? AND project_id = ?`, fileId, projectId)?.path ?? null;
  }
}
