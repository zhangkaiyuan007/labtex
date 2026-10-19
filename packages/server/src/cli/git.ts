// git subprocesses for backup, restore, verify and doctor. Same hygiene as the history module (ARCH §7.1):
// argv only (never a shell), and an environment built from scratch so the operator's ~/.gitconfig,
// GIT_DIR or GIT_CONFIG_PARAMETERS cannot change what runs.

import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface GitResult { code: number; stdout: string; stderr: string }

/** Long-running operations (fsck, bundle of a large repository) get more than the module's 30 s. */
export const GIT_TIMEOUT_MS = 10 * 60_000;

export function gitEnv(dataDir: string | null): NodeJS.ProcessEnv {
  const home = dataDir && existsSync(join(dataDir, 'git-home')) ? join(dataDir, 'git-home') : tmpdir();
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ATTR_NOSYSTEM: '1',
  };
}

/** Runs git; resolves with the exit code (never rejects for a non-zero exit). */
export function runGit(args: readonly string[], opts: { dataDir: string | null; cwd?: string; input?: string; timeoutMs?: number }): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, {
      cwd: opts.cwd, env: gitEnv(opts.dataDir), timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf8',
    }, (err, stdout, stderr) => {
      if (err && typeof (err as { code?: unknown }).code !== 'number') {
        reject(err.message.includes('ENOENT') ? new Error('git is not installed (or not on PATH)') : err);
        return;
      }
      resolve({ code: err ? (err as { code: number }).code : 0, stdout, stderr });
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

/** `git version 2.56.0` → [2, 56, 0]; null when git is missing or prints something else. */
export async function gitVersion(): Promise<[number, number, number] | null> {
  try {
    const r = await runGit(['--version'], { dataDir: null, timeoutMs: 10_000 });
    const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(r.stdout);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
  } catch {
    return null;
  }
}

const REPO_NAME_RE = /^([1-9]\d*)\.git$/;

/** The project repositories `$dataDir/git/<projectId>.git` (§7.1), sorted by project id; other names are skipped. */
export function listRepos(dataDir: string): Array<{ projectId: number; path: string }> {
  const root = join(dataDir, 'git');
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .flatMap(e => {
      const m = e.isDirectory() ? REPO_NAME_RE.exec(e.name) : null;
      return m ? [{ projectId: Number(m[1]), path: join(root, e.name) }] : [];
    })
    .sort((a, b) => a.projectId - b.projectId);
}
