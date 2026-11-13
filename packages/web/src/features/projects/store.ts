// The projects feature's zustand store (ARCH §8.3: "打开的文件标签、当前文件、面板尺寸"). The open file tabs
// and the current file live in the editor (WP7's EditorPane owns its tab row); this store holds the
// workspace frame around it, per paper, remembered in localStorage (DESIGN §2.4: rail tab and open state,
// discussion column open, layout), and the commands the menubar and the rail send to the panels.
// Panel sizes are remembered by react-resizable-panels itself (useDefaultLayout, `lt.ws.<id>.*`).

import { create } from 'zustand';

export type RailTab = 'files' | 'search' | 'comments';
export type WorkspaceLayout = 'split' | 'editor' | 'pdf';
/** 600–899: editor and PDF take turns (DESIGN §2.4 窄屏下的工作区). */
export type NarrowPane = 'editor' | 'pdf';

/** Commands for the panels (menubar items, rail buttons, the title menu). */
export type WorkspaceCommand =
  | 'new-file' | 'new-folder' | 'upload' | 'settings' | 'share' | 'presence' | 'search' | 'shortcuts' | 'git';

export interface WorkspacePrefs {
  railTab: RailTab;
  railOpen: boolean;
  /** null: not chosen yet, the breakpoint decides (DESIGN §2.4: collapsed by default below 1600 with the PDF open). */
  chatOpen: boolean | null;
  layout: WorkspaceLayout;
}

export const DEFAULT_PREFS: WorkspacePrefs = { railTab: 'files', railOpen: true, chatOpen: null, layout: 'split' };

export const prefsKey = (projectId: number) => `lt.ws.${projectId}`;

function readPrefs(projectId: number): WorkspacePrefs {
  try {
    const raw = localStorage.getItem(prefsKey(projectId));
    if (!raw) return DEFAULT_PREFS;
    const v = JSON.parse(raw) as Partial<WorkspacePrefs>;
    return {
      railTab: v.railTab === 'search' || v.railTab === 'comments' ? v.railTab : 'files',
      railOpen: typeof v.railOpen === 'boolean' ? v.railOpen : true,
      chatOpen: typeof v.chatOpen === 'boolean' ? v.chatOpen : null,
      layout: v.layout === 'editor' || v.layout === 'pdf' ? v.layout : 'split',
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function writePrefs(projectId: number, p: WorkspacePrefs): void {
  try {
    localStorage.setItem(prefsKey(projectId), JSON.stringify(p));
  } catch {
    // storage full or blocked: the layout is just not remembered
  }
}

export interface WorkspaceState {
  projectId: number | null;
  prefs: WorkspacePrefs;
  narrowPane: NarrowPane;
  /** The latest command; `seq` makes a repeated one distinct. */
  command: { name: WorkspaceCommand; seq: number } | null;
  /** The file the user picked before the editor chunk was there (EditorBus not created yet). */
  pendingOpen: number | null;

  enter(projectId: number): void;
  setPrefs(p: Partial<WorkspacePrefs>): void;
  /** A rail tab: the selected one again toggles the panel (DESIGN §2.4 工作区 rail). */
  selectRailTab(tab: RailTab): void;
  setNarrowPane(p: NarrowPane): void;
  send(name: WorkspaceCommand): void;
  setPendingOpen(fileId: number | null): void;
}

export const useWorkspace = create<WorkspaceState>()((set, get) => ({
  projectId: null,
  prefs: DEFAULT_PREFS,
  narrowPane: 'editor',
  command: null,
  pendingOpen: null,

  enter: projectId => {
    if (get().projectId === projectId) return;
    set({ projectId, prefs: readPrefs(projectId), narrowPane: 'editor', command: null, pendingOpen: null });
  },
  setPrefs: p => {
    const { projectId, prefs } = get();
    const next = { ...prefs, ...p };
    set({ prefs: next });
    if (projectId !== null) writePrefs(projectId, next);
  },
  selectRailTab: tab => {
    const { prefs } = get();
    get().setPrefs(prefs.railTab === tab ? { railOpen: !prefs.railOpen } : { railTab: tab, railOpen: true });
  },
  setNarrowPane: narrowPane => set({ narrowPane }),
  send: name => set(s => ({ command: { name, seq: (s.command?.seq ?? 0) + 1 } })),
  setPendingOpen: pendingOpen => set({ pendingOpen }),
}));
