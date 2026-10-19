// Creating a paper (#49 templates, #50 zip import): who may, and the rows it consists of — the project, its
// owner, its paper topic (WP2's ensureProjectTopic, in the transaction that makes the project visible), its
// files with their doc_state, and the main file. Announced afterwards: `project.upsert`, the
// `project_created` card in the topic, and the first history snapshot (trigger 'import', ARCH §7.2).

import { canCreateProject, dirname, HttpError, type Compiler, type ProjectTemplate } from '@labtex/shared';
import type { Deps, SessionInfo } from '../contracts.ts';
import { initialYState } from '../collab/text.ts';
import { log } from '../log.ts';
import { sha256hex } from '../storage/blobs.ts';
import { postSystemLine, publishUpsert } from './events.ts';

/** Guests never create papers; members need to be able to post in the channel; the per-user quota (§4.3). */
export function assertCanCreate(deps: Deps, session: SessionInfo, channelId: number): void {
  if (!canCreateProject(session.user.siteRole)) throw new HttpError('forbidden', '访客不能新建论文');
  deps.access.requireChannel(session.userId, channelId, 'message.post');
  assertQuota(deps, session.userId, null);
}

/**
 * limits.maxProjectsPerUser: the live papers `userId` created, not counting `revealing` (the hidden one being
 * made visible). Checked up front, and again when a project is revealed: a zip import stays hidden while its
 * files go in, so several imports started together would all pass the first check.
 */
function assertQuota(deps: Deps, userId: number, revealing: number | null): void {
  const limit = deps.settings.get().limits.maxProjectsPerUser;
  if (limit <= 0) return;
  const n = deps.db.get<{ n: number }>(
    `SELECT count(*) AS n FROM projects WHERE created_by = ? AND deleted_at IS NULL AND id IS NOT ?`, userId, revealing)!.n;
  if (n >= limit) throw new HttpError('limit_reached', `已达管理员设定的上限（${limit} 个）`, { limit });
}

/** The compiler of a new paper: the template's own (article-zh: xelatex) if allowed, else the site default. */
export function compilerFor(deps: Deps, wanted: Compiler | 'default'): Compiler {
  const s = deps.settings.get().compile;
  if (wanted !== 'default' && s.allowedCompilers.includes(wanted)) return wanted;
  return s.allowedCompilers.includes(s.defaultCompiler) ? s.defaultCompiler : s.allowedCompilers[0] ?? 'pdflatex';
}

/**
 * Inserts the project row and its owner. `hidden` creates it soft-deleted: a zip import fills it file by file
 * and only reveals it (revealProject) once everything is in, so nobody sees a half-imported paper.
 */
export function insertProjectRow(deps: Deps, p: { name: string; channelId: number; ownerId: number; compiler: Compiler; hidden?: boolean }): number {
  const now = Date.now();
  return deps.db.tx(() => {
    const id = deps.db.run(
      `INSERT INTO projects(name, channel_id, compiler, created_by, created_at, updated_at, last_activity_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, p.name, p.channelId, p.compiler, p.ownerId, now, now, now, p.hidden ? now : null).lastInsertRowid;
    deps.db.run(`INSERT INTO project_members(project_id, user_id, role, added_by, added_at) VALUES (?, ?, 'owner', ?, ?)`,
      id, p.ownerId, p.ownerId, now);
    return id;
  });
}

/** Writes file rows of a project being created (folders for parent directories included). */
export class FileInserter {
  readonly #deps: Deps;
  readonly #projectId: number;
  readonly #userId: number;
  readonly #now = Date.now();
  readonly #folders = new Set<string>();

  constructor(deps: Deps, projectId: number, userId: number) {
    this.#deps = deps;
    this.#projectId = projectId;
    this.#userId = userId;
  }

  folder(path: string): void {
    if (path === '' || this.#folders.has(path)) return;
    this.folder(dirname(path));
    this.#folders.add(path);
    this.#deps.db.run(
      `INSERT INTO files(project_id, path, kind, size, created_by, created_at, updated_at) VALUES (?, ?, 'folder', 0, ?, ?, ?)`,
      this.#projectId, path, this.#userId, this.#now, this.#now);
  }

  /** A text file with its doc_state (§5.4.1). Returns the file id. */
  text(path: string, text: string): number {
    this.folder(dirname(path));
    const bytes = Buffer.from(text, 'utf8');
    const hash = sha256hex(bytes);
    const db = this.#deps.db;
    return db.tx(() => {
      const id = db.run(
        `INSERT INTO files(project_id, path, kind, content_hash, size, created_by, created_at, updated_at) VALUES (?, ?, 'text', ?, ?, ?, ?, ?)`,
        this.#projectId, path, hash, bytes.length, this.#userId, this.#now, this.#now).lastInsertRowid;
      db.run(`INSERT INTO doc_state(file_id, ystate, text, text_hash, last_seq, updated_at) VALUES (?, ?, ?, ?, 0, ?)`,
        id, initialYState(text), text, hash, this.#now);
      return id;
    });
  }

  /** A binary file whose blob is already stored (durable). */
  binary(path: string, blob: { hash: string; size: number }): number {
    this.folder(dirname(path));
    return this.#deps.db.run(
      `INSERT INTO files(project_id, path, kind, blob_hash, content_hash, size, created_by, created_at, updated_at)
       VALUES (?, ?, 'binary', ?, ?, ?, ?, ?, ?)`, this.#projectId, path, blob.hash, blob.hash, blob.size, this.#userId, this.#now, this.#now).lastInsertRowid;
  }
}

/**
 * Makes a project visible: main file, deleted_at cleared (imports), and the paper topic (WP2), in one
 * transaction — which re-checks the owner's project quota first (limit_reached); then the access caches are
 * dropped.
 */
export function revealProject(deps: Deps, p: { projectId: number; channelId: number; name: string; ownerId: number; mainFileId: number | null }): void {
  deps.db.tx(() => {
    assertQuota(deps, p.ownerId, p.projectId);
    deps.db.run(`UPDATE projects SET main_file_id = ?, deleted_at = NULL WHERE id = ?`, p.mainFileId, p.projectId);
    deps.channels.ensureProjectTopic(p.projectId, p.channelId, p.name.slice(0, 120), p.ownerId);
  });
  deps.access.invalidate({ projectId: p.projectId, channelId: p.channelId });
}

/**
 * After the commit: tell the audience, leave the creation card in the paper topic, and take the first
 * history snapshot — ARCH §7.2 'import' covers zip imports and new papers alike. The snapshot is best
 * effort and not awaited: the paper exists either way, and the next idle snapshot catches up.
 */
export function announceProject(deps: Deps, projectId: number, by: number, template: ProjectTemplate | 'import'): void {
  publishUpsert(deps, projectId);
  postSystemLine(deps, projectId, { type: 'project_created', projectId, by, template });
  deps.history.snapshot(projectId, 'import', { by }).catch(err => {
    log.warn('first snapshot of a new paper failed', { err, projectId });
  });
}
