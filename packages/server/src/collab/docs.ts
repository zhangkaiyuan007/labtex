// DocService (ARCH §2.3, §3.4, §5.4.1): the one way into project content for every other module.
//
// - Text files: the live content is the Hocuspocus Y.Doc while one is loaded; otherwise doc_state.text,
//   replayed forward through doc_updates rows that were never merged (a crash before the debounced store).
// - Server-side writes go through a Hocuspocus DirectConnection, so they reach every open editor and the
//   append-only log like a keystroke does; replaceText() changes only the lines that differ, one
//   delete + insert per changed run (collab/text.ts replaceRange), so unchanged lines keep their items.
// - Binary files live in the BlobStore (durable), the `files` row points at the blob.
// - Tree changes (create, overwrite of a binary, delete, move) are published as `filetree.changed`, and
//   every change is reported to onProjectChanged subscribers (history, compile auto-trigger).

import {
  checkPath, dirname, fileDoc, HttpError, isReservedPath, isWithin, mainDirOf, YDOC_TEXT,
  type FileEntry, type FileKind, type FileTreeChange,
} from '@labtex/shared';
import * as Y from 'yjs';
import type { Hocuspocus } from '@hocuspocus/server';
import type { ChangeOrigin, Deps, DocService, ProjectSnapshot, SnapshotFile } from '../contracts.ts';
import { isUniqueViolation } from '../db/db.ts';
import { log } from '../log.ts';
import { sha256hex } from '../storage/blobs.ts';
import { initialYState, replaceRange } from './text.ts';

export type ProjectChangedEvent = Parameters<Parameters<DocService['onProjectChanged']>[0]>[0];
export type DocStoredEvent = Parameters<Parameters<DocService['onDocStored']>[0]>[0];

/** A `files` row as the collaboration layer reads it. */
export interface FileRow {
  id: number;
  project_id: number;
  path: string;
  kind: FileKind;
  blob_hash: string | null;
  content_hash: string | null;
  size: number;
  updated_at: number;
}

const FILE_COLUMNS = 'id, project_id, path, kind, blob_hash, content_hash, size, updated_at';

export function fileEntry(r: FileRow): FileEntry {
  return { id: r.id, path: r.path, kind: r.kind, size: r.size, contentHash: r.content_hash, updatedAt: r.updated_at };
}

/** How often (at most) an edit moves projects.last_activity_at forward; the project list sorts by it. */
const ACTIVITY_WRITE_INTERVAL_MS = 10_000;

/** What a write has to know about the main file to check reserved names (§3.4). */
interface MainInfo { mainPath: string | null }

export class LabtexDocService implements DocService {
  readonly #deps: Deps;
  readonly #hp: () => Hocuspocus;
  readonly #changed = new Set<(ev: ProjectChangedEvent) => void>();
  readonly #stored = new Set<(ev: DocStoredEvent) => void>();
  /** fileId → projectId (a file never changes project); null = no such file. Dropped on delete. */
  readonly #projectOf = new Map<number, number | null>();
  readonly #activityWrittenAt = new Map<number, number>();
  /** Files being deleted: their late debounced stores are skipped. */
  readonly #deleting = new Set<number>();
  /** Set by the collab layer: closes a file's connections and unloads its document. */
  closeFile: (fileId: number) => void = () => {};

  constructor(deps: Deps, hocuspocus: () => Hocuspocus) {
    this.#deps = deps;
    this.#hp = hocuspocus;
  }

  // ------------------------------------------------------------------------------------------- reads

  getText(fileId: number): string {
    const live = this.#hp().documents.get(fileDoc(fileId));
    if (live && !live.isLoading && !live.isDestroyed) return live.getText(YDOC_TEXT).toString();
    const st = this.#deps.db.get<{ ystate: Uint8Array; text: string; last_seq: number }>(
      `SELECT ystate, text, last_seq FROM doc_state WHERE file_id = ?`, fileId);
    if (!st) throw new HttpError('not_found', '文件不存在或不是文本文件');
    const pending = this.#deps.db.all<{ payload: Uint8Array }>(
      `SELECT payload FROM doc_updates WHERE file_id = ? AND seq > ? ORDER BY seq`, fileId, st.last_seq);
    if (pending.length === 0) return st.text;
    // Edits acknowledged before a crash and never merged: replay them on a scratch document.
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, st.ystate);
      for (const u of pending) Y.applyUpdate(doc, u.payload);
      return doc.getText(YDOC_TEXT).toString();
    } finally {
      doc.destroy();
    }
  }

  getProjectSnapshot(projectId: number): ProjectSnapshot {
    const takenAt = Date.now();
    const main = this.#deps.db.get<{ path: string }>(
      `SELECT f.path FROM projects p JOIN files f ON f.id = p.main_file_id WHERE p.id = ?`, projectId);
    const rows = this.#deps.db.all<FileRow>(
      `SELECT ${FILE_COLUMNS} FROM files WHERE project_id = ? AND kind <> 'folder' ORDER BY path`, projectId);
    // Everything below is synchronous: the snapshot sees one consistent state of every file (§2.3).
    const files: SnapshotFile[] = rows.map(r => {
      if (r.kind === 'binary') return { fileId: r.id, path: r.path, kind: 'binary', hash: r.blob_hash!, size: r.size };
      const text = this.getText(r.id);
      const bytes = Buffer.from(text, 'utf8');
      return { fileId: r.id, path: r.path, kind: 'text', hash: sha256hex(bytes), size: bytes.length, text };
    });
    return { projectId, takenAt, mainPath: main?.path ?? null, files };
  }

  async ensureBlobs(s: ProjectSnapshot): Promise<void> {
    for (const f of s.files) {
      if (f.kind === 'text') await this.#deps.blobs.put(Buffer.from(f.text ?? '', 'utf8'), { durable: false });
      else if (!this.#deps.blobs.has(f.hash)) throw new Error(`blob ${f.hash} of ${f.path} is missing`);
    }
  }

  async readBytes(f: SnapshotFile): Promise<Buffer> {
    if (f.kind === 'text') return Buffer.from(f.text ?? this.getText(f.fileId), 'utf8');
    return this.#deps.blobs.read(f.hash);
  }

  /** The project a file belongs to (cached); null for an unknown id. */
  projectOfFile(fileId: number): number | null {
    let p = this.#projectOf.get(fileId);
    if (p === undefined) {
      p = this.#deps.db.get<{ project_id: number }>(`SELECT project_id FROM files WHERE id = ?`, fileId)?.project_id ?? null;
      if (p !== null) this.#projectOf.set(fileId, p);
    }
    return p;
  }

  file(fileId: number): FileRow | null {
    return this.#deps.db.get<FileRow>(`SELECT ${FILE_COLUMNS} FROM files WHERE id = ?`, fileId) ?? null;
  }

  fileByPath(projectId: number, path: string): FileRow | null {
    return this.#deps.db.get<FileRow>(`SELECT ${FILE_COLUMNS} FROM files WHERE project_id = ? AND path = ?`, projectId, path) ?? null;
  }

  /** Whether a debounced store for this file should be dropped (the file is being deleted). */
  isDeleting(fileId: number): boolean {
    return this.#deleting.has(fileId);
  }

  // ------------------------------------------------------------------------------------------ writes

  async replaceText(fileId: number, text: string, origin: ChangeOrigin): Promise<{ changed: boolean }> {
    const { changed } = await this.#replace(fileId, null, text, origin);
    return { changed };
  }

  replaceTextIf(fileId: number, expected: string, text: string, origin: ChangeOrigin): Promise<{ changed: boolean; stale: boolean }> {
    return this.#replace(fileId, expected, text, origin);
  }

  /** The comparison and the write share one Yjs transaction: no keystroke can land between them. */
  async #replace(fileId: number, expected: string | null, text: string, origin: ChangeOrigin): Promise<{ changed: boolean; stale: boolean }> {
    const row = this.file(fileId);
    if (!row || row.kind !== 'text') throw new HttpError('not_found', '文件不存在或不是文本文件');
    const conn = await this.#hp().openDirectConnection(fileDoc(fileId), { userId: origin.userId, reason: origin.reason });
    let changed = false;
    let stale = false;
    try {
      await conn.transact(doc => {
        const ytext = doc.getText(YDOC_TEXT);
        if (expected !== null && ytext.toString() !== expected) {
          stale = true;
          return;
        }
        changed = replaceRange(ytext, text);
      });
    } finally {
      // Stores at once (unloadImmediately), so doc_state and files.content_hash are current afterwards.
      await conn.disconnect();
    }
    return { changed, stale };
  }

  async writeFile(
    projectId: number,
    path: string,
    content: { kind: 'text'; text: string } | { kind: 'binary'; bytes: Uint8Array; mime: string | null },
    origin: ChangeOrigin,
  ): Promise<FileEntry> {
    const clean = this.checkWritablePath(projectId, path);
    const existing = this.fileByPath(projectId, clean);
    if (existing?.kind === 'folder') throw new HttpError('conflict', `已有同名文件夹：${clean}`, { path: clean });

    if (existing && existing.kind === content.kind) {
      if (content.kind === 'text') {
        await this.replaceText(existing.id, content.text, origin);
        return fileEntry(this.file(existing.id)!);
      }
      const blob = await this.#deps.blobs.put(content.bytes, { durable: true, mime: content.mime ?? undefined });
      const now = Date.now();
      this.#deps.db.run(`UPDATE files SET blob_hash = ?, content_hash = ?, size = ?, updated_at = ? WHERE id = ?`,
        blob.hash, blob.hash, blob.size, now, existing.id);
      const entry = fileEntry(this.file(existing.id)!);
      this.publishTree(projectId, [{ op: 'update', file: entry }], origin.userId);
      this.emitChanged({ projectId, fileId: existing.id, userId: origin.userId, kind: 'tree', chars: 0, reason: origin.reason });
      return entry;
    }

    // A different kind (text ↔ binary) replaces the file under a new id (ids are never reused, migration
    // 0300), so editors and local copies of the old document cannot merge into the new one. The main file
    // must stay text: replacing it would leave the paper without one (ON DELETE SET NULL).
    if (existing) {
      if (existing.id === this.#mainFileId(projectId)) {
        throw new HttpError('conflict', '主文件只能是文本文件：新内容不是 UTF-8 文本（或超过了文本文件的大小上限），不能替换主文件', {
          path: clean, problem: 'main_file',
        });
      }
      await this.deleteFile(existing.id, origin);
    }

    const blob = content.kind === 'binary'
      ? await this.#deps.blobs.put(content.bytes, { durable: true, mime: content.mime ?? undefined })
      : null;
    const now = Date.now();
    const added = this.#deps.db.tx(() => {
      const folders = this.#ensureFolders(projectId, dirname(clean), origin.userId, now);
      let id: number;
      try {
        if (content.kind === 'text') {
          const bytes = Buffer.from(content.text, 'utf8');
          const hash = sha256hex(bytes);
          id = this.#deps.db.run(
            `INSERT INTO files(project_id, path, kind, content_hash, size, created_by, created_at, updated_at)
             VALUES (?, ?, 'text', ?, ?, ?, ?, ?)`, projectId, clean, hash, bytes.length, origin.userId, now, now).lastInsertRowid;
          this.#deps.db.run(`INSERT INTO doc_state(file_id, ystate, text, text_hash, last_seq, updated_at) VALUES (?, ?, ?, ?, 0, ?)`,
            id, initialYState(content.text), content.text, hash, now);
        } else {
          id = this.#deps.db.run(
            `INSERT INTO files(project_id, path, kind, blob_hash, content_hash, size, created_by, created_at, updated_at)
             VALUES (?, ?, 'binary', ?, ?, ?, ?, ?, ?)`,
            projectId, clean, blob!.hash, blob!.hash, blob!.size, origin.userId, now, now).lastInsertRowid;
        }
      } catch (err) {
        if (isUniqueViolation(err)) throw new HttpError('conflict', `已有同名文件：${clean}`, { path: clean });
        throw err;
      }
      return [...folders, this.file(id)!];
    });
    this.#projectOf.set(added.at(-1)!.id, projectId);
    this.publishTree(projectId, added.map(f => ({ op: 'add', file: fileEntry(f) })), origin.userId);
    this.emitChanged({
      projectId, fileId: added.at(-1)!.id, userId: origin.userId, kind: 'tree',
      chars: content.kind === 'text' ? content.text.length : 0, reason: origin.reason,
    });
    return fileEntry(added.at(-1)!);
  }

  /**
   * Creates a folder (and its missing parents). An existing folder at the path is returned as is; a file
   * there is a conflict. WP3-internal (POST /api/projects/:id/files with kind 'folder').
   */
  createFolder(projectId: number, path: string, origin: ChangeOrigin): FileEntry {
    const clean = this.checkWritablePath(projectId, path);
    const now = Date.now();
    const added = this.#deps.db.tx(() => this.#ensureFolders(projectId, clean, origin.userId, now));
    if (added.length > 0) {
      this.publishTree(projectId, added.map(f => ({ op: 'add', file: fileEntry(f) })), origin.userId);
      this.emitChanged({ projectId, fileId: null, userId: origin.userId, kind: 'tree', chars: 0, reason: origin.reason });
    }
    return fileEntry(this.fileByPath(projectId, clean)!);
  }

  async deleteFile(fileId: number, origin: ChangeOrigin): Promise<number[]> {
    const row = this.file(fileId);
    if (!row) throw new HttpError('not_found', '文件不存在');
    const victims = row.kind === 'folder'
      ? this.#deps.db.all<{ id: number; kind: FileKind }>(
        `SELECT id, kind FROM files WHERE project_id = ? AND (id = ? OR substr(path, 1, ?) = ?)`,
        row.project_id, fileId, row.path.length + 1, `${row.path}/`)
      : [{ id: row.id, kind: row.kind }];
    const ids = victims.map(v => v.id);
    // Close the documents first (§5.4.1): their last debounced store would otherwise write a deleted file.
    for (const v of victims) {
      if (v.kind !== 'text') continue;
      this.#deleting.add(v.id);
      this.closeFile(v.id);
    }
    try {
      this.#deps.db.tx(() => {
        for (const id of ids) this.#deps.db.run(`DELETE FROM files WHERE id = ?`, id);
      });
    } finally {
      // Late stores of these ids find no rows; keep the guard a little longer for the in-flight ones.
      setTimeout(() => {
        for (const id of ids) this.#deleting.delete(id);
      }, 30_000).unref();
    }
    for (const id of ids) this.#projectOf.delete(id);
    this.publishTree(row.project_id, ids.map(id => ({ op: 'remove', fileId: id })), origin.userId);
    this.emitChanged({ projectId: row.project_id, fileId: null, userId: origin.userId, kind: 'tree', chars: 0, reason: origin.reason });
    return ids;
  }

  /**
   * Renames or moves a file or folder (with everything below it) to `newPath` (PATCH /api/files/:fileId;
   * phase two: also DocService.moveFile for git push and MCP). Returns every entry whose path changed.
   * Document names are ids, so open editors keep their documents.
   */
  moveFile(fileId: number, newPath: string, origin: ChangeOrigin): FileEntry[] {
    const row = this.file(fileId);
    if (!row) throw new HttpError('not_found', '文件不存在');
    const target = this.checkWritablePath(row.project_id, newPath, { moving: row });
    if (target === row.path) return [];
    if (row.kind === 'folder' && target.startsWith(`${row.path}/`)) {
      throw new HttpError('invalid', '不能把文件夹移动到它自己里面', { path: target });
    }
    const now = Date.now();
    // Read before the UPDATE below: main_file_id follows the file, so afterwards this is already the new path.
    const mainPath = this.#mainInfo(row.project_id).mainPath;
    const changed = this.#deps.db.tx(() => {
      if (this.fileByPath(row.project_id, target)) throw new HttpError('conflict', `已有同名文件：${target}`, { path: target });
      const added = this.#ensureFolders(row.project_id, dirname(target), origin.userId, now);
      const moved = row.kind === 'folder'
        ? this.#deps.db.all<FileRow>(
          `SELECT ${FILE_COLUMNS} FROM files WHERE project_id = ? AND substr(path, 1, ?) = ? ORDER BY length(path)`,
          row.project_id, row.path.length + 1, `${row.path}/`)
        : [];
      try {
        this.#deps.db.run(`UPDATE files SET path = ?, updated_at = ? WHERE id = ?`, target, now, row.id);
        for (const m of moved) {
          this.#deps.db.run(`UPDATE files SET path = ?, updated_at = ? WHERE id = ?`, target + m.path.slice(row.path.length), now, m.id);
        }
      } catch (err) {
        if (isUniqueViolation(err)) throw new HttpError('conflict', `已有同名文件：${target}`, { path: target });
        throw err;
      }
      // Moving the main file (or a folder holding it) moves the reserved area: nothing there may clash (§3.4).
      if (mainPath !== null && isWithin(mainPath, row.path)) {
        const newMainDir = dirname(target + mainPath.slice(row.path.length));
        const clashes = this.reservedConflicts(row.project_id, newMainDir);
        if (clashes.length > 0) {
          throw new HttpError('conflict', '主文件的新目录里有保留的文件名（编译输出会覆盖它们）', { files: clashes });
        }
      }
      const updated = [row.id, ...moved.map(m => m.id)].map(id => this.file(id)!);
      return { added, updated };
    });
    const entries = changed.updated.map(fileEntry);
    this.publishTree(row.project_id, [
      ...changed.added.map(f => ({ op: 'add' as const, file: fileEntry(f) })),
      ...entries.map(file => ({ op: 'update' as const, file })),
    ], origin.userId);
    this.emitChanged({ projectId: row.project_id, fileId: row.kind === 'folder' ? null : row.id, userId: origin.userId, kind: 'tree', chars: 0, reason: origin.reason });
    return [...changed.added.map(fileEntry), ...entries];
  }

  /**
   * Normalises and validates a path for writing into `projectId`: §3.4 path rules, reserved names relative
   * to the main file's directory (422), and no file in the way of a parent folder (409). Returns the
   * normalised path.
   */
  checkWritablePath(projectId: number, raw: string, opts: { moving?: FileRow } = {}): string {
    const checked = checkPath(raw);
    if (!checked.ok) throw new HttpError('invalid', checked.message, { path: raw, problem: checked.problem });
    const path = checked.path;
    const { mainPath } = this.#mainInfo(projectId);
    // Moving the main file itself moves the reserved area with it; its own new name is never reserved.
    const mainDir = opts.moving && mainPath !== null && opts.moving.path === mainPath ? dirname(path) : mainDirOf(mainPath);
    const allow = this.#deps.settings.get().compile.allowProjectLatexmkrc;
    const reserved = (p: string) => isReservedPath(p, mainDir, { allowProjectLatexmkrc: allow });
    if (reserved(path) || (opts.moving?.kind === 'folder' && this.#subtreeHasReserved(opts.moving, path, reserved))) {
      throw new HttpError('invalid', `"${path}" 是保留的名字（编译输出或系统文件），换一个名字`, { path, problem: 'reserved' });
    }
    // Every ancestor must be a folder (or not exist yet).
    let dir = dirname(path);
    while (dir !== '') {
      const r = this.fileByPath(projectId, dir);
      if (r && r.kind !== 'folder') throw new HttpError('conflict', `"${dir}" 是文件，不能当文件夹用`, { path: dir });
      dir = dirname(dir);
    }
    return path;
  }

  /**
   * Existing paths that would be reserved with the main file in `mainDir` (§3.4): `<mainDir>/output.*` and,
   * unless the admin allows it, `<mainDir>/latexmkrc`. Used when the main file changes or moves (409).
   */
  reservedConflicts(projectId: number, mainDir: string): string[] {
    const allow = this.#deps.settings.get().compile.allowProjectLatexmkrc;
    return this.#deps.db.all<{ path: string }>(`SELECT path FROM files WHERE project_id = ? ORDER BY path`, projectId)
      .map(r => r.path)
      .filter(p => isReservedPath(p, mainDir, { allowProjectLatexmkrc: allow }));
  }

  #subtreeHasReserved(folder: FileRow, target: string, reserved: (p: string) => boolean): boolean {
    const rows = this.#deps.db.all<{ path: string }>(
      `SELECT path FROM files WHERE project_id = ? AND substr(path, 1, ?) = ?`, folder.project_id, folder.path.length + 1, `${folder.path}/`);
    return rows.some(r => reserved(target + r.path.slice(folder.path.length)));
  }

  #mainFileId(projectId: number): number | null {
    return this.#deps.db.get<{ id: number | null }>(`SELECT main_file_id AS id FROM projects WHERE id = ?`, projectId)?.id ?? null;
  }

  #mainInfo(projectId: number): MainInfo {
    const r = this.#deps.db.get<{ path: string | null }>(
      `SELECT f.path FROM projects p LEFT JOIN files f ON f.id = p.main_file_id WHERE p.id = ?`, projectId);
    if (!r) throw new HttpError('not_found', '论文不存在');
    return { mainPath: r.path };
  }

  /** Inserts folder rows for `dir` and its missing ancestors (inside the caller's transaction). */
  #ensureFolders(projectId: number, dir: string, userId: number | null, now: number): FileRow[] {
    if (dir === '') return [];
    const existing = this.fileByPath(projectId, dir);
    if (existing) {
      if (existing.kind !== 'folder') throw new HttpError('conflict', `"${dir}" 是文件，不能当文件夹用`, { path: dir });
      return [];
    }
    const above = this.#ensureFolders(projectId, dirname(dir), userId, now);
    const id = this.#deps.db.run(
      `INSERT INTO files(project_id, path, kind, size, created_by, created_at, updated_at) VALUES (?, ?, 'folder', 0, ?, ?, ?)`,
      projectId, dir, userId, now, now).lastInsertRowid;
    this.#projectOf.set(id, projectId);
    return [...above, this.file(id)!];
  }

  // ------------------------------------------------------------------------------------------ events

  onProjectChanged(cb: (ev: ProjectChangedEvent) => void): () => void {
    this.#changed.add(cb);
    return () => this.#changed.delete(cb);
  }

  onDocStored(cb: (ev: DocStoredEvent) => void): () => void {
    this.#stored.add(cb);
    return () => this.#stored.delete(cb);
  }

  /** Reports a change to every subscriber (a failing subscriber is logged, the others still run). */
  emitChanged(ev: ProjectChangedEvent): void {
    this.#touchActivity(ev.projectId);
    for (const cb of [...this.#changed]) {
      try {
        cb(ev);
      } catch (err) {
        log.error('onProjectChanged subscriber failed', { err, projectId: ev.projectId });
      }
    }
  }

  emitStored(ev: DocStoredEvent): void {
    for (const cb of [...this.#stored]) {
      try {
        cb(ev);
      } catch (err) {
        log.error('onDocStored subscriber failed', { err, fileId: ev.fileId });
      }
    }
  }

  /** `filetree.changed` to the project's audience. */
  publishTree(projectId: number, changes: FileTreeChange[], by: number | null): void {
    if (changes.length === 0) return;
    this.#deps.events.publish({ type: 'filetree.changed', projectId, changes, by }, { kind: 'project', projectId });
  }

  /** projects.last_activity_at follows the edits, written at most every ACTIVITY_WRITE_INTERVAL_MS. */
  #touchActivity(projectId: number): void {
    const now = Date.now();
    const last = this.#activityWrittenAt.get(projectId) ?? 0;
    if (now - last < ACTIVITY_WRITE_INTERVAL_MS) return;
    this.#activityWrittenAt.set(projectId, now);
    try {
      this.#deps.db.run(`UPDATE projects SET last_activity_at = max(last_activity_at, ?) WHERE id = ?`, now, projectId);
    } catch (err) {
      log.warn('last_activity_at update failed', { err, projectId });
    }
  }
}
