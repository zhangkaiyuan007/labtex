// Engine paths → project paths (ARCH §6.13, §6.14). The engine runs in the sandbox with cwd
// /work/<mainDir> (§6.8), so the paths it prints — the log's file stack and `file:line:` errors, SyncTeX's
// `Input:` lines — come in three shapes:
//   /work/chapters/intro.tex       absolute below the work root (SyncTeX, some engines' file stack)
//   ./chapters/intro.tex           relative to the main file's directory (TeX Live's file stack)
//   chapters/intro.tex, main.tex   the same without './' (tectonic)
// The derived main file `.labtex-main.tex` (§6.8, written next to the main file) maps back to the main
// file. Anything else absolute (/usr/local/texlive/…) is a distribution file, not a project file.

import { dirname, joinPath, mainDirOf } from '../paths.ts';

export const WORK_ROOT = '/work';
/** The derived main file the worker writes next to the main file (memoize injection, xelatex \endofdump). */
export const DERIVED_MAIN_FILE = '.labtex-main.tex';

/**
 * The project-relative path of a file the engine names, or null when it lies outside the project's work
 * directory (an absolute path elsewhere, or one that climbs above /work with '..').
 */
export function projectPathOf(enginePath: string, mainPath: string): string | null {
  const p = enginePath.trim();
  if (p === '') return null;
  let rel: string;
  if (p.startsWith('/')) {
    if (!p.startsWith(`${WORK_ROOT}/`)) return null;
    rel = p.slice(WORK_ROOT.length + 1);
  } else {
    rel = joinPath(mainDirOf(mainPath), p);
  }
  const out: string[] = [];
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  if (out.length === 0) return null;
  const path = out.join('/');
  if (out[out.length - 1] === DERIVED_MAIN_FILE && dirname(path) === mainDirOf(mainPath)) return mainPath;
  return path;
}

/**
 * Looks a project path up in the snapshot's path → fileId table. TeX also names `\input{chapters/intro}`
 * without its extension in the file stack (tectonic does), so `<path>.tex` is tried second.
 * Returns the matching path and id, or null when the file is not part of the project.
 */
export function resolveProjectFile(path: string, fileIds: Readonly<Record<string, number>>): { path: string; fileId: number } | null {
  const direct = fileIds[path];
  if (direct !== undefined && Object.hasOwn(fileIds, path)) return { path, fileId: direct };
  const withTex = `${path}.tex`;
  const tex = fileIds[withTex];
  if (tex !== undefined && Object.hasOwn(fileIds, withTex)) return { path: withTex, fileId: tex };
  return null;
}
