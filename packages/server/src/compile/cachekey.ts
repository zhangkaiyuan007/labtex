// The build cache key (ARCH §6.3): hash(all input files + engine + main file), plus everything else that
// changes the output — the latexmkrc, compiler, shell escape, \includeonly and memoize. The stage is
// deliberately not part of it (a full build satisfies a request for a preview of the same content).

import { createHash } from 'node:crypto';
import { isReservedPath, mainDirOf, type Compiler, type ShellEscape } from '@labtex/shared';
import type { ProjectSnapshot } from '../contracts.ts';

export interface CacheKeyParams {
  engineImpl: string;   // worker-reported: 'texlive-2026' | 'tectonic-0.17.0' | 'fake-1'
  rcHash: string;       // worker-reported: sha256 prefix of /etc/labtex/latexmkrc; '-' for tectonic and fake
  compiler: Compiler;
  mainPath: string;
  shellEscape: ShellEscape;
  includeOnly: string[] | null;
  memoize: boolean;     // project.memoize && settings.compile.memoize && engine is texlive (§6.8)
}

/**
 * Verbatim from §6.3; files are hashed in path order, so the key does not depend on snapshot order. The
 * version goes up when the worker changes what the same inputs compile to, so builds made before it stop
 * answering from the cache: v2 with the memoize fix of 2026-10-19 (contract-changes).
 */
export function cacheKey(s: ProjectSnapshot, p: CacheKeyParams): string {
  const h = createHash('sha256');
  h.update(`labtex-cache-v2\n${p.engineImpl}\n${p.rcHash}\n${p.compiler}\n${p.mainPath}\n${p.shellEscape}\n${p.memoize ? 'mmz' : '-'}\n`);
  h.update(p.includeOnly ? JSON.stringify([...p.includeOnly].sort()) + '\n' : '-\n');
  for (const f of [...s.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)))
    h.update(`${f.path}\0${f.hash}\n`);               // only text/binary, never folders
  return h.digest('hex');
}

/**
 * The snapshot as a build sees it: without the paths isReservedPath (§3.4) reserves under the current settings —
 * `<mainDir>/latexmkrc` once the admin has turned compile.allowProjectLatexmkrc off, `output.*` left next to a
 * main file that moved there, a `.labtex*` name. The worker refuses a manifest that holds any of them (bad_path),
 * and no build used them (latexmk never read a project latexmkrc with the switch off; output.* is what the build
 * writes), so the job manifest and the cache key both leave them out. The main file itself always stays: if it is
 * reserved, the worker's refusal is the honest answer.
 */
export function buildableSnapshot(s: ProjectSnapshot, allowProjectLatexmkrc: boolean): ProjectSnapshot {
  const mainDir = mainDirOf(s.mainPath);
  const files = s.files.filter(f => f.path === s.mainPath || !isReservedPath(f.path, mainDir, { allowProjectLatexmkrc }));
  return files.length === s.files.length ? s : { ...s, files };
}
