// What a `git push` does to the live paper (ARCH §7.6), worked out before anything changes.
//
// A push carries the commits from the head the pusher pulled (`old`, our refs/heads/main) to `new`. The live
// documents may have moved on since `old` was snapshotted: people keep typing in the browser. So every path the
// push changes is a three-way decision between base (its blob at `old`), ours (the live file now) and theirs
// (its blob at `new`):
//
//   live == base           → take the push's version (write, delete or move);
//   live == theirs         → nothing to do;
//   both changed, all text → merge the lines (git merge-file); overlapping changes are a conflict;
//   anything else          → a conflict (edited on one side, deleted or turned binary on the other, …).
//
// Paths the push does not change keep whatever the live documents have. Any conflict refuses the whole push,
// with the paths, so the pusher pulls (getting the web edits as a commit), merges locally and pushes again.
//
// A push may also break the project's rules, which the web editor enforces as you type: symlinks and submodules,
// names git or labtex cannot hold (§3.4), the main file deleted, a file where a folder is (or the reverse). Those
// are found here too, before the documents are touched. Pure functions over plain data; push.test.ts covers them.

import { checkPath, dirname, isWithin } from '@labtex/shared';
import { gitRefusesPath } from './fastimport.ts';

/** One record of `git diff --raw -z -M --no-abbrev old new`. */
export interface RawChange {
  status: 'A' | 'M' | 'D' | 'R' | 'T' | 'C' | 'U' | 'X';
  oldPath: string | null;
  newPath: string | null;
  oldSha: string | null;
  newSha: string | null;
  newMode: string | null;
}

/** A file of the live project: its git blob id, so it compares with the push's blobs. */
export interface LiveFile { fileId: number; path: string; kind: 'text' | 'binary'; blobId: string }

/** A blob of the pushed tree (ls-tree -r -l --full-tree, trees left out, gitlinks kept). */
export interface PushedEntry { path: string; mode: string; type: string; sha: string; size: number }

export type PushAction =
  | { op: 'delete'; path: string; fileId: number }
  | { op: 'deleteFolder'; path: string; folderId: number }
  | { op: 'move'; from: string; to: string; fileId: number }
  /** Write the push's blob at `path` (creating the file, or replacing the live one, which equals `baseSha`). */
  | { op: 'write'; path: string; sha: string; baseSha: string | null }
  /** Both sides changed a text file: merge base → live with base → theirs; a conflict refuses the push. */
  | { op: 'merge'; path: string; fileId: number; baseSha: string; sha: string };

export interface PushPlanInput {
  changes: readonly RawChange[];
  /** The pushed tree, by path (validates what the push adds or changes). */
  pushed: ReadonlyMap<string, PushedEntry>;
  live: ReadonlyMap<string, LiveFile>;
  /** Folder rows now: path → file id. */
  folders: ReadonlyMap<string, number>;
  mainPath: string | null;
  /** Names the project refuses now (§3.4 reserved names around the main file). */
  refused: (path: string) => boolean;
}

export interface PushPlan {
  actions: PushAction[];
  /** Paths changed on both sides in ways that do not merge (before any line merge is tried). */
  conflicts: string[];
  /** What the project cannot accept, as sentences for the pusher. */
  problems: string[];
}

const ZERO_SHA = '0000000000000000000000000000000000000000';

/** Parses `git diff --raw -z -M --no-abbrev` (no patch). */
export function parseRawChanges(out: Buffer): RawChange[] {
  const fields = out.toString('utf8').split('\0');
  const changes: RawChange[] = [];
  let i = 0;
  while (i < fields.length) {
    const meta = fields[i++]!;
    if (meta === '') continue;
    if (!meta.startsWith(':')) break;
    const [, newMode, oldSha, newSha, statusField] = meta.slice(1).split(' ');
    const status = (statusField ?? 'M')[0] as RawChange['status'];
    const first = fields[i++] ?? '';
    const second = status === 'R' || status === 'C' ? (fields[i++] ?? '') : null;
    const sha = (s: string | undefined) => (s === undefined || s === ZERO_SHA ? null : s);
    changes.push({
      status,
      oldPath: status === 'A' ? null : first,
      newPath: status === 'D' ? null : (second ?? first),
      oldSha: status === 'A' ? null : sha(oldSha),
      newSha: status === 'D' ? null : sha(newSha),
      newMode: status === 'D' ? null : (newMode ?? null),
    });
  }
  return changes;
}

/** Why the project cannot hold this entry of the pushed tree, or null when it can. */
function entryProblem(e: PushedEntry, refused: (p: string) => boolean): string | null {
  if (e.type === 'commit') return `${e.path} 是子模块，labtex 不支持子模块`;
  if (e.mode === '120000') return `${e.path} 是符号链接，labtex 不支持符号链接`;
  if (e.type !== 'blob' || (e.mode !== '100644' && e.mode !== '100755')) return `${e.path} 不是普通文件`;
  const valid = checkPath(e.path);
  if (!valid.ok) return `${e.path}：${valid.message}`;
  if (valid.path !== e.path) return `${e.path} 的写法和 labtex 存的不一样（Unicode 规范化），请改名`;
  if (gitRefusesPath(e.path)) return `${e.path} 这个名字存不进历史`;
  if (refused(e.path)) return `${e.path} 是保留的名字（编译输出或系统文件），不能用`;
  return null;
}

export function planPush(i: PushPlanInput): PushPlan {
  const actions: PushAction[] = [];
  const conflicts: string[] = [];
  const problems: string[] = [];
  const deleted = new Set<string>();   // live paths this push removes or moves away
  const written = new Set<string>();   // paths this push writes or moves to

  const check = (path: string) => {
    const e = i.pushed.get(path);
    const p = e ? entryProblem(e, i.refused) : `${path} 不在推送的版本里`;
    if (p) problems.push(p);
    return p === null;
  };

  for (const c of i.changes) {
    switch (c.status) {
      case 'A': {
        const path = c.newPath!;
        if (!check(path)) break;
        const live = i.live.get(path);
        if (!live) {
          actions.push({ op: 'write', path, sha: c.newSha!, baseSha: null });
          written.add(path);
        } else if (live.blobId !== c.newSha) {
          conflicts.push(path);   // added on both sides with different content
        }
        break;
      }
      case 'M':
      case 'T': {
        const path = c.newPath!;
        if (!check(path)) break;
        const live = i.live.get(path);
        if (!live) conflicts.push(path);                                   // deleted on the web, edited in the push
        else if (live.blobId === c.oldSha) {
          actions.push({ op: 'write', path, sha: c.newSha!, baseSha: c.oldSha });
          written.add(path);
        } else if (live.blobId === c.newSha) {
          // already the same
        } else if (live.kind === 'text' && c.oldSha !== null) {
          actions.push({ op: 'merge', path, fileId: live.fileId, baseSha: c.oldSha, sha: c.newSha! });
          written.add(path);
        } else {
          conflicts.push(path);
        }
        break;
      }
      case 'D': {
        const path = c.oldPath!;
        const live = i.live.get(path);
        if (!live) break;                                                   // gone on both sides
        if (path === i.mainPath) {
          problems.push(`不能删除主文件 ${path}；要换主文件，请先在网页上的论文设置里换`);
          break;
        }
        if (live.blobId === c.oldSha) {
          actions.push({ op: 'delete', path, fileId: live.fileId });
          deleted.add(path);
        } else {
          conflicts.push(path);                                             // edited on the web, deleted in the push
        }
        break;
      }
      case 'R': {
        const from = c.oldPath!;
        const to = c.newPath!;
        if (!check(to)) break;
        const src = i.live.get(from);
        const dst = i.live.get(to);
        if (!src && dst?.blobId === c.newSha) break;                        // the web did the same rename already
        if (!src || dst) {
          conflicts.push(src ? to : from);
          break;
        }
        actions.push({ op: 'move', from, to, fileId: src.fileId });
        deleted.add(from);
        written.add(to);
        if (c.newSha === c.oldSha && src.blobId === c.oldSha) break;        // a pure rename
        if (src.blobId === c.oldSha) actions.push({ op: 'write', path: to, sha: c.newSha!, baseSha: c.oldSha });
        else if (src.blobId === c.newSha) {
          // the web already has the new content under the old name
        } else if (src.kind === 'text' && c.oldSha !== null) {
          actions.push({ op: 'merge', path: to, fileId: src.fileId, baseSha: c.oldSha, sha: c.newSha! });
        } else {
          conflicts.push(to);
        }
        break;
      }
      default:
        // C (copies) is not asked for; U and X do not come out of a diff between two commits.
        problems.push(`${c.newPath ?? c.oldPath ?? '?'}：无法识别的改动（${c.status}）`);
    }
  }

  // Files and folders in each other's way. After the push, a written path must not be a folder with files in
  // it, and no folder above it may be a file (unless this push removes those).
  const remaining = new Set([...i.live.keys()].filter(p => !deleted.has(p)));
  for (const p of written) remaining.add(p);
  for (const path of written) {
    for (let dir = dirname(path); dir !== ''; dir = dirname(dir)) {
      if (remaining.has(dir)) problems.push(`${path} 要放进文件夹 ${dir}，但 ${dir} 是一个文件`);
    }
    const folderId = i.folders.get(path);
    if (folderId !== undefined) {
      const inside = [...remaining].filter(p => p !== path && isWithin(p, path));
      if (inside.length > 0) problems.push(`${path} 在网页上是一个文件夹（里面有 ${inside[0]}），不能变成文件`);
      else actions.unshift({ op: 'deleteFolder', path, folderId });
    }
  }

  // Deletions and folder removals first, then moves, then writes and merges (the restore's order, §7.5).
  const rank = (a: PushAction) => (a.op === 'delete' ? 0 : a.op === 'deleteFolder' ? 1 : a.op === 'move' ? 2 : 3);
  actions.sort((a, b) => rank(a) - rank(b));
  return { actions, conflicts: [...new Set(conflicts)], problems: [...new Set(problems)] };
}
