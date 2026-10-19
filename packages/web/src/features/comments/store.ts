// Short-lived UI state of the comments feature (ARCH §8.3: "选中的线程、游离分组的折叠状态"). One store for
// the workspace: the review column of every open editor and the rail list read it. Only the panel's open /
// closed choice outlives a reload — per paper (localStorage, like Overleaf's ui.reviewPanelOpen.<projectId>).
//
// An open panel shows only on files that have comments (or a draft): switching to a file without any
// leaves the editor its full width, instead of a 230 px column saying "这个文件里还没有批注". The panel
// opened by hand on such a file (Mod+J) shows there, empty.

import { create } from 'zustand';
import type { ReviewScope } from './local-types.ts';

/** localStorage key of the panel's open state for one paper. */
export const panelOpenKey = (projectId: number) => `lt.comments.panel.${projectId}`;

/**
 * A request to show a thread's card: `opened` once the editor of the thread's file has been asked to open
 * (by whichever editor handled it first); `quiet` skips the "原文已不在" notice (the rail list shows the
 * detached state itself).
 */
export interface PendingFocus { projectId: number; threadId: number; opened: boolean; quiet?: boolean }

export interface CommentsState {
  /** The paper whose panel state `panelOpen` is. */
  projectId: number | null;
  /** The 230 px review column in the editor; closed = the 24 px strip (when there are comments). */
  panelOpen: boolean;
  /** The file the panel was last opened on by hand (it shows there even without comments). */
  openedOnFile: number | null;
  scope: ReviewScope;
  /** The card the user picked (click, rail list, ?thread=); it is the active card while it exists. */
  selectedThreadId: number | null;
  detachedCollapsed: boolean;
  resolvedOpen: boolean;
  /** A ?thread= link or a rail-list click waiting for its editor and threads (dropped on leaving the paper). */
  pendingFocus: PendingFocus | null;
  /** The editor of a paper is up: its own remembered panel state applies. */
  enterProject(projectId: number): void;
  /** `onFile`: opened by hand on that file (shown there even when it has no comments). */
  setPanelOpen(open: boolean, onFile?: number): void;
  togglePanel(onFile?: number): void;
  setScope(scope: ReviewScope): void;
  select(threadId: number | null): void;
  setDetachedCollapsed(collapsed: boolean): void;
  setResolvedOpen(open: boolean): void;
  setPendingFocus(p: PendingFocus | null): void;
}

function readPanelOpen(projectId: number): boolean {
  try {
    return localStorage.getItem(panelOpenKey(projectId)) === '1';
  } catch {
    return false;
  }
}

function writePanelOpen(projectId: number | null, open: boolean): void {
  if (projectId === null) return;
  try {
    localStorage.setItem(panelOpenKey(projectId), open ? '1' : '0');
  } catch {
    // Private mode or storage disabled: the choice just does not survive a reload.
  }
}

export const useComments = create<CommentsState>()((set, get) => ({
  projectId: null,
  panelOpen: false,
  openedOnFile: null,
  scope: 'file',
  selectedThreadId: null,
  detachedCollapsed: false,
  resolvedOpen: false,
  pendingFocus: null,
  enterProject(projectId) {
    if (get().projectId === projectId) return;
    set({ projectId, panelOpen: readPanelOpen(projectId), openedOnFile: null });
  },
  setPanelOpen(open, onFile) {
    const openedOnFile = open && onFile !== undefined ? onFile : get().openedOnFile;
    if (get().panelOpen === open && get().openedOnFile === openedOnFile) return;
    if (get().panelOpen !== open) writePanelOpen(get().projectId, open);
    set({ panelOpen: open, openedOnFile: open ? openedOnFile : null });
  },
  togglePanel(onFile) {
    get().setPanelOpen(!get().panelOpen, onFile);
  },
  setScope: scope => set({ scope }),
  select: selectedThreadId => set({ selectedThreadId }),
  setDetachedCollapsed: detachedCollapsed => set({ detachedCollapsed }),
  setResolvedOpen: resolvedOpen => set({ resolvedOpen }),
  setPendingFocus: pendingFocus => set({ pendingFocus }),
}));

/** Test helper: back to the initial state (the remembered panel states included). */
export function resetCommentsStoreForTests(): void {
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith('lt.comments.panel.')) localStorage.removeItem(key);
  } catch {
    // no storage
  }
  useComments.setState({
    projectId: null, panelOpen: false, openedOnFile: null, scope: 'file', selectedThreadId: null, detachedCollapsed: false,
    resolvedOpen: false, pendingFocus: null,
  });
}
