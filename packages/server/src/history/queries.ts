// Read side of the history endpoints (ARCH §7.5): the commit list from SQLite, and diffs, trees, single
// files and zips from git. Every sha is checked against history_commits of the project before it
// reaches git, so a request can only ever name this project's snapshots (or the empty tree as a diff
// base, for the first snapshot).

import { classifyFile, GIT_SHA_RE, HttpError, isTextName } from '@labtex/shared';
import type * as T from '@labtex/shared';
import { EMPTY_TREE_SHA } from './git.ts';
import type { GitHistory } from './service.ts';
import { commitView, HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX } from './store.ts';
import { parseCatFileBatch } from './parse.ts';

const MIB = 1024 * 1024;

export function notFoundVersion(): HttpError {
  return new HttpError('not_found', '这个版本不存在');
}

/**
 * A sha the request may use: 40 lowercase hex digits naming a snapshot of this project. 'HEAD' (when
 * allowed) is the current head; the empty tree only where `allowEmptyTree`. Anything else — including
 * option-looking strings such as `--output=…` — is a 404 before git runs.
 */
export function resolveSha(h: GitHistory, projectId: number, raw: string,
                           opts: { allowHead?: boolean; allowEmptyTree?: boolean } = {}): string {
  if (opts.allowHead && raw === 'HEAD') {
    const head = h.store.head(projectId);
    if (head === null) throw notFoundVersion();
    return head;
  }
  if (!GIT_SHA_RE.test(raw)) throw notFoundVersion();
  if (opts.allowEmptyTree && raw === EMPTY_TREE_SHA) return raw;
  if (!h.store.commit(projectId, raw)) throw notFoundVersion();
  return raw;
}

/** `before=<createdAt>:<sha>` (already shape-checked by the schema). */
export function parseCursor(before: string | undefined): { at: number; sha: string } | undefined {
  if (before === undefined) return undefined;
  const i = before.indexOf(':');
  const at = Number(before.slice(0, i));
  const sha = before.slice(i + 1);
  if (!Number.isSafeInteger(at) || !GIT_SHA_RE.test(sha)) throw new HttpError('invalid', "游标格式应为 '<createdAt>:<sha>'");
  return { at, sha };
}

export function listCommits(h: GitHistory, projectId: number, q: { before?: string; limit?: number; labeled?: '1' }):
  { commits: T.CommitView[]; hasMore: boolean; dirtySince: number | null } {
  const limit = Math.min(Math.max(q.limit ?? HISTORY_PAGE_DEFAULT, 1), HISTORY_PAGE_MAX);
  const { rows, hasMore } = h.store.page(projectId, { before: parseCursor(q.before), limit, labeled: q.labeled === '1' });
  return { commits: rows.map(commitView), hasMore, dirtySince: h.dirtySince(projectId) };
}

/**
 * GET …/history/diff (§7.5): `git diff -U3 --find-renames`, parsed into FileDiff[]. Binary files (git's
 * judgement) and files whose patch exceeds 1 MiB come without hunks but with oldSize / newSize.
 */
export async function diffCommits(h: GitHistory, projectId: number, q: { from: string; to: string; path?: string }): Promise<T.FileDiff[]> {
  const from = resolveSha(h, projectId, q.from, { allowHead: true, allowEmptyTree: true });
  const to = resolveSha(h, projectId, q.to, { allowHead: true });
  if (from === to) return [];
  const parsed = await h.repos.diff(projectId, from, to, { context: 3, renames: true, paths: q.path === undefined ? undefined : [q.path] });
  const needSizes = parsed.filter(d => d.binary || d.tooLarge).flatMap(d => [d.entry.oldSha, d.entry.newSha]).filter((s): s is string => s !== null);
  const sizes = await h.repos.sizes(projectId, [...new Set(needSizes)]);
  return parsed.map(d => {
    const withSizes = d.binary || d.tooLarge;
    return {
      path: d.entry.newPath ?? d.entry.oldPath!,
      oldPath: d.entry.status === 'R' ? d.entry.oldPath : null,
      status: d.entry.status,
      binary: d.binary,
      tooLarge: d.tooLarge,
      oldSize: withSizes && d.entry.oldSha ? sizes.get(d.entry.oldSha) ?? null : null,
      newSize: withSizes && d.entry.newSha ? sizes.get(d.entry.newSha) ?? null : null,
      hunks: d.hunks,
    };
  });
}

/** GET …/history/tree (§7.5): every file of a snapshot, text or binary by the §3.4 rules. */
export async function treeOf(h: GitHistory, projectId: number, rawSha: string, maxTextFileMb: number): Promise<T.TreeEntry[]> {
  const sha = resolveSha(h, projectId, rawSha);
  const entries = await h.repos.lsTree(projectId, sha);
  const maxText = maxTextFileMb * MIB;
  // Only text-named files within the size limit need their bytes looked at (UTF-8, no NUL).
  const candidates = entries.filter(e => isTextName(e.path) && e.size <= maxText);
  const bytes = await h.repos.blobs(projectId, candidates.map(e => e.sha), new Map(candidates.map(e => [e.sha, e.size])));
  return entries.map(e => {
    const b = bytes.get(e.sha);
    return { path: e.path, kind: b === undefined ? 'binary' : classifyFile(e.path, b, maxText), size: e.size };
  });
}

/** GET …/history/file (§7.5): one file of a snapshot; null when the path is not in it. */
export async function fileAt(h: GitHistory, projectId: number, rawSha: string, path: string): Promise<{ bytes: Buffer; blobSha: string } | null> {
  const sha = resolveSha(h, projectId, rawSha);
  // `<commit>:<path>` through --batch: no argv for the path at all; the path has passed §3.4 validation
  // (no '.' / '..' segments, no newline), so it cannot be read as a relative or multi-line spec.
  const { stdout } = await h.repos.git.run(h.repos.dir(projectId), ['cat-file', '--batch'], {
    input: [Buffer.from(`${sha}:${path}\n`, 'utf8')],
  });
  const [obj] = parseCatFileBatch(stdout, 1);
  return obj && obj.type === 'blob' ? { bytes: obj.bytes, blobSha: obj.sha } : null;
}
