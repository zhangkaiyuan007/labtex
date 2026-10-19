// What a restore (ARCH §7.5) will do, worked out before it touches anything: which current files go,
// which folders stand where the version has a file, which version entries are written — or why the
// restore cannot be done as asked (409). Restores used to fail halfway (a folder row in the way of a
// file, a file in the way of a folder) and leave the paper half-restored; the checks here make every
// DocService call that follows one that WP3's DocService accepts.
//
// Pure functions over plain data, so the rules are unit-tested without a server.

import { checkPath, classifyFile, dirname, HttpError, isWithin } from '@labtex/shared';
import type { SnapshotFile } from '../contracts.ts';
import { gitRefusesPath } from './fastimport.ts';
import type { LsTreeEntry } from './parse.ts';

export interface RestoreInput {
  /** The version's files (ls-tree). */
  target: readonly LsTreeEntry[];
  /** The project's files now (ProjectSnapshot.files: no folders). */
  files: readonly SnapshotFile[];
  /** The project's folder rows now: path → file id. */
  folders: ReadonlyMap<string, number>;
  mainPath: string | null;
  /** Restrict the restore to these paths; null restores the whole project. */
  paths: readonly string[] | null;
  /** Paths the project refuses to create now (§3.4 reserved names around the current main file). */
  refused: (path: string) => boolean;
}

export interface RestorePlan {
  /** Current files absent from the version (in scope, never the main file), deleted first. */
  deleteFiles: SnapshotFile[];
  /** Folders standing where the version has a file; empty once deleteFiles is done. */
  deleteFolders: Array<{ id: number; path: string }>;
  /** Version entries to write (the caller skips the ones whose content is already current). */
  write: LsTreeEntry[];
  /** Whole-project restore only: version entries the project can no longer hold (reserved names). */
  skipped: string[];
}

interface Conflict { path: string; blocking: string[] }

export function planRestore(i: RestoreInput): RestorePlan {
  const wanted = i.paths === null ? null : new Set(i.paths);
  const inScope = (p: string) => wanted === null || wanted.has(p);
  const targetPaths = new Set(i.target.map(e => e.path));

  // A file git cannot store is in no version, so a restore says nothing about it and keeps it.
  const deleteFiles = i.files.filter(f =>
    !targetPaths.has(f.path) && inScope(f.path) && f.path !== i.mainPath && !gitRefusesPath(f.path));
  const deleted = new Set(deleteFiles.map(f => f.path));
  const remaining = i.files.filter(f => !deleted.has(f.path));
  const fileAt = new Set(remaining.map(f => f.path));
  // Folders the remaining files keep alive (folder rows or not), so only real conflicts scan `remaining`.
  const occupied = new Set<string>();
  for (const f of remaining) {
    for (let dir = dirname(f.path); dir !== '' && !occupied.has(dir); dir = dirname(dir)) occupied.add(dir);
  }

  const write: LsTreeEntry[] = [];
  const deleteFolders: Array<{ id: number; path: string }> = [];
  const skipped: string[] = [];
  const blocked: Conflict[] = [];
  const refused: string[] = [];

  for (const e of i.target) {
    if (!inScope(e.path)) continue;
    const valid = checkPath(e.path);
    if (!valid.ok || valid.path !== e.path || i.refused(e.path)) {
      // A whole restore leaves these out (compile output names, a main file that moved); asking for one is an error.
      if (wanted === null) skipped.push(e.path);
      else refused.push(e.path);
      continue;
    }
    // A file the version needs as a folder (`notes` now, `notes/a.tex` then) must be going away.
    const blockers: string[] = [];
    for (let dir = dirname(e.path); dir !== ''; dir = dirname(dir)) {
      if (fileAt.has(dir)) blockers.push(dir);
    }
    // A folder where the version has a file (`notes/` now, `notes` then) must be left empty. Files below
    // the path make it a folder even where no folder row is known.
    const folderId = i.folders.get(e.path);
    if (occupied.has(e.path)) blockers.push(...remaining.filter(f => f.path !== e.path && isWithin(f.path, e.path)).map(f => f.path));
    if (blockers.length > 0) {
      blocked.push({ path: e.path, blocking: blockers });
      continue;
    }
    if (folderId !== undefined) deleteFolders.push({ id: folderId, path: e.path });
    write.push(e);
  }

  if (refused.length > 0) {
    throw new HttpError('conflict', `${refused.join('、')} 现在是保留的名字（编译输出或系统文件），不能恢复`, { refused });
  }
  if (blocked.length > 0) {
    const first = blocked[0]!;
    const kept = first.blocking.filter(gitRefusesPath);
    const message = first.blocking.includes(i.mainPath ?? '')
      ? `恢复 ${first.path} 要先删掉主文件 ${i.mainPath}，请先换一个主文件`
      : kept.length > 0
        ? `恢复 ${first.path} 要先删掉 ${kept.join('、')}（历史里存不了它，恢复不会删），请先手动删掉或改名`
        : `恢复 ${first.path} 要先删掉 ${first.blocking.join('、')}，请把它们也选上`;
    throw new HttpError('conflict', message, { blocked });
  }
  return { deleteFiles, deleteFolders, write, skipped };
}

/**
 * The kind a restored file gets. A file that is text now stays text whenever the version's bytes can be
 * text at all (UTF-8, no NUL): its kind was settled when it was created — POST /files makes a text
 * `README` or `Makefile`, and editing can take a file past maxTextFileMb — so the extension whitelist
 * and the size limit, which decide for new files, must not turn it into a binary on restore. Paths that
 * do not exist now are classified like an upload of the same bytes (§3.4).
 */
export function restoredKind(path: string, bytes: Uint8Array, currentKind: 'text' | 'binary' | undefined,
                             maxTextBytes: number): 'text' | 'binary' {
  if (currentKind === 'text' && isUtf8WithoutNul(bytes)) return 'text';
  return classifyFile(path, bytes, maxTextBytes);
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

function isUtf8WithoutNul(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    strictUtf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}
