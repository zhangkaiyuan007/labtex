// Direct-insert factories for tests and the e2e harness (ARCH §9.2, §9.6): rows go straight into SQLite,
// so fixtures do not depend on any module's HTTP API being implemented. They write what the modules
// themselves would write — e.g. a project gets its owner row, its paper topic, folder rows for every
// parent directory, and a doc_state row per text file (§5.4.1) — so real modules can take over the data.
//
// Factories only touch the database (and the BlobStore for binary files). Code holding a running core
// must also drop AccessService caches afterwards; TestServer's wrappers do that.

import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { pickColorIndex } from '@labtex/shared';
import type {
  Channel, ChannelProjectRole, ChannelRole, ChannelVisibility, ColorIndex, Compiler, FileEntry, ProjectDetail, ProjectRole,
  SiteRole,
} from '@labtex/shared';
import * as Y from 'yjs';
import type { BlobStore, Db } from '../contracts.ts';
import { hashSessionToken, newSessionToken } from '../http/session.ts';

/** Every factory user's password unless one is given. */
export const TEST_PASSWORD = 'labtex-test-password';

const SESSION_TTL_MS = 30 * 86_400_000;
const hashCache = new Map<string, string>();

/**
 * §4.2 format: 'scrypt$16384$8$1$<salt base64>$<hash base64>' (64-byte key, 16-byte salt). Cached per
 * password: factories create many users and scrypt is deliberately slow.
 */
export function passwordHash(password: string): string {
  let h = hashCache.get(password);
  if (!h) {
    const salt = randomBytes(16);
    const key = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    h = `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
    hashCache.set(password, h);
  }
  return h;
}

let seq = 0;
/** A unique, valid username / slug fragment (^[a-z0-9][a-z0-9_.-]*$). */
function uniq(prefix: string): string {
  seq++;
  return `${prefix}${seq}${randomBytes(3).toString('hex')}`;
}

export interface FactoryUser {
  id: number; username: string; displayName: string; siteRole: SiteRole; colorIndex: ColorIndex; password: string;
}

export function insertUser(db: Db, p: {
  username?: string; displayName?: string; siteRole?: SiteRole; colorIndex?: ColorIndex; email?: string | null;
  password?: string; disabled?: boolean; now?: number;
} = {}): FactoryUser {
  const now = p.now ?? Date.now();
  const username = p.username ?? uniq('u');
  const displayName = p.displayName ?? username;
  const siteRole = p.siteRole ?? 'member';
  const password = p.password ?? TEST_PASSWORD;
  // Same default as registration (§4.2): the least-used colour, ties to the smallest index.
  const colorIndex = p.colorIndex ?? pickColorIndex(colorCounts(db));
  const { lastInsertRowid: id } = db.run(
    `INSERT INTO users(username, display_name, email, password_hash, site_role, color_index, created_at, disabled_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    username, displayName, p.email ?? null, passwordHash(password), siteRole, colorIndex, now, p.disabled ? now : null);
  return { id, username, displayName, siteRole, colorIndex, password };
}

function colorCounts(db: Db): number[] {
  const counts = new Array<number>(8).fill(0);
  for (const r of db.all<{ c: number; n: number }>(
    `SELECT color_index AS c, count(*) AS n FROM users WHERE disabled_at IS NULL GROUP BY color_index`)) counts[r.c] = r.n;
  return counts;
}

/** A session row exactly as Sessions.create writes it; returns the cookie token. */
export function insertSession(db: Db, userId: number, p: { now?: number; expiresAt?: number; userAgent?: string } = {}): {
  token: string; sessionId: number; cookie: string;
} {
  const now = p.now ?? Date.now();
  const token = newSessionToken();
  const { lastInsertRowid: sessionId } = db.run(
    `INSERT INTO sessions(token_hash, user_id, created_at, last_used_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    hashSessionToken(token), userId, now, now, p.expiresAt ?? now + SESSION_TTL_MS, p.userAgent ?? 'labtex-tests', '127.0.0.1');
  return { token, sessionId, cookie: `labtex_sid=${token}` };
}

export interface FactoryChannel {
  id: number; slug: string; name: string; visibility: ChannelVisibility; generalTopicId: number; createdBy: number;
}

/** A channel, its "一般" topic (same transaction, §3.4), and the creator as channel admin. */
export function insertChannel(db: Db, createdBy: number, p: {
  name?: string; slug?: string; visibility?: ChannelVisibility; description?: string; archived?: boolean; now?: number;
} = {}): FactoryChannel {
  const now = p.now ?? Date.now();
  const slug = p.slug ?? uniq('c');
  const name = p.name ?? slug;
  const visibility = p.visibility ?? 'public';
  return db.tx(() => {
    const { lastInsertRowid: id } = db.run(
      `INSERT INTO channels(slug, name, description, visibility, created_by, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      slug, name, p.description ?? '', visibility, createdBy, now, p.archived ? now : null);
    const { lastInsertRowid: generalTopicId } = db.run(
      `INSERT INTO topics(channel_id, kind, title, created_by, created_at) VALUES (?, 'general', '一般', ?, ?)`, id, createdBy, now);
    db.run(`INSERT INTO channel_members(channel_id, user_id, role, joined_at) VALUES (?, ?, 'admin', ?)`, id, createdBy, now);
    return { id, slug, name, visibility, generalTopicId, createdBy };
  });
}

/** Adds or changes a channel membership. */
export function addChannelMember(db: Db, channelId: number, userId: number, role: ChannelRole = 'member'): void {
  db.run(
    `INSERT INTO channel_members(channel_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(channel_id, user_id) DO UPDATE SET role = excluded.role`, channelId, userId, role, Date.now());
}

/** A discussion topic in a channel. */
export function insertTopic(db: Db, channelId: number, createdBy: number, p: { title?: string } = {}): number {
  return db.run(`INSERT INTO topics(channel_id, kind, title, created_by, created_at) VALUES (?, 'discussion', ?, ?, ?)`,
    channelId, p.title ?? uniq('topic'), createdBy, Date.now()).lastInsertRowid;
}

export interface FactoryProject {
  id: number; name: string; channelId: number; topicId: number; ownerId: number; mainFileId: number | null;
  files: FileEntry[]; createdAt: number;
}

/**
 * A project in `channelId` owned by `ownerId`: owner membership, paper topic, files (folders for every
 * parent directory; text files with doc_state; binary files through `blobs`), and main_file_id (mainPath,
 * else main.tex, else the first .tex file).
 */
export async function insertProject(db: Db, ownerId: number, p: {
  channelId: number; name?: string; files?: Record<string, string | Uint8Array>; mainPath?: string;
  channelRole?: ChannelProjectRole; compiler?: Compiler; archived?: boolean; deleted?: boolean; blobs?: BlobStore; now?: number;
}): Promise<FactoryProject> {
  const now = p.now ?? Date.now();
  const name = p.name ?? uniq('paper');
  const files = p.files ?? {};

  // Binary blobs are written first (async); the rows then go in one transaction.
  const binaries = new Map<string, { hash: string; size: number }>();
  for (const [path, content] of Object.entries(files)) {
    if (typeof content === 'string') continue;
    if (!p.blobs) throw new Error(`insertProject: binary file ${path} needs a BlobStore`);
    binaries.set(path, await p.blobs.put(content, { durable: true }));
  }

  return db.tx(() => {
    const { lastInsertRowid: id } = db.run(
      `INSERT INTO projects(name, channel_id, channel_role, compiler, created_by, created_at, updated_at, last_activity_at, archived_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      name, p.channelId, p.channelRole ?? 'editor', p.compiler ?? 'pdflatex', ownerId, now, now, now,
      p.archived ? now : null, p.deleted ? now : null);
    db.run(`INSERT INTO project_members(project_id, user_id, role, added_by, added_at) VALUES (?, ?, 'owner', ?, ?)`, id, ownerId, ownerId, now);
    const { lastInsertRowid: topicId } = db.run(
      `INSERT INTO topics(channel_id, kind, title, project_id, created_by, created_at) VALUES (?, 'paper', ?, ?, ?, ?)`,
      p.channelId, name.slice(0, 120), id, ownerId, now);

    const entries: FileEntry[] = [];
    const folders = new Set<string>();
    const addFolder = (path: string) => {
      if (folders.has(path)) return;
      const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
      if (parent) addFolder(parent);
      folders.add(path);
      const { lastInsertRowid: fid } = db.run(
        `INSERT INTO files(project_id, path, kind, size, created_by, created_at, updated_at) VALUES (?, ?, 'folder', 0, ?, ?, ?)`,
        id, path, ownerId, now, now);
      entries.push({ id: fid, path, kind: 'folder', size: 0, contentHash: null, updatedAt: now });
    };

    for (const [path, content] of Object.entries(files)) {
      if (path.includes('/')) addFolder(path.slice(0, path.lastIndexOf('/')));
      if (typeof content === 'string') {
        const bytes = Buffer.from(content, 'utf8');
        const hash = createHash('sha256').update(bytes).digest('hex');
        const { lastInsertRowid: fid } = db.run(
          `INSERT INTO files(project_id, path, kind, content_hash, size, created_by, created_at, updated_at) VALUES (?, ?, 'text', ?, ?, ?, ?, ?)`,
          id, path, hash, bytes.length, ownerId, now, now);
        db.run(`INSERT INTO doc_state(file_id, ystate, text, text_hash, last_seq, updated_at) VALUES (?, ?, ?, ?, 0, ?)`,
          fid, ystateOf(content), content, hash, now);
        entries.push({ id: fid, path, kind: 'text', size: bytes.length, contentHash: hash, updatedAt: now });
      } else {
        const blob = binaries.get(path)!;
        const { lastInsertRowid: fid } = db.run(
          `INSERT INTO files(project_id, path, kind, blob_hash, content_hash, size, created_by, created_at, updated_at)
           VALUES (?, ?, 'binary', ?, ?, ?, ?, ?, ?)`, id, path, blob.hash, blob.hash, blob.size, ownerId, now, now);
        entries.push({ id: fid, path, kind: 'binary', size: blob.size, contentHash: blob.hash, updatedAt: now });
      }
    }

    const mainPath = p.mainPath ?? (files['main.tex'] !== undefined ? 'main.tex'
      : Object.keys(files).find(f => f.endsWith('.tex') && typeof files[f] === 'string'));
    const main = mainPath === undefined ? undefined : entries.find(e => e.path === mainPath && e.kind === 'text');
    if (mainPath !== undefined && p.mainPath !== undefined && !main) throw new Error(`insertProject: mainPath ${mainPath} is not a text file`);
    if (main) db.run(`UPDATE projects SET main_file_id = ? WHERE id = ?`, main.id, id);

    return { id, name, channelId: p.channelId, topicId, ownerId, mainFileId: main?.id ?? null, files: entries, createdAt: now };
  });
}

/** Adds or changes an explicit project role. */
export function addProjectMember(db: Db, projectId: number, userId: number, role: ProjectRole, addedBy: number | null = null): void {
  db.run(
    `INSERT INTO project_members(project_id, user_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role`, projectId, userId, role, addedBy, Date.now());
}

/** Y.encodeStateAsUpdate of a fresh document whose content is `text` (§5.4.1). */
export function ystateOf(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, text);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

// ---------------------------------------------------------------------------------------------------
// Row → API shape (what the real endpoints return; used by TestServer.createChannel / createProject)
// ---------------------------------------------------------------------------------------------------

export function channelView(db: Db, channelId: number, viewerId: number): Channel {
  const c = db.get<{
    id: number; slug: string; name: string; description: string; visibility: ChannelVisibility; position: number; archived_at: number | null;
  }>(`SELECT id, slug, name, description, visibility, position, archived_at FROM channels WHERE id = ?`, channelId);
  if (!c) throw new Error(`channel ${channelId} not found`);
  const me = db.get<{ role: ChannelRole; notify: Channel['notify'] }>(
    `SELECT role, notify FROM channel_members WHERE channel_id = ? AND user_id = ?`, channelId, viewerId);
  const general = db.get<{ id: number }>(`SELECT id FROM topics WHERE channel_id = ? AND kind = 'general'`, channelId);
  const stats = db.get<{ n: number }>(`SELECT count(*) AS n FROM channel_members WHERE channel_id = ?`, channelId)!;
  const last = db.get<{ at: number | null }>(`SELECT max(last_message_at) AS at FROM topics WHERE channel_id = ?`, channelId)!;
  return {
    id: c.id, slug: c.slug, name: c.name, description: c.description, visibility: c.visibility, position: c.position,
    archived: c.archived_at !== null, myRole: me?.role ?? null, notify: me?.notify ?? null, unread: 0, mentions: 0,
    liveProjectIds: [], generalTopicId: general?.id ?? 0, lastMessageAt: last.at, memberCount: stats.n, recentTopics: [],
  };
}

export function projectDetailView(db: Db, projectId: number, viewerRole: ProjectRole): ProjectDetail {
  const p = db.get<{
    id: number; name: string; channel_id: number; channel_role: ChannelProjectRole; main_file_id: number | null; compiler: Compiler;
    shell_escape: ProjectDetail['settings']['shellEscape']; auto_compile: number; format_cache: number; fast_pass: number; memoize: number;
    include_only: string | null; include_only_by: number | null; compile_timeout_ms: number | null; spell_lang: 'en' | 'off';
    created_by: number; created_at: number; last_activity_at: number; archived_at: number | null; deleted_at: number | null;
  }>(`SELECT * FROM projects WHERE id = ?`, projectId);
  if (!p) throw new Error(`project ${projectId} not found`);
  const topic = db.get<{ id: number }>(`SELECT id FROM topics WHERE project_id = ?`, projectId);
  const owner = db.get<{ user_id: number }>(`SELECT user_id FROM project_members WHERE project_id = ? AND role = 'owner'`, projectId);
  const files = db.all<{ id: number; path: string; kind: FileEntry['kind']; size: number; content_hash: string | null; updated_at: number }>(
    `SELECT id, path, kind, size, content_hash, updated_at FROM files WHERE project_id = ? ORDER BY path`, projectId);
  const members = db.all<{ user_id: number; role: ProjectRole }>(
    `SELECT user_id, role FROM project_members WHERE project_id = ? ORDER BY added_at, user_id`, projectId);
  return {
    id: p.id, name: p.name, channelId: p.channel_id, topicId: topic?.id ?? 0, myRole: viewerRole, ownerId: owner?.user_id ?? p.created_by,
    createdAt: p.created_at, lastActivityAt: p.last_activity_at, archived: p.archived_at !== null, deletedAt: p.deleted_at,
    settings: {
      compiler: p.compiler, mainFileId: p.main_file_id, shellEscape: p.shell_escape, autoCompile: p.auto_compile === 1,
      formatCache: p.format_cache === 1, fastPass: p.fast_pass === 1, memoize: p.memoize === 1,
      includeOnly: p.include_only === null ? null : (JSON.parse(p.include_only) as string[]), includeOnlyBy: p.include_only_by,
      compileTimeoutMs: p.compile_timeout_ms, spellLang: p.spell_lang, channelRole: p.channel_role,
    },
    files: files.map(f => ({ id: f.id, path: f.path, kind: f.kind, size: f.size, contentHash: f.content_hash, updatedAt: f.updated_at })),
    members: members.map(m => ({ userId: m.user_id, role: m.role, source: 'explicit' as const })),
  };
}
