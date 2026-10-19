// Reading repository files from web tests. The web project deliberately has no Node types (browser code
// must not see Node globals), and Vite's ?raw returns '' for CSS under vitest, so tests load node:fs
// dynamically through this tiny typed facade. Paths are plain strings: under happy-dom the global URL
// class is happy-dom's, which Node's fs does not accept. Test-only: never import it from application code.

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
  readdirSync(path: string, options: { recursive: true; withFileTypes: false }): string[];
  existsSync(path: string): boolean;
}

const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as NodeFs;

/**
 * The repository root, with a trailing slash. Derived from this module's own path (it lives in
 * packages/web/src/app/testing/) by string slicing: Vite rewrites the `new URL('…', import.meta.url)`
 * form at transform time.
 */
const SELF_DIR = '/packages/web/src/app/testing/';
const selfPath = decodeURIComponent(new URL(import.meta.url).pathname);
export const repoRoot = selfPath.slice(0, selfPath.lastIndexOf(SELF_DIR) + 1);

export function repoPath(path: string): string {
  return repoRoot + path.replace(/^\/+/, '');
}

export function readRepoFile(path: string): string {
  return fs.readFileSync(repoPath(path), 'utf8');
}

export function repoFileExists(path: string): boolean {
  return fs.existsSync(repoPath(path));
}

/** Paths (relative to `dir`, '/'-separated) of every file below a repository directory. */
export function listRepoFiles(dir: string): string[] {
  return fs.readdirSync(repoPath(dir), { recursive: true, withFileTypes: false }).map(p => p.replaceAll('\\', '/'));
}
