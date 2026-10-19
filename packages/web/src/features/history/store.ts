// History page state (ARCH §8.3 features/history/store.ts: the selected snapshots and diff). Lives as
// long as the tab; reset whenever another project's history is opened.

import { create } from 'zustand';
import type { Comparison } from './selection.ts';

export type DiffMode = 'unified' | 'split';

/** Where the unified / side-by-side choice is remembered (a per-browser convenience). */
export const DIFF_MODE_KEY = 'lt.history.diffMode';

interface HistoryState {
  projectId: number | null;
  /** What is compared; null until the commit list has loaded. */
  comparison: Comparison | null;
  /** The snapshot a plain click selected last: Shift+click extends from it. */
  anchor: string | null;
  /** The file shown in the diff pane; null = the first changed file. */
  path: string | null;
  mode: DiffMode;
  reset(projectId: number): void;
  select(c: Comparison, anchor: string | null): void;
  setPath(path: string | null): void;
  setMode(mode: DiffMode): void;
}

function storedMode(): DiffMode {
  try {
    return localStorage.getItem(DIFF_MODE_KEY) === 'split' ? 'split' : 'unified';
  } catch {
    return 'unified';
  }
}

export const useHistoryStore = create<HistoryState>()(set => ({
  projectId: null,
  comparison: null,
  anchor: null,
  path: null,
  mode: storedMode(),
  reset: projectId => set({ projectId, comparison: null, anchor: null, path: null }),
  // The chosen file is kept across selections; the page falls back to the first file when it is not changed there.
  select: (comparison, anchor) => set(s => ({ comparison, anchor: anchor ?? s.anchor })),
  setPath: path => set({ path }),
  setMode: mode => {
    try {
      localStorage.setItem(DIFF_MODE_KEY, mode);
    } catch {
      // private mode: the choice lasts for this page only
    }
    set({ mode });
  },
}));
