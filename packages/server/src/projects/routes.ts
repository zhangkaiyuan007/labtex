// Project and file endpoints (ARCH §4.4 #48–63, #97, #99). JSON routes go through route() (declared
// permission, zod schema); the per-field and "self or manager" rules that a single `perm` cannot express are
// checked in the handlers. The two binary endpoints (#62 raw file, #63 zip) do their own session and
// permission checks.

import {
  basename, classifyFile, dirname, HttpError, joinPath, parsePathParam,
  type Api, type FileEntry, type PatchProject, type ProjectAction, type ProjectDetail, type ProjectSummary, type ProjectTemplate,
} from '@labtex/shared';
import type { Context } from 'hono';
import { collabOf, type Collab } from '../collab/index.ts';
import type { Deps, SessionInfo } from '../contracts.ts';
import type { App, AppEnv } from '../http/app.ts';
import { sendBytes, sendFile } from '../http/range.ts';
import { route } from '../http/route.ts';
import { sha256hex } from '../storage/blobs.ts';
import { log } from '../log.ts';
import {
  announceProject, assertCanCreate, compilerFor, FileInserter, insertProjectRow, revealProject,
} from './create.ts';
import { postSystemLine, publishMember, publishRemoved, publishSettings, publishUpsert } from './events.ts';
import { importProject } from './import.ts';
import { searchProject } from './search.ts';
import { setMemberRole } from './service.ts';
import { TEMPLATES } from './templates.ts';
import { loadProjectRow, ownerIdOf, toDetail, topicIdOf, toSummary, type ProjectDbRow } from './views.ts';
import { buildZip } from './zip.ts';

const MIB = 1024 * 1024;
type Res<K extends keyof Api> = Api[K]['res'];

/** The collaboration layer of this core (WP3-internal operations); absent only when tests replace it. */
function collab(deps: Deps): Collab {
  const c = collabOf(deps);
  if (!c) throw new Error('the collab module is not the real one (replaced by a fake?)');
  return c;
}

function liveProject(deps: Deps, projectId: number): ProjectDbRow {
  const row = loadProjectRow(deps.db, projectId);
  if (!row || row.deleted_at !== null) throw new HttpError('not_found', '论文不存在');
  return row;
}

export function detailFor(deps: Deps, projectId: number, userId: number): ProjectDetail {
  const row = loadProjectRow(deps.db, projectId);
  const role = deps.access.projectRole(userId, projectId);
  if (!row || !role) throw new HttpError('not_found', '论文不存在');
  return toDetail(deps.db, row, role);
}

// -------------------------------------------------------------------------------------------- lists

/**
 * #48. Default: the live papers the user can open; `archived=1`: the archived ones; `deleted=1`: the
 * recycle bin — papers the user owns (every deleted paper for a site admin), restorable for 7 days.
 */
export function listProjects(deps: Deps, session: SessionInfo, q: Api['GET /api/projects']['req']): ProjectSummary[] {
  const { db, access } = deps;
  const uid = session.userId;
  const admin = session.user.siteRole === 'admin';
  let out: ProjectSummary[];
  if (q.deleted === '1') {
    // A paper without its topic is an import still running (or abandoned): not deleted, never restorable.
    const revealed = `EXISTS (SELECT 1 FROM topics t WHERE t.project_id = p.id)`;
    const rows = admin
      ? db.all<ProjectDbRow>(`SELECT p.* FROM projects p WHERE p.deleted_at IS NOT NULL AND ${revealed}`)
      : db.all<ProjectDbRow>(
        `SELECT p.* FROM projects p JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ? AND pm.role = 'owner'
          WHERE p.deleted_at IS NOT NULL AND ${revealed}`, uid);
    out = rows.map(r => toSummary(db, r, 'owner'));
  } else {
    const archived = q.archived === '1' ? 'IS NOT NULL' : 'IS NULL';
    const rows = admin
      ? db.all<ProjectDbRow>(`SELECT * FROM projects WHERE deleted_at IS NULL AND archived_at ${archived}`)
      : db.all<ProjectDbRow>(
        `SELECT p.* FROM projects p WHERE p.deleted_at IS NULL AND p.archived_at ${archived} AND (
           EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = ?)
           OR (p.channel_role <> 'none' AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = p.channel_id AND cm.user_id = ?)))`,
        uid, uid);
    out = rows.flatMap(r => {
      const role = access.projectRole(uid, r.id);
      return role ? [toSummary(db, r, role)] : [];
    });
  }
  return out.sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.id - a.id);
}

// ------------------------------------------------------------------------------------------- routes

export function registerProjectRoutes(app: App, deps: Deps): void {
  route(app, 'GET /api/projects', { perm: {} }, ({ body, session }) => ({ projects: listProjects(deps, session, body) }));

  route(app, 'POST /api/projects', { perm: {} }, ({ body, session }) => {
    assertCanCreate(deps, session, body.channelId);
    const template: ProjectTemplate = body.template ?? 'article';
    const t = TEMPLATES[template];
    const projectId = deps.db.tx(() => {
      const id = insertProjectRow(deps, {
        name: body.name, channelId: body.channelId, ownerId: session.userId, compiler: compilerFor(deps, t.compiler), hidden: true,
      });
      const ins = new FileInserter(deps, id, session.userId);
      let mainFileId: number | null = null;
      for (const [path, text] of Object.entries(t.files)) {
        const fid = ins.text(path, text);
        if (path === t.mainPath) mainFileId = fid;
      }
      revealProject(deps, { projectId: id, channelId: body.channelId, name: body.name, ownerId: session.userId, mainFileId });
      return id;
    });
    announceProject(deps, projectId, session.userId, template);
    return { project: detailFor(deps, projectId, session.userId) };
  });

  route(app, 'POST /api/projects/import', { perm: {} }, async ({ body, session }) => {
    const projectId = await importProject(deps, session, body);
    announceProject(deps, projectId, session.userId, 'import');
    return { project: detailFor(deps, projectId, session.userId) };
  });

  route(app, 'GET /api/projects/:projectId', { perm: { project: 'project.read' } }, ({ params, session }) => ({
    project: detailFor(deps, params.projectId, session.userId),
  }));

  route(app, 'PATCH /api/projects/:projectId', { perm: { project: 'project.read' } }, ({ params, body, session }) => {
    patchProject(deps, params.projectId, session, body);
    return { project: detailFor(deps, params.projectId, session.userId) };
  });

  route(app, 'DELETE /api/projects/:projectId', { perm: { project: 'project.admin' } }, ({ params, body, session }) => {
    const row = liveProject(deps, params.projectId);
    if (body.confirmName.trim() !== row.name) throw new HttpError('invalid', '输入的论文名称不一致', { field: 'confirmName' });
    const audience = deps.access.usersForProject(row.id);
    deps.db.run(`UPDATE projects SET deleted_at = ?, updated_at = ? WHERE id = ?`, Date.now(), Date.now(), row.id);
    deps.access.invalidate({ projectId: row.id });
    publishRemoved(deps, row.id, audience, 'deleted');
    collab(deps).disconnectProject(row.id);
    log.info('project deleted', { projectId: row.id, by: session.userId });
    return { ok: true };
  });

  // Not requireProject: a deleted project has no role for anyone (§4.3). The explicit owner or an admin.
  route(app, 'POST /api/projects/:projectId/undelete', { perm: {} }, ({ params, session }) => {
    const row = loadProjectRow(deps.db, params.projectId);
    const isOwner = ownerIdOf(deps.db, params.projectId) === session.userId;
    const revealed = row !== null && topicIdOf(deps.db, row.id) !== null;   // see listProjects
    if (!row || row.deleted_at === null || !revealed || !(isOwner || session.user.siteRole === 'admin')) {
      throw new HttpError('not_found', '回收站里没有这篇论文');
    }
    deps.db.run(`UPDATE projects SET deleted_at = NULL, updated_at = ? WHERE id = ?`, Date.now(), row.id);
    deps.access.invalidate({ projectId: row.id });
    publishUpsert(deps, row.id);
    return { project: detailFor(deps, row.id, session.userId) };
  });

  // ------------------------------------------------------------------------------------- members

  route(app, 'PUT /api/projects/:projectId/members/:userId', { perm: { project: 'members.manage' } }, ({ params, body, session }) => {
    const { added } = setMemberRole(deps, params.projectId, params.userId, body.role, session.userId);
    if (added) {
      postSystemLine(deps, params.projectId, { type: 'member_joined', userId: params.userId, projectId: params.projectId, role: body.role, via: 'added' });
    }
    return { member: { userId: params.userId, role: body.role, source: 'explicit' as const } };
  });

  // members.manage, or leaving yourself (anyone but the owner).
  route(app, 'DELETE /api/projects/:projectId/members/:userId', { perm: { project: 'project.read' } }, ({ params, session }) => {
    const { projectId, userId } = params;
    if (userId !== session.userId) deps.access.requireProject(session.userId, projectId, 'members.manage');
    const current = deps.db.get<{ role: string }>(`SELECT role FROM project_members WHERE project_id = ? AND user_id = ?`, projectId, userId);
    if (!current) throw new HttpError('not_found', '这个人不是论文的成员');
    if (current.role === 'owner') throw new HttpError('conflict', '所有者不能退出或被移除，先转让所有权');
    deps.db.run(`DELETE FROM project_members WHERE project_id = ? AND user_id = ?`, projectId, userId);
    deps.access.invalidate({ projectId });
    const role = publishMember(deps, projectId, userId);
    if (role === null) publishRemoved(deps, projectId, [userId], 'access_revoked');
    deps.collab.disconnectUser(projectId, userId);
    return { ok: true };
  });

  route(app, 'POST /api/projects/:projectId/transfer', { perm: { project: 'project.admin' } }, ({ params, body, session }) => {
    const { projectId } = params;
    const target = deps.db.get<{ disabled_at: number | null }>(`SELECT disabled_at FROM users WHERE id = ?`, body.userId);
    if (!target || target.disabled_at !== null) throw new HttpError('not_found', '用户不存在');
    const oldOwner = ownerIdOf(deps.db, projectId);
    if (oldOwner !== body.userId) {
      const now = Date.now();
      deps.db.tx(() => {
        // The old owner stays as an editor (§4.4 #57); one owner at a time (project_single_owner).
        deps.db.run(`UPDATE project_members SET role = 'editor' WHERE project_id = ? AND role = 'owner'`, projectId);
        deps.db.run(
          `INSERT INTO project_members(project_id, user_id, role, added_by, added_at) VALUES (?, ?, 'owner', ?, ?)
           ON CONFLICT(project_id, user_id) DO UPDATE SET role = 'owner'`, projectId, body.userId, session.userId, now);
      });
      deps.access.invalidate({ projectId });
      if (oldOwner !== null) publishMember(deps, projectId, oldOwner);
      publishMember(deps, projectId, body.userId);
      publishUpsert(deps, projectId);
    }
    return { project: detailFor(deps, projectId, session.userId) };
  });

  // --------------------------------------------------------------------------------------- files

  route(app, 'POST /api/projects/:projectId/files', { perm: { project: 'file.write' } }, async ({ params, body, session }) => {
    const docs = collab(deps).docs;
    const origin = { userId: session.userId, reason: 'tree' as const };
    if (body.kind === 'folder') {
      const path = docs.checkWritablePath(params.projectId, body.path);
      if (docs.fileByPath(params.projectId, path)) throw new HttpError('conflict', `已有同名文件或文件夹：${path}`, { path });
      return { file: docs.createFolder(params.projectId, path, origin) };
    }
    const text = body.text ?? '';
    const path = docs.checkWritablePath(params.projectId, body.path);
    if (docs.fileByPath(params.projectId, path)) throw new HttpError('conflict', `已有同名文件或文件夹：${path}`, { path });
    const bytes = Buffer.byteLength(text, 'utf8');
    const maxText = deps.settings.get().limits.maxTextFileMb;
    if (bytes > maxText * MIB) throw new HttpError('too_large', `文本文件超过 ${maxText} MB 的上限`, { maxBytes: maxText * MIB });
    checkQuota(deps, params.projectId, { addFiles: 1, addBytes: bytes });
    return { file: await docs.writeFile(params.projectId, path, { kind: 'text', text }, origin) };
  });

  route(app, 'POST /api/projects/:projectId/upload', { perm: { project: 'file.write' } }, async ({ params, body, session }) => {
    const file = body.get('file');
    if (!(file instanceof File)) throw new HttpError('invalid', '缺少上传的文件', { field: 'file' });
    const dir = String(body.get('dir') ?? '').replace(/^\/+|\/+$/g, '');
    const overwrite = body.get('overwrite') === '1';
    const bytes = new Uint8Array(await file.arrayBuffer());
    return writeUpload(deps, params.projectId, session.userId, joinPath(dir, file.name), bytes, file.type || null, overwrite, 'upload');
  });

  route(app, 'PATCH /api/files/:fileId', { perm: { project: 'file.write' } }, ({ params, body, session }) => ({
    files: collab(deps).docs.moveFile(params.fileId, body.path, { userId: session.userId, reason: 'tree' }),
  }));

  route(app, 'DELETE /api/files/:fileId', { perm: { project: 'file.write' } }, async ({ params, session, projectId }) => {
    const docs = collab(deps).docs;
    const row = docs.file(params.fileId);
    if (!row) throw new HttpError('not_found', '文件不存在');
    const main = deps.db.get<{ path: string }>(
      `SELECT f.path FROM projects p JOIN files f ON f.id = p.main_file_id WHERE p.id = ?`, projectId!);
    if (main && (row.path === main.path || (row.kind === 'folder' && main.path.startsWith(`${row.path}/`)))) {
      throw new HttpError('conflict', row.kind === 'folder' ? '文件夹里有主文件，不能删除' : '主文件不能删除，先在论文设置里换一个主文件');
    }
    return { deletedIds: await docs.deleteFile(params.fileId, { userId: session.userId, reason: 'tree' }) };
  });

  route(app, 'GET /api/projects/:projectId/search', { perm: { project: 'project.read' } }, ({ params, body }) => {
    const files = deps.db.all<{ id: number; path: string }>(
      `SELECT id, path FROM files WHERE project_id = ? AND kind = 'text' ORDER BY path`, params.projectId);
    return searchProject(deps.docs, files, body.q, body.caseSensitive === '1');
  });

  route(app, 'POST /api/projects/:projectId/files/from-attachment', { perm: { project: 'file.write' } }, async ({ params, body, session }) => {
    const a = deps.db.get<{
      blob_hash: string; mime: string; uploaded_by: number; message_id: number | null;
      topic_id: number | null; thread_id: number | null; deleted_at: number | null;
    }>(`SELECT a.blob_hash, a.mime, a.uploaded_by, a.message_id, m.topic_id, m.thread_id, m.deleted_at
          FROM message_attachments a LEFT JOIN messages m ON m.id = a.message_id WHERE a.id = ?`, body.attachmentId);
    if (!a || !canReadAttachment(deps, session.userId, a)) throw new HttpError('not_found', '附件不存在');
    const bytes = new Uint8Array(await deps.blobs.read(a.blob_hash));
    return writeUpload(deps, params.projectId, session.userId, body.path, bytes, a.mime, body.overwrite === true, 'upload');
  });

  // ------------------------------------------------------------------------------- binary routes

  app.get('/api/files/:fileId/raw', async c => {
    const fileId = parsePathParam('fileId', c.req.param('fileId'));
    if (typeof fileId !== 'number') throw new HttpError('not_found', '文件不存在');
    const userId = requireSession(c);
    const row = collab(deps).docs.file(fileId);
    if (!row || row.kind === 'folder') throw new HttpError('not_found', '文件不存在');
    deps.access.requireProject(userId, row.project_id, 'project.read');
    const name = basename(row.path);
    if (row.kind === 'text') {
      const bytes = Buffer.from(deps.docs.getText(fileId), 'utf8');
      return sendBytes(c.req.raw, bytes, {
        contentType: 'text/plain; charset=utf-8', etag: `"${sha256hex(bytes)}"`, cacheControl: 'private, no-cache', filename: name, userContent: true,
      });
    }
    const mime = deps.db.get<{ mime: string | null }>(`SELECT mime FROM blobs WHERE hash = ?`, row.blob_hash!)?.mime ?? null;
    return sendFile(c.req.raw, deps.blobs.path(row.blob_hash!), {
      contentType: mimeOf(name, mime), etag: `"${row.blob_hash}"`, cacheControl: 'private, no-cache', filename: name, userContent: true,
    });
  });

  app.get('/api/projects/:projectId/zip', async c => {
    const projectId = parsePathParam('projectId', c.req.param('projectId'));
    if (typeof projectId !== 'number') throw new HttpError('not_found', '论文不存在');
    const userId = requireSession(c);
    deps.access.requireProject(userId, projectId, 'project.read');
    const row = liveProject(deps, projectId);
    const zip = await exportZip(deps, projectId);
    return sendBytes(c.req.raw, zip, {
      contentType: 'application/zip', cacheControl: 'no-store', filename: `${row.name.replace(/[/\\]/g, '_')}.zip`, disposition: 'attachment',
    });
  });
}

function requireSession(c: Context<AppEnv>): number {
  const s = c.get('session');
  if (!s) throw new HttpError('unauthenticated', '请先登录');
  return s.userId;
}

/** #62 Content-Type: what the blob was uploaded as, else by extension; the §4.1 rule sandboxes the unsafe ones. */
export function mimeOf(name: string, stored: string | null): string {
  if (stored && /^[\w.+-]+\/[\w.+-]+$/.test(stored)) return stored;
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return ({
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf',
    svg: 'image/svg+xml', eps: 'application/postscript', ps: 'application/postscript', zip: 'application/zip',
  } as Record<string, string>)[ext] ?? 'application/octet-stream';
}

/** The project's current content as a zip (#63): every file, plus empty folders, so a re-import gives the same tree. */
export async function exportZip(deps: Deps, projectId: number): Promise<Uint8Array> {
  const snap = deps.docs.getProjectSnapshot(projectId);
  const files: Array<{ path: string; bytes: Uint8Array; mtime: number }> = [];
  for (const f of snap.files) files.push({ path: f.path, bytes: await deps.docs.readBytes(f), mtime: snap.takenAt });
  const folders = deps.db.all<{ path: string }>(`SELECT path FROM files WHERE project_id = ? AND kind = 'folder' ORDER BY path`, projectId);
  for (const { path } of folders) {
    if (!snap.files.some(f => f.path.startsWith(`${path}/`))) files.push({ path: `${path}/`, bytes: new Uint8Array(0), mtime: snap.takenAt });
  }
  return buildZip(files);
}

/** Who may read an attachment (#99): its message's readers; an unsent attachment only its uploader. */
function canReadAttachment(deps: Deps, userId: number, a: {
  uploaded_by: number; message_id: number | null; topic_id: number | null; thread_id: number | null; deleted_at: number | null;
}): boolean {
  if (a.message_id === null) return a.uploaded_by === userId;
  if (a.deleted_at !== null) return false;
  if (a.topic_id !== null) return deps.access.topicAccess(userId, a.topic_id).canRead;
  if (a.thread_id !== null) {
    const t = deps.db.get<{ project_id: number }>(`SELECT project_id FROM comment_threads WHERE id = ?`, a.thread_id);
    return t !== undefined && deps.access.projectRole(userId, t.project_id) !== null;
  }
  return false;
}

/** Project quotas (limits.maxFilesPerProject, limits.maxProjectMb; 0 = unlimited). */
function checkQuota(deps: Deps, projectId: number, add: { addFiles: number; addBytes: number; replacedBytes?: number }): void {
  const limits = deps.settings.get().limits;
  if (add.addFiles > 0 && limits.maxFilesPerProject > 0) {
    const n = deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM files WHERE project_id = ? AND kind <> 'folder'`, projectId)!.n;
    if (n + add.addFiles > limits.maxFilesPerProject) {
      throw new HttpError('limit_reached', `文件数已达管理员设定的上限（${limits.maxFilesPerProject} 个）`, { limit: limits.maxFilesPerProject });
    }
  }
  if (limits.maxProjectMb > 0) {
    const total = deps.db.get<{ s: number }>(`SELECT coalesce(sum(size), 0) AS s FROM files WHERE project_id = ?`, projectId)!.s;
    if (total - (add.replacedBytes ?? 0) + add.addBytes > limits.maxProjectMb * MIB) {
      throw new HttpError('too_large', `论文总大小超过 ${limits.maxProjectMb} MB 的上限`, { maxBytes: limits.maxProjectMb * MIB });
    }
  }
}

/** An upload (#59) or an attachment added to the paper (#99): text or binary by name and content. */
async function writeUpload(deps: Deps, projectId: number, userId: number, rawPath: string, bytes: Uint8Array, mime: string | null,
                           overwrite: boolean, reason: 'upload'): Promise<{ file: FileEntry; replaced: boolean }> {
  if (/[\p{Cc}]/u.test(basename(rawPath))) throw new HttpError('invalid', '文件名里不能有控制字符', { path: rawPath });
  const limits = deps.settings.get().limits;
  if (bytes.byteLength > limits.maxUploadMb * MIB) {
    throw new HttpError('too_large', `上传超过 ${limits.maxUploadMb} MB 的上限`, { maxBytes: limits.maxUploadMb * MIB });
  }
  const docs = collab(deps).docs;
  const path = docs.checkWritablePath(projectId, rawPath);
  const existing = docs.fileByPath(projectId, path);
  if (existing?.kind === 'folder') throw new HttpError('conflict', `已有同名文件夹：${path}`, { path });
  if (existing && !overwrite) throw new HttpError('conflict', `已有同名文件：${path}`, { path, fileId: existing.id });
  checkQuota(deps, projectId, { addFiles: existing ? 0 : 1, addBytes: bytes.byteLength, replacedBytes: existing?.size ?? 0 });
  const kind = classifyFile(path, bytes, limits.maxTextFileMb * MIB);
  const origin = { userId, reason };
  const file = kind === 'text'
    ? await docs.writeFile(projectId, path, { kind: 'text', text: new TextDecoder('utf-8').decode(bytes) }, origin)
    : await docs.writeFile(projectId, path, { kind: 'binary', bytes, mime }, origin);
  return { file, replaced: existing !== null };
}

// ------------------------------------------------------------------------------------------- PATCH

const ADMIN_FIELDS = new Set<keyof PatchProject>(['name', 'channelId', 'channelRole', 'archived']);

/**
 * #52: each field needs its own action (§4.3): name, channel, channel role and archiving `project.admin`;
 * shell-escape 'full' `shell.full`; every other setting `settings.compile` (which an archived paper refuses).
 * A change of channel moves the paper topic in the same transaction (WP2) and disconnects whoever lost access.
 */
export function patchProject(deps: Deps, projectId: number, session: SessionInfo, body: PatchProject): void {
  const uid = session.userId;
  const before = liveProject(deps, projectId);
  const keys = (Object.keys(body) as Array<keyof PatchProject>).filter(k => body[k] !== undefined);
  const needs = new Set<ProjectAction>();
  for (const k of keys) needs.add(ADMIN_FIELDS.has(k) ? 'project.admin' : 'settings.compile');
  if (body.shellEscape === 'full') needs.add('shell.full');
  for (const action of needs) deps.access.requireProject(uid, projectId, action);

  const s = deps.settings.get();
  if (body.compiler !== undefined && !s.compile.allowedCompilers.includes(body.compiler)) {
    throw new HttpError('invalid', '管理员没有开放这个编译引擎', { field: 'compiler' });
  }
  if (body.compileTimeoutMs != null && body.compileTimeoutMs > s.compile.maxProjectTimeoutMs) {
    throw new HttpError('invalid', `编译超时不能超过 ${Math.round(s.compile.maxProjectTimeoutMs / 1000)} 秒`, { field: 'compileTimeoutMs' });
  }
  if (body.mainFileId != null) {
    const f = deps.db.get<{ project_id: number; kind: string; path: string }>(`SELECT project_id, kind, path FROM files WHERE id = ?`, body.mainFileId);
    if (!f || f.project_id !== projectId || f.kind !== 'text') throw new HttpError('invalid', '主文件必须是这篇论文里的文本文件', { field: 'mainFileId' });
    const clashes = collab(deps).docs.reservedConflicts(projectId, dirname(f.path));
    if (clashes.length > 0) throw new HttpError('conflict', '新主文件所在目录里有保留的文件名（编译输出会覆盖它们）', { files: clashes });
  }
  if (body.channelId !== undefined && body.channelId !== before.channel_id) {
    deps.access.requireChannel(uid, body.channelId, 'message.post');
  }

  const sets: string[] = [];
  const vals: Array<string | number | null> = [];
  const set = (col: string, v: string | number | null) => {
    sets.push(`${col} = ?`);
    vals.push(v);
  };
  if (body.name !== undefined) set('name', body.name);
  if (body.channelId !== undefined) set('channel_id', body.channelId);
  if (body.channelRole !== undefined) set('channel_role', body.channelRole);
  if (body.archived !== undefined) set('archived_at', body.archived ? (before.archived_at ?? Date.now()) : null);
  if (body.compiler !== undefined) set('compiler', body.compiler);
  if (body.mainFileId !== undefined) set('main_file_id', body.mainFileId);
  if (body.shellEscape !== undefined) set('shell_escape', body.shellEscape);
  if (body.autoCompile !== undefined) set('auto_compile', body.autoCompile ? 1 : 0);
  if (body.formatCache !== undefined) set('format_cache', body.formatCache ? 1 : 0);
  if (body.fastPass !== undefined) set('fast_pass', body.fastPass ? 1 : 0);
  if (body.memoize !== undefined) set('memoize', body.memoize ? 1 : 0);
  if (body.includeOnly !== undefined) {
    set('include_only', body.includeOnly === null ? null : JSON.stringify(body.includeOnly));
    set('include_only_by', body.includeOnly === null ? null : uid);
  }
  if (body.compileTimeoutMs !== undefined) set('compile_timeout_ms', body.compileTimeoutMs);
  if (body.spellLang !== undefined) set('spell_lang', body.spellLang);
  if (sets.length === 0) return;

  const audienceBefore = deps.access.usersForProject(projectId);
  const moved = body.channelId !== undefined && body.channelId !== before.channel_id;
  const renamed = body.name !== undefined && body.name !== before.name;
  deps.db.tx(() => {
    deps.db.run(`UPDATE projects SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, ...vals, Date.now(), projectId);
    // The paper topic follows in the same transaction (WP2): a failure there undoes the change.
    if (moved) deps.channels.moveProjectTopic(projectId, body.channelId!, uid);
    if (renamed) deps.channels.renameProjectTopic(projectId, body.name!.slice(0, 120));
  });
  deps.access.invalidate({ projectId, ...(moved ? { channelId: before.channel_id } : {}) });
  if (moved) deps.access.invalidate({ channelId: body.channelId! });

  const after = loadProjectRow(deps.db, projectId)!;
  const archivedChanged = (before.archived_at === null) !== (after.archived_at === null);
  if (moved || body.channelRole !== undefined) {
    const now = new Set(deps.access.usersForProject(projectId));
    const lost = audienceBefore.filter(u => !now.has(u));
    publishRemoved(deps, projectId, lost, 'access_revoked');
    for (const u of lost) deps.collab.disconnectUser(projectId, u);
  }
  // Read-only follows the role and the archive flag: everyone reconnects and authenticates again.
  if (archivedChanged || (body.channelRole !== undefined && body.channelRole !== before.channel_role)) collab(deps).disconnectProject(projectId);

  if (renamed) postSystemLine(deps, projectId, { type: 'project_renamed', projectId, from: before.name, to: after.name, by: uid });
  if (archivedChanged) postSystemLine(deps, projectId, { type: 'project_archived', projectId, archived: after.archived_at !== null, by: uid });
  if (renamed || moved || archivedChanged) publishUpsert(deps, projectId);
  if (keys.some(k => !ADMIN_FIELDS.has(k) || k === 'channelRole')) publishSettings(deps, projectId, uid);
}
