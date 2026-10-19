// What the history page compares (DESIGN §2.7 "选择"): a click on a snapshot compares it with the one
// before it; Shift+click extends that to a range "from A to B"; the top-bar pickers set either end.
// A comparison is { from, to }: `to` is a snapshot, `from` the base the diff starts at — the parent of
// the oldest selected snapshot, or the empty tree before the first one.
//
// Pure functions over the loaded commit list (newest first, as GET …/history returns it).

import type { CommitView } from '@labtex/shared';

/** git's empty tree: the base of the very first snapshot (the server accepts it as `from`). */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export interface Comparison { from: string; to: string }

/** One snapshot against the one before it. */
export function comparisonOf(c: CommitView): Comparison {
  return { from: c.parentSha ?? EMPTY_TREE_SHA, to: c.sha };
}

/**
 * Shift+click: everything from the older of `anchor` and `clicked` up to the newer one. Null when either
 * is not in the list.
 */
export function extendTo(commits: readonly CommitView[], anchorSha: string, clickedSha: string): Comparison | null {
  const a = commits.findIndex(c => c.sha === anchorSha);
  const b = commits.findIndex(c => c.sha === clickedSha);
  if (a < 0 || b < 0) return null;
  const newer = commits[Math.min(a, b)]!;
  const older = commits[Math.max(a, b)]!;
  return { from: older.parentSha ?? EMPTY_TREE_SHA, to: newer.sha };
}

/**
 * The snapshots whose changes a comparison contains: from `to` (inclusive) down to `from` (exclusive).
 * When `from` is not loaded (older than every loaded page) everything below `to` counts.
 */
export function selectedShas(commits: readonly CommitView[], cmp: Comparison | null): ReadonlySet<string> {
  if (!cmp) return new Set();
  const t = commits.findIndex(c => c.sha === cmp.to);
  if (t < 0) return new Set();
  const f = commits.findIndex(c => c.sha === cmp.from);
  const end = f < 0 ? commits.length : f;
  return new Set(commits.slice(t, Math.max(end, t + 1)).map(c => c.sha));
}

/** Snapshots that may become the new `from` (older than `to`) or the new `to` (newer than `from`). */
export function fromChoices(commits: readonly CommitView[], cmp: Comparison): CommitView[] {
  const t = commits.findIndex(c => c.sha === cmp.to);
  return t < 0 ? [] : commits.slice(t + 1);
}

export function toChoices(commits: readonly CommitView[], cmp: Comparison): CommitView[] {
  const f = commits.findIndex(c => c.sha === cmp.from);
  return f < 0 ? [...commits] : commits.slice(0, f);
}

/** The comparison the page opens with: the snapshot in the URL, else the newest one. */
export function initialComparison(commits: readonly CommitView[], sha: string | null): Comparison | null {
  const c = sha === null ? commits[0] : commits.find(x => x.sha === sha);
  return c ? comparisonOf(c) : null;
}
