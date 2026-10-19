// The file tree as data (DESIGN §2.4 rail 面板): FileEntry[] (flat, by path) → nested nodes, the rows that
// are visible with some folders collapsed, and who is in which file (presence, ARCH §5.3 layer 2). Pure,
// so the panel's rules are tested without rendering.

import type { FileEntry, FileKind, ProjectPresenceState } from '@labtex/shared';
import type { PresencePerson } from '../../../app/ui/PresenceBadge.tsx';

export interface TreeNode {
  id: number;
  path: string;
  name: string;
  kind: FileKind;
  size: number;
  children: TreeNode[];
}

export interface TreeRow {
  node: TreeNode;
  depth: number;
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

/** Folders first, then files, each by name (natural order: ch2 before ch10). */
export function compareNodes(a: Pick<TreeNode, 'kind' | 'name'>, b: Pick<TreeNode, 'kind' | 'name'>): number {
  const fa = a.kind === 'folder' ? 0 : 1;
  const fb = b.kind === 'folder' ? 0 : 1;
  return fa - fb || collator.compare(a.name, b.name);
}

/**
 * Nests the flat list. A parent folder missing from the list (it should not be: the server writes folder
 * rows for every parent) is synthesised with id −1 so its children still show.
 */
export function buildTree(files: readonly FileEntry[]): TreeNode[] {
  const root: TreeNode[] = [];
  const folders = new Map<string, TreeNode>();
  const folderFor = (path: string): TreeNode[] => {
    if (path === '') return root;
    let f = folders.get(path);
    if (!f) {
      const slash = path.lastIndexOf('/');
      f = { id: -1, path, name: path.slice(slash + 1), kind: 'folder', size: 0, children: [] };
      folders.set(path, f);
      folderFor(slash < 0 ? '' : path.slice(0, slash)).push(f);
    }
    return f.children;
  };
  for (const e of [...files].sort((a, b) => a.path.split('/').length - b.path.split('/').length)) {
    const slash = e.path.lastIndexOf('/');
    const parent = slash < 0 ? '' : e.path.slice(0, slash);
    if (e.kind === 'folder') {
      const existing = folders.get(e.path);
      if (existing) {
        existing.id = e.id;
        continue;
      }
      const node: TreeNode = { id: e.id, path: e.path, name: e.path.slice(slash + 1), kind: 'folder', size: 0, children: [] };
      folders.set(e.path, node);
      folderFor(parent).push(node);
    } else {
      folderFor(parent).push({ id: e.id, path: e.path, name: e.path.slice(slash + 1), kind: e.kind, size: e.size, children: [] });
    }
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort(compareNodes);
    for (const n of nodes) if (n.children.length > 0) sort(n.children);
  };
  sort(root);
  return root;
}

/** The rows on screen: depth-first, children of collapsed folders left out. */
export function visibleRows(nodes: readonly TreeNode[], collapsed: ReadonlySet<string>, depth = 0, out: TreeRow[] = []): TreeRow[] {
  for (const node of nodes) {
    out.push({ node, depth });
    if (node.kind === 'folder' && !collapsed.has(node.path)) visibleRows(node.children, collapsed, depth + 1, out);
  }
  return out;
}

/** Ids of the files below a folder (or the file itself). */
export function fileIdsIn(node: TreeNode): number[] {
  if (node.kind !== 'folder') return [node.id];
  return node.children.flatMap(fileIdsIn);
}

/** The directory new files go into when `path` is selected: a folder itself, or a file's folder. */
export function targetDir(selected: Pick<TreeNode, 'kind' | 'path'> | null): string {
  if (!selected) return '';
  if (selected.kind === 'folder') return selected.path;
  const slash = selected.path.lastIndexOf('/');
  return slash < 0 ? '' : selected.path.slice(0, slash);
}

/** Where a dragged entry lands when dropped on `dir` ('' = top level); null when that is no move at all. */
export function moveTarget(source: Pick<TreeNode, 'path' | 'name' | 'kind'>, dir: string): string | null {
  const dest = dir === '' ? source.name : `${dir}/${source.name}`;
  if (dest === source.path) return null;
  if (source.kind === 'folder' && (dir === source.path || dir.startsWith(`${source.path}/`))) return null;
  return dest;
}

/**
 * The presence states with every lastInputAt in the server's clock: other tabs' values are the server's receipt
 * time already (ARCH §5.3), this tab's own state (`localClientId`) is in the local clock and is shifted by
 * `offsetMs` (serverTime − localTime, taken at the SSE hello).
 */
export function inServerClock(states: Iterable<[number, ProjectPresenceState]>, localClientId: number | undefined, offsetMs: number): ProjectPresenceState[] {
  return [...states].map(([id, st]) => (id === localClientId && offsetMs !== 0 ? { ...st, lastInputAt: st.lastInputAt + offsetMs } : st));
}

/**
 * Presence per file (ARCH §5.3): one entry per user (several tabs merge into the most recently active one),
 * most recently active first. `mode` turns 'idle' after `activeThresholdMs` without input, as the server's
 * summary does. `now` and the states' lastInputAt are in the same clock, the server's (see inServerClock).
 */
export function peopleByFile(states: Iterable<ProjectPresenceState>, now: number, activeThresholdMs: number): Map<number, PresencePerson[]> {
  const latest = new Map<number, ProjectPresenceState>();
  for (const st of states) {
    const cur = latest.get(st.user.id);
    if (!cur || st.lastInputAt > cur.lastInputAt) latest.set(st.user.id, st);
  }
  const out = new Map<number, PresencePerson[]>();
  for (const st of [...latest.values()].sort((a, b) => b.lastInputAt - a.lastInputAt)) {
    if (st.fileId === null) continue;
    const list = out.get(st.fileId) ?? [];
    list.push({
      userId: st.user.id, name: st.user.name, colorIndex: st.user.colorIndex,
      mode: now - st.lastInputAt > activeThresholdMs ? 'idle' : st.mode, lastInputAt: st.lastInputAt,
    });
    out.set(st.fileId, list);
  }
  return out;
}

/** The people of a row: the file's own, or for a collapsed folder everyone in a file below it (DESIGN §4.5). */
export function peopleOf(node: TreeNode, collapsed: boolean, byFile: ReadonlyMap<number, readonly PresencePerson[]>): PresencePerson[] {
  if (node.kind !== 'folder') return [...(byFile.get(node.id) ?? [])];
  if (!collapsed) return [];
  const seen = new Map<number, PresencePerson>();
  for (const id of fileIdsIn(node)) for (const p of byFile.get(id) ?? []) if (!seen.has(p.userId)) seen.set(p.userId, p);
  return [...seen.values()];
}

/**
 * The compile error count a row shows (DESIGN §2.4 "②"): a file its own; a collapsed folder the sum of the
 * files below it, so an error does not hide behind a closed folder; an open folder none (its rows show them).
 */
export function errorsOf(node: TreeNode, collapsed: boolean, byFile: Readonly<Record<number, number>>): number {
  if (node.kind !== 'folder') return byFile[node.id] ?? 0;
  if (!collapsed) return 0;
  return fileIdsIn(node).reduce((n, id) => n + (byFile[id] ?? 0), 0);
}
