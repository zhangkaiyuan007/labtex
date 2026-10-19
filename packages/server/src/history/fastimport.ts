// Writing a snapshot commit with `git fast-import` (ARCH §7.3, §7.4): blob ids computed in Node, the
// commit message with its trailers, author identities, and the import stream itself.

import { createHash } from 'node:crypto';
import { isGitDirName, type SnapshotTrigger } from '@labtex/shared';

/** The committer of every snapshot (§7.3). */
export const COMMITTER = { name: 'labtex', email: 'labtex@localhost.invalid' } as const;

/** git's object id of a blob: sha1("blob <size>\0" + bytes). */
export function gitBlobSha(bytes: Uint8Array): string {
  const h = createHash('sha1');
  h.update(`blob ${bytes.byteLength}\0`);
  h.update(bytes);
  return h.digest('hex');
}

export interface Identity { name: string; email: string }

/**
 * A user's git identity: the email they entered, else `<username>@users.labtex.invalid` (RFC 2606
 * reserves .invalid). `<`, `>` and control characters would break the `author` line and the trailer, so
 * they are removed; an empty result falls back to the username.
 */
export function userIdentity(u: { username: string; displayName: string; email: string | null }): Identity {
  const clean = (s: string) => s.replace(/[<>\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const name = clean(u.displayName) || clean(u.username) || 'user';
  const email = (u.email ?? '').replace(/[<>\s\p{Cc}]/gu, '');
  return { name, email: email.includes('@') ? email : `${clean(u.username).replace(/\s/g, '') || 'user'}@users.labtex.invalid` };
}

/** Subject line: `<label or "Snapshot">: N files changed`. */
export function commitSubject(label: string | undefined | null, filesChanged: number): string {
  const head = (label ?? '').replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim() || 'Snapshot';
  return `${head}: ${filesChanged} ${filesChanged === 1 ? 'file' : 'files'} changed`;
}

/**
 * The full message (§7.3): subject, a blank line, then one trailer paragraph — Labtex-Trigger first,
 * then Co-authored-by in descending weight — so `%(trailers)` finds all of them.
 */
export function commitMessage(subject: string, trigger: SnapshotTrigger, coauthors: readonly Identity[]): string {
  const trailers = [`Labtex-Trigger: ${trigger}`, ...coauthors.map(c => `Co-authored-by: ${c.name} <${c.email}>`)];
  return `${subject}\n\n${trailers.join('\n')}\n`;
}

/**
 * A path as fast-import expects it: verbatim, unless it starts with `"` or contains a line feed, then
 * C-style quoted (§7.4). shared/paths.ts already forbids LF and other control characters. Paths for
 * which gitRefusesPath() holds must not reach the stream at all.
 */
export function quoteImportPath(path: string): string {
  if (!path.startsWith('"') && !path.includes('\n')) return path;
  return `"${path.replace(/[\\"\n]/g, ch => (ch === '\n' ? '\\n' : `\\${ch}`))}"`;
}

/**
 * Paths git cannot store: a segment is `.git` or one of its aliases (shared/paths.ts isGitDirName, git's
 * is_ntfs_dotgit; fast-import refuses them with "invalid path"). shared/paths.ts refuses such paths for new
 * files (problem 'git_dir') and the zip import skips them, so this only guards files that already exist:
 * snapshots leave them out, and a restore never deletes them (no version could contain them).
 */
export function gitRefusesPath(path: string): boolean {
  return path.split('/').some(isGitDirName);
}

export interface ImportCommit {
  ref: string;                    // refs/heads/main
  author: Identity;
  committer: Identity;
  /** Unix seconds for both author and committer. */
  time: number;
  message: string;
  /** The parent; null for a root commit. */
  from: string | null;
  /** Files to (re)write, in order; `bytes` is read when the stream reaches the file. */
  modify: Array<{ path: string; bytes: () => Promise<Uint8Array> | Uint8Array }>;
  delete: string[];
}

const enc = new TextEncoder();

/**
 * The fast-import stream for one commit. `data <n>` counts BYTES (the first attempt in the minimal
 * proposal counted characters and fast-import rejected it). File contents are produced one at a time,
 * so a snapshot with large binaries never holds more than one of them in memory.
 */
export async function* importStream(c: ImportCommit): AsyncGenerator<Uint8Array> {
  const msg = enc.encode(c.message);
  let head = `commit ${c.ref}\n`
    + `author ${c.author.name} <${c.author.email}> ${c.time} +0000\n`
    + `committer ${c.committer.name} <${c.committer.email}> ${c.time} +0000\n`
    + `data ${msg.byteLength}\n`;
  yield enc.encode(head);
  yield msg;
  head = c.from === null ? '' : `from ${c.from}\n`;
  if (head) yield enc.encode(head);
  // Deletes go first: fast-import applies file commands in order, and a path can turn from a file into
  // a folder (or back) within one period. `M notes/a.tex` then `D notes` would delete the new folder
  // with the file in it; `D notes` then `M notes/a.tex` (and `D notes/a.tex` then `M notes`) is right.
  for (const p of c.delete) yield enc.encode(`D ${quoteImportPath(p)}\n`);
  for (const f of c.modify) {
    const bytes = await f.bytes();
    yield enc.encode(`M 100644 inline ${quoteImportPath(f.path)}\ndata ${bytes.byteLength}\n`);
    yield bytes;
    yield enc.encode('\n');
  }
  yield enc.encode('\n');
}

/**
 * The git author and the Co-authored-by list from the change weights of one period (§7.3): the user
 * with the largest weight is the author; everyone else with at least 1 % of the total follows in
 * descending weight (ties by user id). No weights → null (the caller falls back to `by`, then to the
 * committer).
 */
export function attribute(weights: ReadonlyMap<number, number>): { authorId: number; coauthorIds: number[] } | null {
  const ranked = [...weights].filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  if (ranked.length === 0) return null;
  const total = ranked.reduce((s, [, w]) => s + w, 0);
  const [author, ...rest] = ranked;
  return { authorId: author![0], coauthorIds: rest.filter(([, w]) => w * 100 >= total).map(([id]) => id) };
}
