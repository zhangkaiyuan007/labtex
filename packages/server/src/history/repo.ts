// One project's bare repository (ARCH §7.1): $dataDir/git/<projectId>.git, created lazily with
// `git init --bare -b main`, a single line of history on refs/heads/main. Thin wrappers over the git
// commands the history module needs; callers hold the project's lock for anything that writes.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { GIT_SHA_RE } from '@labtex/shared';
import { EMPTY_TREE_SHA, GitRunner } from './git.ts';
import { importStream, type ImportCommit } from './fastimport.ts';
import {
  parseBatchCheck, parseCatFileBatch, parseLsTree, parseNumstat, parseRawPatch, type LsTreeEntry, type ParsedDiff,
} from './parse.ts';

export const MAIN_REF = 'refs/heads/main';

/** Patch output read for one diff request at most; files beyond it come back `tooLarge`. */
const DIFF_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
/** cat-file --batch reads objects in groups of at most this many bytes. */
const BATCH_MAX_BYTES = 64 * 1024 * 1024;

/**
 * $GIT_DIR/info/attributes, which outranks every .gitattributes. A project may contain its own
 * .gitattributes (any editor can upload one), and `git archive` would obey it: export-ignore drops files
 * from the zip, export-subst expands `$Format:%ae$` into commit metadata such as private author emails,
 * eol / working-tree-encoding / ident rewrite contents. Here all of that is switched off for every path.
 */
const INFO_ATTRIBUTES = '* -export-ignore -export-subst -text -eol -ident -filter -working-tree-encoding\n';

/** The report fast-import leaves in the repository when it fails (one per failed run, never cleaned up by git). */
const CRASH_REPORT_RE = /^fast_import_crash_\d+$/;

function assertSha(sha: string): void {
  // Every sha that reaches argv has been validated by the caller; this is the last line of defence
  // against an option-looking or malformed argument.
  if (!GIT_SHA_RE.test(sha)) throw new Error(`not a sha: ${JSON.stringify(sha).slice(0, 60)}`);
}

export class ProjectRepos {
  readonly git: GitRunner;
  readonly #root: string;

  constructor(opts: { dataDir: string; timeoutMs?: number; binary?: string }) {
    this.#root = join(opts.dataDir, 'git');
    const home = join(opts.dataDir, 'git-home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.git = new GitRunner({ home, timeoutMs: opts.timeoutMs, binary: opts.binary });
  }

  dir(projectId: number): string {
    return join(this.#root, `${projectId}.git`);
  }

  exists(projectId: number): boolean {
    return existsSync(join(this.dir(projectId), 'HEAD'));
  }

  async init(projectId: number): Promise<string> {
    const dir = this.dir(projectId);
    if (existsSync(join(dir, 'HEAD'))) return dir;
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    await this.git.run(null, ['init', '--bare', '--quiet', '-b', 'main', '--object-format=sha1', '--end-of-options', dir]);
    return dir;
  }

  async remove(projectId: number): Promise<void> {
    await rm(this.dir(projectId), { recursive: true, force: true });
  }

  /** Writes one commit on refs/heads/main and returns its sha. */
  async commit(projectId: number, c: Omit<ImportCommit, 'ref'>): Promise<string> {
    const dir = await this.init(projectId);
    if (c.from !== null) assertSha(c.from);
    // --force: the parent is the head recorded in SQLite. If a crash ever left the ref ahead of it (the
    // commit landed, the index row did not), the orphan is simply left behind instead of failing here.
    try {
      await this.git.run(dir, ['fast-import', '--quiet', '--date-format=raw', '--force'], {
        input: importStream({ ...c, ref: MAIN_REF }),
      });
    } catch (err) {
      // The error already carries git's stderr; a retried snapshot would otherwise add a report every time.
      await removeCrashReports(dir);
      throw err;
    }
    const { stdout } = await this.git.run(dir, ['rev-parse', '--verify', '--end-of-options', `${MAIN_REF}^{commit}`]);
    const sha = stdout.toString('utf8').trim();
    assertSha(sha);
    return sha;
  }

  async numstat(projectId: number, from: string | null, to: string): Promise<{ filesChanged: number; additions: number; deletions: number }> {
    const a = from ?? EMPTY_TREE_SHA;
    assertSha(a);
    assertSha(to);
    const { stdout } = await this.git.run(this.dir(projectId), [
      'diff', '--numstat', '-z', '--no-renames', '--no-color', '--no-ext-diff', '--end-of-options', a, to,
    ]);
    return parseNumstat(stdout);
  }

  /**
   * Diff between two commits (or the empty tree): raw records and patches from one git call, so they
   * pair up in order. `paths` limits it to those paths (literal, never pathspec magic).
   */
  async diff(projectId: number, from: string, to: string,
             opts: { context?: number; renames?: boolean; paths?: readonly string[] } = {}): Promise<ParsedDiff[]> {
    assertSha(from);
    assertSha(to);
    const args = [
      'diff', '--raw', '-z', '-p', '--no-abbrev', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv',
      `-U${opts.context ?? 3}`, opts.renames === false ? '--no-renames' : '--find-renames', '--end-of-options', from, to,
    ];
    if (opts.paths) args.push('--', ...opts.paths);
    const { stdout, truncated } = await this.git.run(this.dir(projectId), ['--literal-pathspecs', ...args], {
      maxStdoutBytes: DIFF_OUTPUT_MAX_BYTES,
    });
    return parseRawPatch(stdout, { truncated });
  }

  async lsTree(projectId: number, sha: string): Promise<LsTreeEntry[]> {
    assertSha(sha);
    const { stdout } = await this.git.run(this.dir(projectId), ['ls-tree', '-r', '-l', '-z', '--full-tree', '--end-of-options', sha]);
    return parseLsTree(stdout);
  }

  /** Sizes of objects by id (null when missing). */
  async sizes(projectId: number, shas: readonly string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (shas.length === 0) return out;
    for (const s of shas) assertSha(s);
    const { stdout } = await this.git.run(this.dir(projectId), ['cat-file', '--batch-check'], {
      input: [Buffer.from(shas.map(s => `${s}\n`).join(''), 'utf8')],
    });
    for (const r of parseBatchCheck(stdout)) if (r) out.set(r.sha, r.size);
    return out;
  }

  /**
   * Blob contents by id. `sizes` (from ls-tree) lets large sets be read in bounded groups; ids that do
   * not exist are absent from the result.
   */
  async blobs(projectId: number, shas: readonly string[], sizes?: ReadonlyMap<string, number>): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>();
    const unique = [...new Set(shas)];
    for (const s of unique) assertSha(s);
    let group: string[] = [];
    let groupBytes = 0;
    const flush = async () => {
      if (group.length === 0) return;
      const { stdout } = await this.git.run(this.dir(projectId), ['cat-file', '--batch'], {
        input: [Buffer.from(group.map(s => `${s}\n`).join(''), 'utf8')],
      });
      parseCatFileBatch(stdout, group.length).forEach((r, k) => {
        if (r && r.type === 'blob') out.set(group[k]!, r.bytes);
      });
      group = [];
      groupBytes = 0;
    };
    for (const s of unique) {
      const size = sizes?.get(s) ?? 0;
      if (group.length > 0 && groupBytes + size > BATCH_MAX_BYTES) await flush();
      group.push(s);
      groupBytes += size;
    }
    await flush();
    return out;
  }

  /**
   * `git archive --format=zip` of a commit, streamed. --worktree-attributes makes a bare repository read
   * attributes from $GIT_DIR/info/attributes only, instead of from the archived tree's own .gitattributes;
   * INFO_ATTRIBUTES there neutralises the attributes that change what goes into the zip, also for a git
   * that would read the tree's attributes anyway. The zip holds exactly the snapshot's files and bytes.
   */
  archive(projectId: number, sha: string): ReadableStream<Uint8Array> {
    assertSha(sha);
    const dir = this.dir(projectId);
    ensureInfoAttributes(dir);
    return this.git.stream(dir, ['archive', '--worktree-attributes', '--format=zip', '--end-of-options', sha]);
  }

  /** `git gc --auto --quiet` (every 50 snapshots, §7.1). */
  async gcAuto(projectId: number): Promise<void> {
    await this.git.run(this.dir(projectId), ['gc', '--auto', '--quiet']);
  }
}

/** Writes INFO_ATTRIBUTES unless it is there already (repositories from before it, or from a backup). */
function ensureInfoAttributes(gitDir: string): void {
  if (!existsSync(gitDir)) return;   // git reports the missing repository
  const path = join(gitDir, 'info', 'attributes');
  try {
    if (readFileSync(path, 'utf8') === INFO_ATTRIBUTES) return;
  } catch {
    // missing: written below
  }
  mkdirSync(join(gitDir, 'info'), { recursive: true, mode: 0o700 });
  writeFileSync(path, INFO_ATTRIBUTES, { mode: 0o600 });
}

async function removeCrashReports(gitDir: string): Promise<void> {
  try {
    const names = (await readdir(gitDir)).filter(n => CRASH_REPORT_RE.test(n));
    await Promise.all(names.map(n => rm(join(gitDir, n), { force: true })));
  } catch {
    // the repository itself is unreadable: the original error says more
  }
}
