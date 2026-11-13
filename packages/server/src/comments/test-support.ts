// Test helpers for WP8 (imported by *.test.ts only). The other modules are not built yet in the parallel
// phase, so the comments tests run against WP0's fakes plus two small database-backed stand-ins:
//   - DbProjects: ProjectService answered from the rows the testing factories insert (topicIdOf, pathOf);
//   - StoredDocs: a DocService that only reads doc_state and lets a test fire onDocStored / onProjectChanged
//     with the Y.Doc it controls (what WP3's Hocuspocus hook does after a store).

import type * as T from '@labtex/shared';
import * as Y from 'yjs';
import { SqlAccessService } from '../access/access.ts';
import { SqliteSettingsStore } from '../config/settings.ts';
import type { Db, Deps, DocService, MessageRepo, ProjectService } from '../contracts.ts';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { SqlMessageRepo } from '../db/repos/messages.ts';
import type { ServiceOverrides } from '../main.ts';
import { FakeChannels, FakeEventHub, FakeHistory, fakeServices } from '../testing/fakes.ts';
import { anchorBytesAt, encodeAnchorPosition } from './codec.ts';

type DocStored = Parameters<Parameters<DocService['onDocStored']>[0]>[0];
type ProjectChanged = Parameters<Parameters<DocService['onProjectChanged']>[0]>[0];

export class DbProjects implements ProjectService {
  readonly #db: () => Db;
  constructor(db: Db | (() => Db)) {
    this.#db = typeof db === 'function' ? db : () => db;
  }

  get(projectId: number): T.ProjectRow | null {
    const p = this.#db().get<{
      id: number; name: string; channel_id: number; channel_role: T.ChannelProjectRole; main_file_id: number | null; compiler: T.Compiler;
      shell_escape: T.ShellEscape; auto_compile: number; format_cache: number; fast_pass: number; memoize: number; include_only: string | null;
      include_only_by: number | null; compile_timeout_ms: number | null; spell_lang: 'en' | 'off'; created_by: number; created_at: number;
      archived_at: number | null; deleted_at: number | null;
    }>(`SELECT * FROM projects WHERE id = ?`, projectId);
    if (!p) return null;
    return {
      id: p.id, name: p.name, channelId: p.channel_id, channelRole: p.channel_role, mainFileId: p.main_file_id, compiler: p.compiler,
      shellEscape: p.shell_escape, autoCompile: p.auto_compile === 1, formatCache: p.format_cache === 1, fastPass: p.fast_pass === 1,
      memoize: p.memoize === 1, includeOnly: p.include_only === null ? null : (JSON.parse(p.include_only) as string[]),
      includeOnlyBy: p.include_only_by, compileTimeoutMs: p.compile_timeout_ms, spellLang: p.spell_lang, createdBy: p.created_by,
      createdAt: p.created_at, archivedAt: p.archived_at, deletedAt: p.deleted_at,
    };
  }

  addMember(): void {
    throw new Error('DbProjects.addMember is not needed by WP8');
  }

  topicIdOf(projectId: number): number | null {
    return this.#db().get<{ id: number }>(`SELECT id FROM topics WHERE project_id = ?`, projectId)?.id ?? null;
  }

  pathOf(fileId: number): { projectId: number; path: string; kind: T.FileKind } | null {
    const r = this.#db().get<{ project_id: number; path: string; kind: T.FileKind }>(
      `SELECT project_id, path, kind FROM files WHERE id = ?`, fileId);
    return r ? { projectId: r.project_id, path: r.path, kind: r.kind } : null;
  }
}

export class StoredDocs implements DocService {
  readonly #db: () => Db;
  readonly #stored = new Set<(ev: DocStored) => void>();
  readonly #changed = new Set<(ev: ProjectChanged) => void>();
  /** Texts set by the test override doc_state. */
  readonly texts = new Map<number, string>();

  constructor(db: Db | (() => Db)) {
    this.#db = typeof db === 'function' ? db : () => db;
  }

  getText(fileId: number): string {
    const t = this.texts.get(fileId) ?? this.#db().get<{ text: string }>(`SELECT text FROM doc_state WHERE file_id = ?`, fileId)?.text;
    if (t === undefined) throw new Error(`StoredDocs: no text for file ${fileId}`);
    return t;
  }

  /** What WP3 does after onStoreDocument: the stored doc and its text. */
  emitStored(projectId: number, fileId: number, doc: Y.Doc): void {
    const text = doc.getText('content').toString();
    this.texts.set(fileId, text);
    for (const cb of [...this.#stored]) cb({ projectId, fileId, doc, text });
  }

  emitTreeChanged(projectId: number, userId: number | null = null): void {
    for (const cb of [...this.#changed]) cb({ projectId, fileId: null, userId, kind: 'tree', chars: 0, reason: 'tree' });
  }

  onDocStored(cb: (ev: DocStored) => void): () => void {
    this.#stored.add(cb);
    return () => this.#stored.delete(cb);
  }

  onProjectChanged(cb: (ev: ProjectChanged) => void): () => void {
    this.#changed.add(cb);
    return () => this.#changed.delete(cb);
  }

  getProjectSnapshot(): never {
    throw new Error('StoredDocs: not needed by WP8');
  }

  async ensureBlobs(): Promise<void> {}

  async readBytes(): Promise<Buffer> {
    throw new Error('StoredDocs: not needed by WP8');
  }

  async replaceText(): Promise<{ changed: boolean }> {
    throw new Error('StoredDocs: not needed by WP8');
  }

  async replaceTextIf(): Promise<{ changed: boolean; stale: boolean }> {
    throw new Error('StoredDocs: not needed by WP8');
  }

  async writeFile(): Promise<T.FileEntry> {
    throw new Error('StoredDocs: not needed by WP8');
  }

  async deleteFile(): Promise<number[]> {
    throw new Error('StoredDocs: not needed by WP8');
  }

  moveFile(): T.FileEntry[] {
    throw new Error('StoredDocs: not needed by WP8');
  }
}

export interface UnitDeps extends Deps {
  db: SqliteDb;
  events: FakeEventHub;
  channels: FakeChannels;
  history: FakeHistory;
  docs: StoredDocs;
  projects: DbProjects;
}

/**
 * A Deps for calling CommentsModule directly: an in-memory, migrated database with the real settings,
 * access and message repository, and fakes (recording) for events, channels and history. Members the
 * comments module never touches are left out.
 */
export function unitDeps(): UnitDeps {
  const db = openDb(':memory:');
  migrate(db);
  const settings = new SqliteSettingsStore(db);
  const messages = new SqlMessageRepo(db);
  return {
    db, settings, messages,
    access: new SqlAccessService({ db, settings }),
    events: new FakeEventHub(),
    channels: new FakeChannels({ messages }),
    history: new FakeHistory(),
    docs: new StoredDocs(db),
    projects: new DbProjects(db),
  } as unknown as UnitDeps;
}

/** base64 anchor positions for [from, to) of `doc`'s content (from assoc 0, to assoc −1, as makeAnchor). */
export function anchorIn(doc: Y.Doc, from: number, to: number): { from: string; to: string } {
  const bytes = anchorBytesAt(doc, from, to);
  return { from: encodeAnchorPosition(bytes.from), to: encodeAnchorPosition(bytes.to) };
}

/**
 * Two Y.Docs kept in sync like a browser and the server's Hocuspocus copy: every update of one is applied
 * to the other. The "server" doc is what onDocStored hands to the anchor check.
 */
export function syncedDocs(text: string): { server: Y.Doc; client: Y.Doc; destroy(): void } {
  const server = new Y.Doc();
  server.getText('content').insert(0, text);
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server));
  const toClient = (u: Uint8Array, origin: unknown) => {
    if (origin !== 'sync') Y.applyUpdate(client, u, 'sync');
  };
  const toServer = (u: Uint8Array, origin: unknown) => {
    if (origin !== 'sync') Y.applyUpdate(server, u, 'sync');
  };
  server.on('update', toClient);
  client.on('update', toServer);
  return {
    server, client,
    destroy() {
      server.off('update', toClient);
      client.off('update', toServer);
      server.destroy();
      client.destroy();
    },
  };
}

/** A MessageRepo that forwards to the server's own once it exists (fakes are built before the server). */
export function lateMessageRepo(get: () => MessageRepo): MessageRepo {
  return new Proxy({} as MessageRepo, {
    get: (_t, prop) => {
      const repo = get() as unknown as Record<PropertyKey, unknown>;
      const v = repo[prop];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(repo) : v;
    },
  });
}

export interface CommentsTestServices {
  channels: FakeChannels;
  history: FakeHistory;
  stored: StoredDocs;
  /** startTestServer options: these fakes, the real comments module, and `deps` captured for the helpers. */
  overrides: ServiceOverrides;
  mount: (app: unknown, deps: Deps) => void;
  deps(): Deps;
}

/**
 * Fakes for startTestServer with the real comments module: FakeChannels writes its system messages as real
 * rows (through the server's MessageRepo), projects and documents are read from the database, and every
 * other business module is WP0's fake.
 */
export function commentsTestServices(): CommentsTestServices {
  let deps: Deps | null = null;
  const mustDeps = () => {
    if (!deps) throw new Error('commentsTestServices: the server has not started yet');
    return deps;
  };
  const f = fakeServices();
  const channels = new FakeChannels({ messages: lateMessageRepo(() => mustDeps().messages) });
  const stored = new StoredDocs(() => mustDeps().db);
  return {
    channels,
    history: f.history,
    stored,
    overrides: {
      auth: f.auth, channels, projects: new DbProjects(() => mustDeps().db),
      collab: { docs: stored, presence: f.presence, collab: f.collab },
      compile: f.compile, history: f.history, netStats: f.netStats,
    },
    mount: (_app, d) => {
      deps = d;
    },
    deps: mustDeps,
  };
}
