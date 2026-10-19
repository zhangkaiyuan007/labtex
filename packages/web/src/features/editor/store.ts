// The editor feature's zustand store (ARCH §8.3: "当前文件的 outline、跟随状态"), shared by EditorPane
// and OutlinePanel of the open workspace. Other features never read it (ARCH §8.3): they use the EditorBus.
// One workspace at a time: EditorPane resets it when the project changes.

import { create } from 'zustand';
import type { OutlineItem } from '../../app/contracts.ts';
import { IDLE, type FollowState } from './follow/machine.ts';
import type { GoneNotice } from './local-types.ts';

export interface OutlineSnapshot {
  fileId: number;
  items: readonly OutlineItem[];
  /** The parser had not reached the end yet: the outline may be incomplete (⚠ in the header). */
  partial: boolean;
  /** Not extracted yet (the file was just opened): the panel shows an empty body, without "no headings". */
  pending?: boolean;
}

export interface EditorStoreState {
  projectId: number | null;
  /** File tabs, in order. */
  openFiles: readonly number[];
  currentFileId: number | null;
  /** Files shown from the local copy whose server state has not merged yet (tab spinner, DESIGN §2.4). */
  syncing: ReadonlySet<number>;
  /** Outline of the current file; null for files that have none (not LaTeX, or none open). */
  outline: OutlineSnapshot | null;
  /** Index in outline.items of the heading the cursor is in, or -1. */
  currentHeading: number;
  follow: FollowState;
  /** The word count dialog is open for this file. */
  wordCountFileId: number | null;
  /** The file that was on screen was deleted by someone: the pane says so instead of showing a file. */
  gone: GoneNotice | null;

  reset(projectId: number | null): void;
  setTabs(openFiles: readonly number[], currentFileId: number | null): void;
  setSyncing(fileId: number, syncing: boolean): void;
  setOutline(outline: OutlineSnapshot | null): void;
  setCurrentHeading(index: number): void;
  setFollow(follow: FollowState): void;
  openWordCount(fileId: number | null): void;
  setGone(gone: GoneNotice | null): void;
}

const initial = {
  projectId: null,
  openFiles: [] as readonly number[],
  currentFileId: null,
  syncing: new Set<number>() as ReadonlySet<number>,
  outline: null,
  currentHeading: -1,
  follow: IDLE,
  wordCountFileId: null,
  gone: null,
};

export const useEditorStore = create<EditorStoreState>()(set => ({
  ...initial,
  reset: projectId => set({ ...initial, projectId, syncing: new Set() }),
  setTabs: (openFiles, currentFileId) => set({ openFiles, currentFileId }),
  setSyncing: (fileId, syncing) =>
    set(s => {
      if (s.syncing.has(fileId) === syncing) return {};
      const next = new Set(s.syncing);
      if (syncing) next.add(fileId);
      else next.delete(fileId);
      return { syncing: next };
    }),
  setOutline: outline => set({ outline }),
  setCurrentHeading: currentHeading => set(s => (s.currentHeading === currentHeading ? {} : { currentHeading })),
  setFollow: follow => set({ follow }),
  openWordCount: wordCountFileId => set({ wordCountFileId }),
  setGone: gone => set(s => (s.gone === gone ? {} : { gone })),
}));
