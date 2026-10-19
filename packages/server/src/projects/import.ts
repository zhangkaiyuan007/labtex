// Zip import (#50, ARCH §11 WP3). The archive is checked in a worker thread (zip-format.ts: entry count,
// declared and real sizes, ratios, symlinks, nested bombs), entries are inflated one at a time and written
// straight into a hidden project, which is revealed only when everything is in — or deleted on any error.
//
// Names: backslashes become slashes (Windows tools), `__MACOSX/` and `.DS_Store` are skipped, so is a git
// repository (`.git/` or a submodule's `.git` file, any segment git keeps for itself: a zip of a working copy),
// and a single top-level folder that holds everything is stripped (an archive of a directory). Every path must
// pass the §3.4 rules (zip-slip: no `..`, no absolute paths) and no reserved name (`.labtex*`, `<mainDir>/output.*`).

import {
  basename, checkPath, classifyFile, dirname, extname, HttpError, isGitDirName, isReservedPath, mainDirOf,
} from '@labtex/shared';
import type { Deps, SessionInfo } from '../contracts.ts';
import { log } from '../log.ts';
import { assertCanCreate, compilerFor, FileInserter, insertProjectRow, revealProject } from './create.ts';
import { RATIO_MIN_BYTES, ZIP_MAX_RATIO, type ZipEntry, type ZipLimits } from './zip-format.ts';
import { openZip } from './zip.ts';

const MIB = 1024 * 1024;

export interface ImportPlan {
  /** Files to import: archive entry index → project path. */
  files: Array<{ index: number; path: string }>;
  /** Empty folders kept from the archive. */
  folders: string[];
}

function invalid(message: string, details: Record<string, unknown>): HttpError {
  return new HttpError('invalid', message, details);
}

/**
 * Turns archive entries into project paths (pure; see the header for the rules). `maxFolders` bounds the
 * folder rows the import creates — explicit directory entries and the parents implied by every path
 * together — so a few files ten levels deep cannot multiply into rows either.
 */
export function planImport(entries: readonly ZipEntry[], opts: { maxFolders?: number } = {}): ImportPlan {
  const items: Array<{ index: number; raw: string; isDir: boolean }> = [];
  for (const e of entries) {
    let raw = e.name.replace(/\\/g, '/');
    while (raw.startsWith('./')) raw = raw.slice(2);
    if (raw === '' || raw === '/') continue;
    if (raw.split('/')[0] === '__MACOSX' || basename(raw.replace(/\/$/, '')) === '.DS_Store') continue;
    // Not paper content, and git could not keep it in the history (shared/paths.ts 'git_dir').
    if (raw.split('/').some(isGitDirName)) continue;
    items.push({ index: e.index, raw: e.isDir ? raw.replace(/\/+$/, '') : raw, isDir: e.isDir });
  }
  // An archive of one directory: strip it when every entry lives below the same first segment.
  const files = items.filter(i => !i.isDir);
  const first = files[0]?.raw.split('/')[0];
  // (An empty first segment is an absolute path, refused below — not a folder to strip.)
  if (first !== undefined && first !== '' && files.every(i => i.raw.startsWith(`${first}/`)) && items.every(i => i.raw === first || i.raw.startsWith(`${first}/`))) {
    for (const i of items) i.raw = i.raw === first ? '' : i.raw.slice(first.length + 1);
  }

  const out: ImportPlan = { files: [], folders: [] };
  const seen = new Map<string, 'file' | 'folder'>();
  for (const i of items) {
    if (i.raw === '') continue;
    const checked = checkPath(i.raw);
    if (!checked.ok) throw invalid(`压缩包里的路径不合法：${i.raw}（${checked.message}）`, { path: i.raw, problem: checked.problem });
    if (checked.path.split('/').some(s => s.startsWith('.labtex'))) {
      throw invalid(`压缩包里有保留的名字：${checked.path}`, { path: checked.path, problem: 'reserved' });
    }
    const kind = i.isDir ? 'folder' : 'file';
    const prev = seen.get(checked.path);
    if (prev === 'file' || (prev === 'folder' && kind === 'file')) {
      throw invalid(`压缩包里有重复的路径：${checked.path}`, { path: checked.path });
    }
    seen.set(checked.path, kind);
    if (kind === 'file') out.files.push({ index: i.index, path: checked.path });
    else out.folders.push(checked.path);
  }
  // A file cannot also be a folder of another entry; and every folder the tree needs is one row.
  const folders = new Set(out.folders);
  for (const p of seen.keys()) {
    for (let d = dirname(p); d !== ''; d = dirname(d)) {
      if (seen.get(d) === 'file') throw invalid(`压缩包里 "${d}" 既是文件又是文件夹`, { path: d });
      folders.add(d);
    }
  }
  const maxFolders = opts.maxFolders ?? Number.POSITIVE_INFINITY;
  if (folders.size > maxFolders) {
    throw new HttpError('too_large', `压缩包里的文件夹超过 ${maxFolders} 个`, { folders: folders.size, maxFolders });
  }
  return out;
}

/**
 * The main file of an imported paper: `main.tex` at the top, else the shallowest `.tex` that contains
 * `\documentclass`, else the shallowest `.tex` at all.
 */
export function pickMainPath(texFiles: ReadonlyArray<{ path: string; hasDocumentclass: boolean }>): string | null {
  const byDepth = [...texFiles].sort((a, b) => a.path.split('/').length - b.path.split('/').length || (a.path < b.path ? -1 : 1));
  return texFiles.find(f => f.path === 'main.tex')?.path
    ?? byDepth.find(f => f.hasDocumentclass)?.path
    ?? byDepth[0]?.path
    ?? null;
}

/** POST /api/projects/import: form fields `file` (the zip), `name`, `channelId`. Returns the new project id. */
export async function importProject(deps: Deps, session: SessionInfo, form: FormData): Promise<number> {
  const file = form.get('file');
  if (!(file instanceof File)) throw invalid('缺少压缩包', { field: 'file' });
  const channelId = Number(form.get('channelId'));
  if (!Number.isSafeInteger(channelId) || channelId < 1) throw invalid('缺少所属频道', { field: 'channelId' });
  const rawName = form.get('name');
  const name = (typeof rawName === 'string' && rawName.trim() !== '' ? rawName : file.name.replace(/\.zip$/i, '')).trim().slice(0, 200);
  if (name === '') throw invalid('论文名称不能为空', { field: 'name' });
  assertCanCreate(deps, session, channelId);

  const limits = deps.settings.get().limits;
  if (file.size > limits.maxUploadMb * MIB) {
    throw new HttpError('too_large', `压缩包超过 ${limits.maxUploadMb} MB 的上限`, { maxBytes: limits.maxUploadMb * MIB });
  }
  const zipLimits: ZipLimits = {
    maxEntries: limits.maxImportFiles,
    maxEntryBytes: limits.maxUploadMb * MIB,
    maxTotalBytes: 10 * limits.maxUploadMb * MIB,
    maxRatio: ZIP_MAX_RATIO,
    ratioMinBytes: RATIO_MIN_BYTES,
  };
  const reader = await openZip(new Uint8Array(await file.arrayBuffer()), zipLimits);
  let projectId: number | null = null;
  try {
    const plan = planImport(reader.entries, { maxFolders: limits.maxImportFiles });
    if (plan.files.length === 0) throw invalid('压缩包里没有文件', {});
    if (limits.maxFilesPerProject > 0 && plan.files.length > limits.maxFilesPerProject) {
      throw new HttpError('limit_reached', `文件数超过管理员设定的上限（${limits.maxFilesPerProject} 个）`, { limit: limits.maxFilesPerProject });
    }
    const compiler = compilerFor(deps, 'default');
    projectId = insertProjectRow(deps, { name, channelId, ownerId: session.userId, compiler, hidden: true });
    const inserter = new FileInserter(deps, projectId, session.userId);
    // One transaction for all of them (bounded by maxFolders above), not one commit per row.
    deps.db.tx(() => {
      for (const folder of plan.folders) inserter.folder(folder);
    });

    const maxText = limits.maxTextFileMb * MIB;
    const maxProject = limits.maxProjectMb * MIB;
    let total = 0;
    const tex: Array<{ path: string; hasDocumentclass: boolean; id: number }> = [];
    for (const f of plan.files) {
      const bytes = await reader.read(f.index);
      total += bytes.length;
      if (maxProject > 0 && total > maxProject) {
        throw new HttpError('too_large', `论文总大小超过 ${limits.maxProjectMb} MB 的上限`, { maxBytes: maxProject });
      }
      if (classifyFile(f.path, bytes, maxText) === 'text') {
        const text = new TextDecoder('utf-8').decode(bytes);
        const id = inserter.text(f.path, text);
        if (extname(f.path) === 'tex') tex.push({ path: f.path, hasDocumentclass: /^[^%\n]*\\documentclass/m.test(text), id });
      } else {
        inserter.binary(f.path, await deps.blobs.put(bytes, { durable: true }));
      }
    }

    const mainPath = pickMainPath(tex);
    const mainDir = mainDirOf(mainPath);
    const allow = deps.settings.get().compile.allowProjectLatexmkrc;
    const reserved = [...plan.files.map(f => f.path), ...plan.folders]
      .filter(p => isReservedPath(p, mainDir, { allowProjectLatexmkrc: allow }));
    if (reserved.length > 0) {
      throw invalid(`压缩包里有保留的文件名（编译输出会覆盖它们）：${reserved.slice(0, 5).join('、')}`, { files: reserved, problem: 'reserved' });
    }
    revealProject(deps, { projectId, channelId, name, ownerId: session.userId, mainFileId: tex.find(t => t.path === mainPath)?.id ?? null });
    const id = projectId;
    projectId = null;   // revealed: no cleanup from here on
    return id;
  } finally {
    reader.close();
    if (projectId !== null) {
      try {
        deps.db.run(`DELETE FROM projects WHERE id = ?`, projectId);
      } catch (err) {
        log.error('removing a failed import failed', { err, projectId });
      }
    }
  }
}
