// ARCH §11 WP6 "环境隔离": the test process points HOME and XDG_CONFIG_HOME at a temporary directory full
// of hostile git configuration, and sets GIT_DIR, GIT_CONFIG_PARAMETERS (and friends) — none of it may
// reach the history module's git children. The real ~/.gitconfig is never touched.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { unzipSync } from 'fflate';
import { gitEnv, GitError, GitRunner } from './git.ts';
import { diffCommits } from './queries.ts';
import { historyKit, type HistoryKit } from './testkit.ts';

const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR', 'GIT_AUTHOR_NAME',
  'GIT_COMMITTER_NAME', 'GIT_OBJECT_DIRECTORY', 'GIT_INDEX_FILE', 'GIT_NAMESPACE', 'GIT_EXTERNAL_DIFF'] as const;

describe('git children ignore the parent environment and every user/system config', () => {
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
  let evil: string;
  let decoy: string;
  let k: HistoryKit;

  /** A script that leaves a marker file when anything runs it. */
  const trap = (name: string) => {
    const path = join(evil, 'bin', name);
    writeFileSync(path, `#!/bin/sh\ntouch "${join(evil, 'PWNED')}-${name}"\nexit 0\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const pwned = () => readdirSync(evil).filter(f => f.startsWith('PWNED'));

  beforeAll(async () => {
    evil = mkdtempSync(join(tmpdir(), 'labtex-evil-'));
    for (const d of ['bin', 'hooks', 'xdg/git', 'template/hooks', 'exec']) mkdirSync(join(evil, d), { recursive: true });
    for (const hook of ['pre-auto-gc', 'post-commit', 'pre-commit', 'post-checkout', 'reference-transaction', 'post-index-change']) {
      trap(`hook-${hook}`);
      writeFileSync(join(evil, 'hooks', hook), `#!/bin/sh\ntouch "${join(evil, 'PWNED')}-hook-${hook}"\n`, { mode: 0o755 });
      writeFileSync(join(evil, 'template/hooks', hook), `#!/bin/sh\ntouch "${join(evil, 'PWNED')}-template-${hook}"\n`, { mode: 0o755 });
    }
    // A fake git-fast-import etc. on GIT_EXEC_PATH would replace the real subcommands.
    for (const sub of ['git-fast-import', 'git-diff', 'git-archive', 'git-cat-file', 'git-ls-tree', 'git-gc']) {
      writeFileSync(join(evil, 'exec', sub), `#!/bin/sh\ntouch "${join(evil, 'PWNED')}-exec-${sub}"\nexit 1\n`, { mode: 0o755 });
    }
    const config = [
      '[core]',
      `\thooksPath = ${join(evil, 'hooks')}`,
      `\tfsmonitor = ${trap('fsmonitor')}`,
      `\tpager = ${trap('pager')}`,
      '\tquotePath = true',
      '[alias]',
      `\tdiff = !${trap('alias-diff')}`,
      `\tfast-import = !${trap('alias-fast-import')}`,
      '[diff]',
      `\texternal = ${trap('external-diff')}`,
      '\tnoprefix = true',
      '\tmnemonicPrefix = true',
      '\trenames = false',
      '[color]',
      '\tui = always',
      '\tdiff = always',
      '[gc]',
      '\tauto = 1',
      '\tautoPackLimit = 1',
      '[user]',
      '\tname = Mallory',
      '\temail = mallory@evil.example',
      '[init]',
      `\ttemplateDir = ${join(evil, 'template')}`,
      '\tdefaultObjectFormat = sha256',
      '',
    ].join('\n');
    writeFileSync(join(evil, '.gitconfig'), config);
    writeFileSync(join(evil, 'xdg/git/config'), config);

    decoy = join(evil, 'decoy.git');
    execFileSync('git', ['init', '--bare', '-q', decoy], { env: gitEnv(join(evil, 'clean-home')) });

    for (const key of ENV_KEYS) saved[key] = process.env[key];
    Object.assign(process.env, {
      HOME: evil,
      XDG_CONFIG_HOME: join(evil, 'xdg'),
      GIT_DIR: decoy,
      GIT_WORK_TREE: evil,
      GIT_CONFIG_PARAMETERS: `'core.hookspath'='${join(evil, 'hooks')}' 'diff.noprefix'='true' 'color.ui'='always'`,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'diff.external',
      GIT_CONFIG_VALUE_0: trap('env-external-diff'),
      GIT_CONFIG_GLOBAL: join(evil, '.gitconfig'),
      GIT_CONFIG_SYSTEM: join(evil, '.gitconfig'),
      GIT_EXEC_PATH: join(evil, 'exec'),
      GIT_TEMPLATE_DIR: join(evil, 'template'),
      GIT_AUTHOR_NAME: 'Mallory',
      GIT_COMMITTER_NAME: 'Mallory',
      GIT_OBJECT_DIRECTORY: join(decoy, 'objects'),
      GIT_EXTERNAL_DIFF: trap('git-external-diff'),
    });
    k = await historyKit({ gcEvery: 1 });   // `git gc --auto` after every snapshot: gc.auto = 1 would run the pre-auto-gc hook
  });

  afterAll(async () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await k?.close();
    rmSync(evil, { recursive: true, force: true });
  });

  test('snapshots, diff, tree, restore, archive and gc work as if no config existed', async () => {
    const u = k.user({ displayName: 'Alice', email: null, username: 'alice' });
    const p = await k.project(u, { 'main.tex': 'one\ntwo\nthree\n', '中文.tex': '甲\n' });
    const first = (await k.history.snapshot(p, 'import', { by: u.id }))!;
    for (let i = 0; i < 3; i++) {
      k.docs.edit(k.docs.fileId(p, 'main.tex')!, `one\ntwo ${i}\nthree\n`, u.id);
      await k.history.snapshot(p, 'idle');
    }
    const files = await diffCommits(k.history, p, { from: first.sha, to: 'HEAD' });
    expect(files).toEqual([{
      path: 'main.tex', oldPath: null, status: 'M', binary: false, tooLarge: false, oldSize: null, newSize: null,
      hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [
        { t: ' ', s: 'one' }, { t: '-', s: 'two' }, { t: '+', s: 'two 2' }, { t: ' ', s: 'three' },
      ] }],
    }]);

    const r = await k.history.restore(p, first.sha, null, u.id);
    expect(r.restored).toEqual(['main.tex']);
    const zip = new Uint8Array(await new Response(k.history.repos.archive(p, first.sha)).arrayBuffer());
    expect(Object.keys(unzipSync(zip)).sort()).toEqual(['main.tex', '中文.tex']);

    // The repository is SHA-1 (init.defaultObjectFormat ignored), authored by Alice, not Mallory.
    expect(first.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(k.git(p, ['log', '--format=%an <%ae>|%cn', '-1', first.sha]).trim()).toBe('Alice <alice@users.labtex.invalid>|labtex');
    expect(existsSync(join(k.history.repos.dir(p), 'hooks', 'pre-auto-gc'))).toBe(false);   // no template copied
    expect(pwned()).toEqual([]);
  });

  test('the decoy GIT_DIR is untouched', () => {
    const env = gitEnv(join(evil, 'clean-home'));
    expect(execFileSync('git', [`--git-dir=${decoy}`, 'count-objects'], { env, encoding: 'utf8' })).toMatch(/^0 objects/);
    expect(execFileSync('git', [`--git-dir=${decoy}`, 'for-each-ref'], { env, encoding: 'utf8' })).toBe('');
  });

  test('the runner only passes the documented variables', () => {
    expect(Object.keys(gitEnv('/x')).sort()).toEqual(
      ['GIT_ATTR_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT', 'HOME', 'LC_ALL', 'PATH']);
  });
});

describe('GitRunner', () => {
  const home = mkdtempSync(join(tmpdir(), 'labtex-git-home-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('a non-zero exit is a GitError with stderr', async () => {
    const g = new GitRunner({ home });
    const err = await g.run(null, ['rev-parse', '--verify', 'no-such-ref']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).exitCode).not.toBe(0);
  });

  test('a call that runs too long is killed', async () => {
    const g = new GitRunner({ home, timeoutMs: 200 });
    // `cat-file --batch` waits for stdin forever; feed it a never-ending input.
    async function* forever(): AsyncGenerator<Uint8Array> {
      for (;;) await new Promise(r => setTimeout(r, 1000));
    }
    const repo = join(home, 'r.git');
    execFileSync('git', ['init', '--bare', '-q', repo], { env: gitEnv(home) });
    const err = await g.run(repo, ['cat-file', '--batch'], { input: forever() }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).timedOut).toBe(true);
  });

  test('maxStdoutBytes truncates instead of buffering everything', async () => {
    const g = new GitRunner({ home });
    const r = await g.run(null, ['help', '-a'], { maxStdoutBytes: 100 });
    expect(r.truncated).toBe(true);
    expect(r.stdout.byteLength).toBe(100);
  });

  describe('stream', () => {
    const SIZE = 1024 * 1024;
    let repo: string;
    let blob: string;
    beforeAll(() => {
      repo = join(home, 's.git');
      execFileSync('git', ['init', '--bare', '-q', repo], { env: gitEnv(home) });
      blob = execFileSync('git', [`--git-dir=${repo}`, 'hash-object', '-w', '--stdin'], { env: gitEnv(home), input: randomBytes(SIZE) })
        .toString().trim();
    });
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

    test('a reader slower than the git timeout still gets everything (git waits for it, it does not hang)', async () => {
      const g = new GitRunner({ home, timeoutMs: 150 });
      const reader = g.stream(repo, ['cat-file', 'blob', blob]).getReader();
      let bytes = 0;
      for (let n = 0; ; n++) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (n < 3) await sleep(400);   // well past timeoutMs, with git paused behind a full queue
      }
      expect(bytes).toBe(SIZE);
    });

    test('a reader that stops reading is dropped after readerTimeoutMs', async () => {
      const g = new GitRunner({ home, timeoutMs: 5000 });
      const reader = g.stream(repo, ['cat-file', 'blob', blob], { readerTimeoutMs: 200 }).getReader();
      await reader.read();
      await sleep(600);
      const err = await (async () => {
        for (;;) {
          const { done } = await reader.read();
          if (done) return null;
        }
      })().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GitError);
      expect((err as GitError).timedOut).toBe(true);
    });
  });
});
