// In-memory fakes of every cross-module service (ARCH §2.2 rule 6, §11 WP0 item 6). Each WP develops and
// tests against the others' fakes: pass them to startTestServer({ overrides }) or construct a service
// directly with a Deps-like object built from them.
//
// The fakes record their calls (`calls`, `requests`, …) so tests can assert on interactions, and keep
// just enough state to behave plausibly (FakeDocService really stores files and versions them).

import { createHash } from 'node:crypto';
import type * as T from '@labtex/shared';
import * as Y from 'yjs';
import { presenceForViewer } from '../access/redact.ts';
import type {
  Audience, AuthService, BlobStore, ChangeOrigin, TokenInfo, ChannelService, CollabAdmin, CommentService, CompileService, Deps, DocService,
  EventHub, HistoryService, MessageRepo, NetSample, NetStatsService, PresenceService, ProjectService, ProjectSnapshot,
  PublishOptions, SnapshotFile,
} from '../contracts.ts';
import type { ServiceOverrides } from '../main.ts';
import { InMemoryNetStats } from '../netq/stats.ts';

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

// =====================================================================================================
// DocService (WP3)
// =====================================================================================================

interface FakeFile {
  id: number; projectId: number; path: string; kind: T.FileKind;
  text?: string; bytes?: Uint8Array; mime?: string | null; updatedAt: number;
}

type ProjectChanged = Parameters<Parameters<DocService['onProjectChanged']>[0]>[0];
type DocStored = Parameters<Parameters<DocService['onDocStored']>[0]>[0];

/**
 * Files in memory, with a `version` counter that increases on every content or tree change — the
 * scheduler tests (§9.3 S2 latest-wins) read it to prove which content a snapshot captured.
 */
export class FakeDocService implements DocService {
  /** +1 on every change (edit, write, delete). */
  version = 0;
  readonly #files = new Map<number, FakeFile>();
  readonly #mainPath = new Map<number, string>();
  readonly #changed = new Set<(ev: ProjectChanged) => void>();
  readonly #stored = new Set<(ev: DocStored) => void>();
  readonly #blobs: BlobStore | undefined;
  readonly #now: () => number;
  #nextId = 1;

  constructor(opts: { blobs?: BlobStore; now?: () => number; firstFileId?: number } = {}) {
    this.#blobs = opts.blobs;
    this.#now = opts.now ?? Date.now;
    this.#nextId = opts.firstFileId ?? 1;
  }

  /** Adds files to a project (text for strings, binary for bytes); returns path → fileId. */
  seed(projectId: number, files: Record<string, string | Uint8Array>, opts: { mainPath?: string } = {}): Record<string, number> {
    const ids: Record<string, number> = {};
    for (const [path, content] of Object.entries(files)) {
      const id = this.#nextId++;
      this.#files.set(id, typeof content === 'string'
        ? { id, projectId, path, kind: 'text', text: content, updatedAt: this.#now() }
        : { id, projectId, path, kind: 'binary', bytes: content, mime: null, updatedAt: this.#now() });
      ids[path] = id;
    }
    const main = opts.mainPath ?? (files['main.tex'] !== undefined ? 'main.tex' : undefined);
    if (main) this.#mainPath.set(projectId, main);
    this.version++;
    return ids;
  }

  setMainPath(projectId: number, path: string | null): void {
    if (path === null) this.#mainPath.delete(projectId);
    else this.#mainPath.set(projectId, path);
  }

  fileId(projectId: number, path: string): number | null {
    for (const f of this.#files.values()) if (f.projectId === projectId && f.path === path) return f.id;
    return null;
  }

  /** A local edit by `userId` (what a Hocuspocus connection would produce): bumps version, emits onProjectChanged. */
  edit(fileId: number, text: string, userId: number | null = null, reason: ChangeOrigin['reason'] = 'edit'): void {
    const f = this.#mustFile(fileId);
    if (f.kind !== 'text') throw new Error(`file ${fileId} is not text`);
    const chars = Math.abs(text.length - (f.text ?? '').length) || text.length;
    f.text = text;
    f.updatedAt = this.#now();
    this.version++;
    this.#emitChanged({ projectId: f.projectId, fileId, userId, kind: 'edit', chars, reason });
  }

  /** Fires onDocStored for a text file (what Hocuspocus' debounced store does), building a Y.Doc if none is given. */
  emitStored(fileId: number, doc?: Y.Doc): void {
    const f = this.#mustFile(fileId);
    const text = f.text ?? '';
    let d = doc;
    if (!d) {
      d = new Y.Doc();
      d.getText('content').insert(0, text);
    }
    for (const cb of [...this.#stored]) cb({ projectId: f.projectId, fileId, doc: d, text });
  }

  getText(fileId: number): string {
    const f = this.#mustFile(fileId);
    if (f.kind !== 'text') throw new Error(`file ${fileId} is not text`);
    return f.text ?? '';
  }

  getProjectSnapshot(projectId: number): ProjectSnapshot {
    const files: SnapshotFile[] = [...this.#files.values()]
      .filter(f => f.projectId === projectId && f.kind !== 'folder')
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map(f => f.kind === 'text'
        ? { fileId: f.id, path: f.path, kind: 'text' as const, hash: sha256(f.text ?? ''), size: Buffer.byteLength(f.text ?? ''), text: f.text ?? '' }
        : { fileId: f.id, path: f.path, kind: 'binary' as const, hash: sha256(f.bytes!), size: f.bytes!.byteLength });
    return { projectId, takenAt: this.#now(), mainPath: this.#mainPath.get(projectId) ?? null, files };
  }

  async ensureBlobs(s: ProjectSnapshot): Promise<void> {
    if (!this.#blobs) return;
    for (const f of s.files) {
      if (f.kind === 'text') await this.#blobs.put(Buffer.from(f.text ?? '', 'utf8'), { durable: false });
      else if (!this.#blobs.has(f.hash)) await this.#blobs.put(this.#mustFile(f.fileId).bytes!, { durable: true });
    }
  }

  async readBytes(f: SnapshotFile): Promise<Buffer> {
    if (f.kind === 'text') return Buffer.from(f.text ?? this.getText(f.fileId), 'utf8');
    return Buffer.from(this.#mustFile(f.fileId).bytes!);
  }

  async replaceText(fileId: number, text: string, origin: ChangeOrigin): Promise<{ changed: boolean }> {
    if (this.getText(fileId) === text) return { changed: false };
    this.edit(fileId, text, origin.userId, origin.reason);
    return { changed: true };
  }

  async replaceTextIf(fileId: number, expected: string, text: string, origin: ChangeOrigin): Promise<{ changed: boolean; stale: boolean }> {
    if (this.getText(fileId) !== expected) return { changed: false, stale: true };
    return { ...(await this.replaceText(fileId, text, origin)), stale: false };
  }

  async writeFile(projectId: number, path: string,
                  content: { kind: 'text'; text: string } | { kind: 'binary'; bytes: Uint8Array; mime: string | null },
                  origin: ChangeOrigin): Promise<T.FileEntry> {
    const existing = this.fileId(projectId, path);
    const now = this.#now();
    let f: FakeFile;
    if (existing !== null) {
      f = this.#mustFile(existing);
      f.kind = content.kind;
      if (content.kind === 'text') {
        f.text = content.text;
        delete f.bytes;
      } else {
        f.bytes = content.bytes;
        f.mime = content.mime;
        delete f.text;
      }
      f.updatedAt = now;
    } else {
      const id = this.#nextId++;
      f = content.kind === 'text'
        ? { id, projectId, path, kind: 'text', text: content.text, updatedAt: now }
        : { id, projectId, path, kind: 'binary', bytes: content.bytes, mime: content.mime, updatedAt: now };
      this.#files.set(id, f);
    }
    this.version++;
    this.#emitChanged({ projectId, fileId: f.id, userId: origin.userId, kind: existing !== null && content.kind === 'text' ? 'edit' : 'tree',
                        chars: content.kind === 'text' ? content.text.length : 0, reason: origin.reason });
    return this.#entry(f);
  }

  async deleteFile(fileId: number, origin: ChangeOrigin): Promise<number[]> {
    const f = this.#mustFile(fileId);
    const removed = [...this.#files.values()]
      .filter(g => g.projectId === f.projectId && (g.id === fileId || (f.kind === 'folder' && g.path.startsWith(`${f.path}/`))))
      .map(g => g.id);
    for (const id of removed) this.#files.delete(id);
    this.version++;
    this.#emitChanged({ projectId: f.projectId, fileId: null, userId: origin.userId, kind: 'tree', chars: 0, reason: origin.reason });
    return removed;
  }

  moveFile(fileId: number, newPath: string, origin: ChangeOrigin): T.FileEntry[] {
    const f = this.#mustFile(fileId);
    if (this.fileId(f.projectId, newPath) !== null) throw new Error(`FakeDocService: ${newPath} exists`);
    const moved = [...this.#files.values()].filter(g => g.projectId === f.projectId
      && (g.id === fileId || (f.kind === 'folder' && g.path.startsWith(`${f.path}/`))));
    const old = f.path;
    for (const g of moved) g.path = newPath + g.path.slice(old.length);
    if (this.#mainPath.get(f.projectId) === old) this.#mainPath.set(f.projectId, newPath);
    this.version++;
    this.#emitChanged({ projectId: f.projectId, fileId: f.kind === 'folder' ? null : f.id, userId: origin.userId, kind: 'tree', chars: 0, reason: origin.reason });
    return moved.map(g => this.#entry(g));
  }

  onProjectChanged(cb: (ev: ProjectChanged) => void): () => void {
    this.#changed.add(cb);
    return () => this.#changed.delete(cb);
  }

  onDocStored(cb: (ev: DocStored) => void): () => void {
    this.#stored.add(cb);
    return () => this.#stored.delete(cb);
  }

  #emitChanged(ev: ProjectChanged): void {
    for (const cb of [...this.#changed]) cb(ev);
  }

  #mustFile(fileId: number): FakeFile {
    const f = this.#files.get(fileId);
    if (!f) throw new Error(`FakeDocService: no file ${fileId}`);
    return f;
  }

  #entry(f: FakeFile): T.FileEntry {
    const size = f.kind === 'text' ? Buffer.byteLength(f.text ?? '') : f.kind === 'binary' ? f.bytes!.byteLength : 0;
    const contentHash = f.kind === 'text' ? sha256(f.text ?? '') : f.kind === 'binary' ? sha256(f.bytes!) : null;
    return { id: f.id, path: f.path, kind: f.kind, size, contentHash, updatedAt: f.updatedAt };
  }
}

// =====================================================================================================
// PresenceService (WP3)
// =====================================================================================================

/**
 * Presence set by the test (set, setPdfViewers). forViewer applies the real §5.7 rule (access/redact.ts) and so
 * needs the server's database and access service: pass `deps` (late-bound, e.g. `() => s.deps`).
 */
export class FakePresence implements PresenceService {
  readonly #users = new Map<number, T.PresenceUser[]>();
  readonly #pdf = new Map<number, number>();
  readonly #listeners = new Set<(projectId: number, pdfViewers: { before: number; after: number }) => void>();
  readonly #deps: (() => Pick<Deps, 'db' | 'access'>) | undefined;

  constructor(opts: { deps?: () => Pick<Deps, 'db' | 'access'> } = {}) {
    this.#deps = opts.deps;
  }

  set(projectId: number, users: T.PresenceUser[]): void {
    this.#users.set(projectId, users);
  }

  /** Changes the PDF viewer count and fires onChanged when it differs (the autotrigger input, §5.7). */
  setPdfViewers(projectId: number, n: number): void {
    const before = this.#pdf.get(projectId) ?? 0;
    this.#pdf.set(projectId, n);
    if (before !== n) for (const cb of [...this.#listeners]) cb(projectId, { before, after: n });
  }

  get(projectId: number): T.PresenceUser[] {
    return this.#users.get(projectId) ?? [];
  }

  forViewer(viewerId: number, projectId: number): T.ProjectPresence | null {
    if (!this.#deps) throw new Error('FakePresence.forViewer needs { deps } (the database and access service)');
    return presenceForViewer(this.#deps(), viewerId, projectId, this.get(projectId));
  }

  activeProjectIds(): number[] {
    return [...this.#users].filter(([, u]) => u.length > 0).map(([id]) => id);
  }

  pdfViewerCount(projectId: number): number {
    return this.#pdf.get(projectId) ?? 0;
  }

  onChanged(cb: (projectId: number, pdfViewers: { before: number; after: number }) => void): () => void {
    this.#listeners.add(cb);
    return () => this.#listeners.delete(cb);
  }
}

// =====================================================================================================
// CollabAdmin (WP3)
// =====================================================================================================

export class FakeCollabAdmin implements CollabAdmin {
  readonly disconnectedUsers: Array<{ projectId: number | null; userId: number }> = [];
  readonly disconnectedSessions: number[] = [];
  readonly closedFiles: number[] = [];
  shutdowns = 0;

  disconnectUser(projectId: number | null, userId: number): void {
    this.disconnectedUsers.push({ projectId, userId });
  }

  disconnectSession(sessionId: number): void {
    this.disconnectedSessions.push(sessionId);
  }

  closeFile(fileId: number): void {
    this.closedFiles.push(fileId);
  }

  async shutdown(): Promise<void> {
    this.shutdowns++;
  }
}

// =====================================================================================================
// ChannelService (WP2)
// =====================================================================================================

type ChannelCall = { [M in keyof ChannelService]: { method: M; args: Parameters<ChannelService[M]> } }[keyof ChannelService];

/** A system message as ChannelService would return it. */
export function fakeSystemMessage(id: number, topicId: number, ev: T.SystemEvent, createdAt = Date.now()): T.Message {
  return {
    id, container: { kind: 'topic', topicId }, authorId: null, kind: 'system', body: '', anchor: null, anchorState: null, system: ev,
    replyToId: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null, promotedThread: null,
    createdAt, editedAt: null, deleted: false, clientNonce: null,
  };
}

/**
 * Records every call. Topic ids are handed out on demand (generalTopicId, ensureProjectTopic). System
 * messages are kept in memory — or, given a MessageRepo, written as real rows (then the topic ids you
 * use must exist in the database).
 */
export class FakeChannels implements ChannelService {
  readonly calls: ChannelCall[] = [];
  /** Every system message posted or upserted, latest version, by id. */
  readonly systemMessages = new Map<number, T.Message>();
  readonly #messages: MessageRepo | undefined;
  readonly #general = new Map<number, number>();
  readonly #projectTopics = new Map<number, number>();
  readonly #byKey = new Map<string, number>();
  #nextTopicId = 100_000;
  #nextMessageId = 100_000;

  constructor(opts: { messages?: MessageRepo } = {}) {
    this.#messages = opts.messages;
  }

  /** Calls of one method, in order. */
  callsOf<M extends keyof ChannelService>(method: M): Array<Parameters<ChannelService[M]>> {
    return this.calls.filter(c => c.method === method).map(c => c.args as Parameters<ChannelService[M]>);
  }

  addMember(channelId: number, userId: number, role: T.ChannelRole, by: number): void {
    this.calls.push({ method: 'addMember', args: [channelId, userId, role, by] });
  }

  generalTopicId(channelId: number): number {
    this.calls.push({ method: 'generalTopicId', args: [channelId] });
    let id = this.#general.get(channelId);
    if (id === undefined) this.#general.set(channelId, (id = this.#nextTopicId++));
    return id;
  }

  /** Pre-assigns a channel's general topic (e.g. a real row id). */
  setGeneralTopic(channelId: number, topicId: number): void {
    this.#general.set(channelId, topicId);
  }

  ensureProjectTopic(projectId: number, channelId: number, title: string, by: number): number {
    this.calls.push({ method: 'ensureProjectTopic', args: [projectId, channelId, title, by] });
    let id = this.#projectTopics.get(projectId);
    if (id === undefined) this.#projectTopics.set(projectId, (id = this.#nextTopicId++));
    return id;
  }

  renameProjectTopic(projectId: number, title: string): void {
    this.calls.push({ method: 'renameProjectTopic', args: [projectId, title] });
  }

  moveProjectTopic(projectId: number, toChannelId: number, by: number): void {
    this.calls.push({ method: 'moveProjectTopic', args: [projectId, toChannelId, by] });
  }

  postSystem(topicId: number, ev: T.SystemEvent, systemKey?: string): T.Message {
    this.calls.push({ method: 'postSystem', args: [topicId, ev, systemKey] });
    return this.#post(topicId, ev, systemKey);
  }

  upsertSystem(systemKey: string, topicId: number, ev: T.SystemEvent): T.Message {
    this.calls.push({ method: 'upsertSystem', args: [systemKey, topicId, ev] });
    const existing = this.#byKey.get(systemKey);
    if (existing === undefined) return this.#post(topicId, ev, systemKey);
    const msg = this.#messages
      ? this.#messages.update(existing, { system: ev })
      : { ...this.systemMessages.get(existing)!, system: ev };
    this.systemMessages.set(existing, msg);
    return msg;
  }

  publishMessageUpdated(messageId: number): void {
    this.calls.push({ method: 'publishMessageUpdated', args: [messageId] });
  }

  publishMessageCreated(messageId: number): void {
    this.calls.push({ method: 'publishMessageCreated', args: [messageId] });
  }

  #post(topicId: number, ev: T.SystemEvent, systemKey?: string): T.Message {
    if (systemKey !== undefined && this.#byKey.has(systemKey)) throw new Error(`FakeChannels: duplicate systemKey ${systemKey}`);
    const msg = this.#messages
      ? this.#messages.insert({ container: { kind: 'topic', topicId }, authorId: null, kind: 'system', body: '', system: ev, systemKey })
      : fakeSystemMessage(this.#nextMessageId++, topicId, ev);
    this.systemMessages.set(msg.id, msg);
    if (systemKey !== undefined) this.#byKey.set(systemKey, msg.id);
    return msg;
  }
}

// =====================================================================================================
// ProjectService (WP3)
// =====================================================================================================

export function fakeProjectRow(p: Partial<T.ProjectRow> & { id: number }): T.ProjectRow {
  return {
    name: `paper-${p.id}`, channelId: 1, channelRole: 'editor', mainFileId: null, compiler: 'pdflatex', shellEscape: 'off',
    autoCompile: true, formatCache: true, fastPass: true, memoize: true, includeOnly: null, includeOnlyBy: null, compileTimeoutMs: null,
    spellLang: 'en', createdBy: 1, createdAt: 0, archivedAt: null, deletedAt: null, ...p,
  };
}

export class FakeProjects implements ProjectService {
  readonly rows = new Map<number, T.ProjectRow>();
  readonly topics = new Map<number, number>();
  readonly paths = new Map<number, { projectId: number; path: string; kind: T.FileKind }>();
  /** Explicit roles after addMember (only-up, like the real service). */
  readonly members = new Map<string, Exclude<T.ProjectRole, 'owner'>>();
  readonly addMemberCalls: Array<{ projectId: number; userId: number; role: Exclude<T.ProjectRole, 'owner'>; by: number }> = [];

  add(row: Partial<T.ProjectRow> & { id: number }, opts: { topicId?: number } = {}): T.ProjectRow {
    const r = fakeProjectRow(row);
    this.rows.set(r.id, r);
    if (opts.topicId !== undefined) this.topics.set(r.id, opts.topicId);
    return r;
  }

  setPath(fileId: number, projectId: number, path: string, kind: T.FileKind = 'text'): void {
    this.paths.set(fileId, { projectId, path, kind });
  }

  get(projectId: number): T.ProjectRow | null {
    return this.rows.get(projectId) ?? null;
  }

  addMember(projectId: number, userId: number, role: Exclude<T.ProjectRole, 'owner'>, by: number): void {
    this.addMemberCalls.push({ projectId, userId, role, by });
    const rank = { viewer: 1, commenter: 2, editor: 3 } as const;
    const key = `${projectId}:${userId}`;
    const current = this.members.get(key);
    if (!current || rank[role] > rank[current]) this.members.set(key, role);
  }

  topicIdOf(projectId: number): number | null {
    return this.topics.get(projectId) ?? null;
  }

  pathOf(fileId: number): { projectId: number; path: string; kind: T.FileKind } | null {
    return this.paths.get(fileId) ?? null;
  }
}

// =====================================================================================================
// CompileService (WP4)
// =====================================================================================================

type CompileRequest = Parameters<CompileService['request']>[0];

export class FakeCompile implements CompileService {
  readonly requests: CompileRequest[] = [];
  readonly stops: Array<{ projectId: number; userId: number }> = [];
  readonly cleared: number[] = [];
  readonly purged: number[] = [];
  /** Reported by queueView(); a non-null value makes /healthz say worker 'up'. */
  worker: T.WorkerHealth | null = null;
  /** Replace to script responses; the default queues every request. */
  respond: (r: CompileRequest) => T.CompileAccepted = r => ({
    status: 'queued',
    job: {
      projectId: r.projectId, state: 'queued', stage: r.mode === 'full' ? 'full' : 'fast', trigger: r.trigger,
      then: r.trigger === 'manual' && (r.mode ?? 'chain') === 'chain' ? 'full' : null,
      requestedBy: r.userId === null ? [] : [r.userId], queuedAt: Date.now(), startedAt: null, queuePosition: 1, buildId: null,
    },
  });

  request(r: CompileRequest): T.CompileAccepted {
    this.requests.push(r);
    return this.respond(r);
  }

  stop(projectId: number, userId: number): void {
    this.stops.push({ projectId, userId });
  }

  status(_projectId: number): { build: T.BuildView | null; job: T.CompileJobView | null; state: T.CompileStateView } {
    return { build: null, job: null, state: { dirty: false, dirtySince: null, autoAt: null, lastEditorId: null } };
  }

  async queueView(): Promise<T.CompileQueueView> {
    return { worker: this.worker, slots: this.worker?.slots ?? 0, reservedManual: 0, running: [], queued: [], formatRunning: [] };
  }

  async clearCache(projectId: number): Promise<void> {
    this.cleared.push(projectId);
  }

  artifactPath(): string | null {
    return null;
  }

  async synctexCode(): Promise<T.PdfPosition[]> {
    return [];
  }

  async synctexPdf(): Promise<T.CodeLocation | null> {
    return null;
  }

  async purge(projectId: number): Promise<void> {
    this.purged.push(projectId);
  }

  async shutdown(): Promise<void> {}
}

// =====================================================================================================
// HistoryService (WP6)
// =====================================================================================================

export class FakeHistory implements HistoryService {
  readonly snapshots: Array<{ projectId: number; trigger: T.SnapshotTrigger; opts?: { label?: string; by?: number }; commit: T.CommitView }> = [];
  readonly ensureCalls: number[] = [];
  readonly purged: number[] = [];
  readonly #heads = new Map<number, string>();
  readonly #dirty = new Set<number>();
  #counter = 0;

  /** Pretends the project has unsnapshotted edits (ensureSnapshot will then take an 'anchor' snapshot). */
  markDirty(projectId: number): void {
    this.#dirty.add(projectId);
  }

  head(projectId: number): string | null {
    return this.#heads.get(projectId) ?? null;
  }

  async snapshot(projectId: number, trigger: T.SnapshotTrigger, opts?: { label?: string; by?: number }): Promise<T.CommitView | null> {
    const sha = createHash('sha1').update(`fake-commit-${++this.#counter}`).digest('hex');
    const commit: T.CommitView = {
      sha, parentSha: this.#heads.get(projectId) ?? null, authorId: opts?.by ?? null, coauthorIds: [], trigger, label: opts?.label ?? null,
      message: `${trigger} snapshot`, filesChanged: 0, additions: 0, deletions: 0, createdAt: Date.now(), sections: [], viaAgent: false,
    };
    this.#heads.set(projectId, sha);
    this.#dirty.delete(projectId);
    this.snapshots.push({ projectId, trigger, opts, commit });
    return commit;
  }

  async ensureSnapshot(projectId: number): Promise<string | null> {
    this.ensureCalls.push(projectId);
    if (this.#dirty.has(projectId)) await this.snapshot(projectId, 'anchor');
    return this.#heads.get(projectId) ?? null;
  }

  async purge(projectId: number): Promise<void> {
    this.purged.push(projectId);
  }

  async shutdown(): Promise<void> {}
}

// =====================================================================================================
// CommentService (WP8)
// =====================================================================================================

export class FakeComments implements CommentService {
  readonly calls: Array<{ messageId: number; by: number }> = [];
  #nextThreadId = 100_000;
  /** Replace to return something specific. */
  respond: (messageId: number, by: number) => T.CommentThread = (messageId, by) => ({
    id: this.#nextThreadId++, projectId: 0, fileId: null, from: '', to: '', quotedText: '', lineHint: 1, pathHint: '',
    detachedAt: null, snapshotSha: null, createdBy: by, createdAt: Date.now(), resolvedAt: null, resolvedBy: null,
    promotedMessageId: null, originMessageId: messageId, messages: [],
  });

  list(): T.CommentThread[] {
    return [];
  }

  reply(): { message: T.Message; ignoredMentions: number[] } {
    throw new Error('FakeComments: reply is not faked');
  }

  patch(): T.CommentThread {
    throw new Error('FakeComments: patch is not faked');
  }

  createFromMessage(messageId: number, by: number): T.CommentThread {
    this.calls.push({ messageId, by });
    return this.respond(messageId, by);
  }
}

// =====================================================================================================
// AuthService (WP1), EventHub (WP0, for unit tests of services)
// =====================================================================================================

export class FakeAuth implements AuthService {
  bootstrapUrl: string | null = null;
  /** secret → owner, for verifyAccessToken. */
  readonly tokens = new Map<string, TokenInfo>();
  bootstrapIfEmpty(): string | null {
    return this.bootstrapUrl;
  }
  verifyAccessToken(secret: string): TokenInfo | null {
    return this.tokens.get(secret) ?? null;
  }
}

/** Records publishes. `viewOf(userId)` applies each event's redact as the real hub would for that user. */
export class FakeEventHub implements EventHub {
  /** Like SseEventHub's: when this hub was created (ms). */
  readonly epoch = Date.now();
  readonly published: Array<{ ev: T.ServerEvent; audience: Audience; opts: PublishOptions }> = [];
  readonly closedSessions: number[] = [];
  connected: number[] = [];
  readonly #presence = new Set<(userId: number, online: boolean) => void>();

  publish(ev: T.ServerEvent, audience: Audience, opts: PublishOptions = {}): void {
    this.published.push({ ev, audience, opts });
  }

  ofType<K extends T.ServerEvent['type']>(type: K): Array<Extract<T.ServerEvent, { type: K }>> {
    return this.published.filter(p => p.ev.type === type).map(p => p.ev as Extract<T.ServerEvent, { type: K }>);
  }

  /** What `userId` would receive of everything published so far, ignoring audience membership. */
  viewOf(userId: number): T.ServerEvent[] {
    return this.published.flatMap(p => {
      const ev = p.opts.redact ? p.opts.redact(userId) : p.ev;
      return ev ? [ev] : [];
    });
  }

  closeSession(sessionId: number): void {
    this.closedSessions.push(sessionId);
  }

  connectedUserIds(): number[] {
    return [...this.connected];
  }

  onPresence(cb: (userId: number, online: boolean) => void): () => void {
    this.#presence.add(cb);
    return () => this.#presence.delete(cb);
  }

  emitPresence(userId: number, online: boolean): void {
    for (const cb of [...this.#presence]) cb(userId, online);
  }
}

// =====================================================================================================
// NetStatsService (WP0.5)
// =====================================================================================================

/**
 * Records every record() call (WP3's tests assert that pings reach it) and aggregates them with the real
 * in-memory implementation, so stats() answers exactly as core would. `cannedStats` replaces the
 * aggregate (admin UI tests).
 */
export class FakeNetStats implements NetStatsService {
  readonly recorded: Array<{ userId: number; sample: NetSample; at: number }> = [];
  cannedStats: T.NetStatsResponse | null = null;
  readonly #real = new InMemoryNetStats();

  record(userId: number, sample: NetSample, at: number): void {
    this.recorded.push({ userId, sample: { ...sample }, at });
    this.#real.record(userId, sample, at);
  }

  stats(windowMs: number, now: number): T.NetStatsResponse {
    return this.cannedStats ?? this.#real.stats(windowMs, now);
  }
}

// =====================================================================================================
// A full set of overrides
// =====================================================================================================

export interface FakeServices {
  auth: FakeAuth; channels: FakeChannels; projects: FakeProjects; docs: FakeDocService; presence: FakePresence;
  collab: FakeCollabAdmin; comments: FakeComments; compile: FakeCompile; history: FakeHistory;
  netStats: FakeNetStats;   // WP0.5
}

/** Fakes for every business module, plus the matching startTestServer({ overrides }) value. */
export function fakeServices(opts: { blobs?: BlobStore; messages?: MessageRepo } = {}): FakeServices & { overrides: ServiceOverrides } {
  const f: FakeServices = {
    auth: new FakeAuth(), channels: new FakeChannels({ messages: opts.messages }), projects: new FakeProjects(),
    docs: new FakeDocService({ blobs: opts.blobs }), presence: new FakePresence(), collab: new FakeCollabAdmin(),
    comments: new FakeComments(), compile: new FakeCompile(), history: new FakeHistory(), netStats: new FakeNetStats(),
  };
  return {
    ...f,
    overrides: {
      auth: f.auth, channels: f.channels, projects: f.projects,
      collab: { docs: f.docs, presence: f.presence, collab: f.collab },
      comments: f.comments, compile: f.compile, history: f.history, netStats: f.netStats,
    },
  };
}
