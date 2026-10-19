// Short-lived shared state of the channels feature (ARCH §8.3 features/channels/store.ts): who is typing,
// the shell's layout choices, the topic the "全部" composer posts to, quotes handed over from the editor.
// Server data lives in the query cache, not here. Drafts are per user and topic in localStorage (DESIGN
// §4.9: a local convenience, not synced).

import { TYPING_TTL_MS } from '@labtex/shared';
import { create } from 'zustand';
import { draftKeyPrefix } from '../../app/browser-keys.ts';
import { useSession } from '../../app/stores/session.ts';
import type { QuoteInput } from './local-types.ts';

export type FolderTab = 'all' | 'unread' | 'mentions';

interface ChannelsState {
  /** topicId → userId → expiry time (§8.8: an indicator lasts TYPING_TTL_MS after the last event). */
  typing: Readonly<Record<number, Readonly<Record<number, number>>>>;
  /** Left column collapsed to the 64px rail by the user (DESIGN §2.2 state ③). */
  collapsed: boolean;
  /** Below 1200 px the rail's expand button opens the full column as an overlay drawer. */
  drawerOpen: boolean;
  /** The right column (DESIGN §2.3): open, what it shows, and the channel context's tab. */
  rightOpen: boolean;
  rightMode: 'info' | 'search';
  rightTab: 'papers' | 'members' | 'files';
  /**
   * The last Mod+F / Mod+Shift+F (DESIGN §6.3): `here` searches the current topic or channel, `all` everything
   * readable. `seq` grows on every press, so an open search panel takes the scope and the focus again.
   */
  searchRequest: { scope: 'here' | 'all'; seq: number };
  /** The ⌘K quick switcher (DESIGN §4.15). */
  switcherOpen: boolean;
  folder: FolderTab;
  /** channelId → the topic the "全部" composer posts to (DESIGN §2.3 "发到 › …"). */
  postTarget: Readonly<Record<number, number>>;
  /** projectId → a quote waiting for the discussion column's composer ("发到频道…", DESIGN §2.5). */
  pendingQuote: Readonly<Record<number, QuoteInput>>;
  /** projectId → how many discussion columns of that paper are on screen (decides column vs dialog). */
  chatColumns: Readonly<Record<number, number>>;

  addTyping(topicId: number, userId: number, now?: number): void;
  clearTyping(topicId: number, userId: number): void;
  setCollapsed(v: boolean): void;
  setDrawerOpen(v: boolean): void;
  setRightOpen(v: boolean): void;
  /** Opens the right column on the info or search content (a second press of the same button closes it). */
  toggleRight(mode: ChannelsState['rightMode']): void;
  setRightTab(t: ChannelsState['rightTab']): void;
  /** Shows the search panel in the right column (Mod+F: `here`, Mod+Shift+F: `all`) and focuses its field. */
  openSearch(scope: 'here' | 'all'): void;
  /** Leaves the search panel for the column's default (docked info where it fits, else nothing). */
  closeSearch(): void;
  setSwitcherOpen(v: boolean): void;
  setFolder(f: FolderTab): void;
  setPostTarget(channelId: number, topicId: number): void;
  setPendingQuote(projectId: number, q: QuoteInput | null): void;
  mountChatColumn(projectId: number): () => void;
}

const COLLAPSED_KEY = 'lt.shell.collapsed';
/** The info column was closed by the user (it starts open where it fits, ≥ 1440 px). */
const RIGHT_KEY = 'lt.shell.rightClosed';

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string, v: boolean): void {
  try {
    if (v) localStorage.setItem(key, '1');
    else localStorage.removeItem(key);
  } catch {
    // storage blocked: the choice lasts for this page only
  }
}

/** Where the right column docks beside the timeline (DESIGN §2.3); below it is an overlay opened on demand. */
const RIGHT_DOCK_QUERY = '(min-width: 1440px)';

function rightDocks(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(RIGHT_DOCK_QUERY).matches;
}

/** Open by default where it docks, unless the user closed it there; never open by itself as an overlay. */
function readRightOpen(): boolean {
  return rightDocks() && !readFlag(RIGHT_KEY);
}

const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const useChannelsStore = create<ChannelsState>()((set, get) => ({
  typing: {},
  collapsed: readFlag(COLLAPSED_KEY),
  drawerOpen: false,
  rightOpen: readRightOpen(),
  rightMode: 'info',
  rightTab: 'papers',
  searchRequest: { scope: 'here', seq: 0 },
  switcherOpen: false,
  folder: 'all',
  postTarget: {},
  pendingQuote: {},
  chatColumns: {},

  addTyping(topicId, userId, now = Date.now()) {
    set(s => ({ typing: { ...s.typing, [topicId]: { ...s.typing[topicId], [userId]: now + TYPING_TTL_MS } } }));
    const key = `${topicId}:${userId}`;
    clearTimeout(typingTimers.get(key));
    typingTimers.set(key, setTimeout(() => get().clearTyping(topicId, userId), TYPING_TTL_MS));
  },
  clearTyping(topicId, userId) {
    typingTimers.delete(`${topicId}:${userId}`);
    set(s => {
      const users = s.typing[topicId];
      if (!users || !(userId in users)) return {};
      const { [userId]: _gone, ...rest } = users;
      return { typing: { ...s.typing, [topicId]: rest } };
    });
  },
  setCollapsed(v) {
    writeFlag(COLLAPSED_KEY, v);
    set({ collapsed: v });
  },
  setDrawerOpen: v => set({ drawerOpen: v }),
  setRightOpen: v => set({ rightOpen: v }),
  toggleRight: mode => {
    const s = get();
    const open = !(s.rightOpen && s.rightMode === mode);
    // Only the docked column remembers being closed; closing an overlay says nothing about the wide layout.
    if (mode === 'info' && rightDocks()) writeFlag(RIGHT_KEY, !open);
    set({ rightOpen: open, rightMode: mode });
  },
  setRightTab: t => set({ rightTab: t, rightOpen: true, rightMode: 'info' }),
  openSearch: scope => set(s => ({ rightOpen: true, rightMode: 'search', searchRequest: { scope, seq: s.searchRequest.seq + 1 } })),
  closeSearch: () => set({ rightOpen: readRightOpen(), rightMode: 'info' }),
  setSwitcherOpen: v => set({ switcherOpen: v }),
  setFolder: f => set({ folder: f }),
  setPostTarget: (channelId, topicId) => set(s => ({ postTarget: { ...s.postTarget, [channelId]: topicId } })),
  setPendingQuote: (projectId, q) =>
    set(s => {
      const { [projectId]: _old, ...rest } = s.pendingQuote;
      return { pendingQuote: q ? { ...rest, [projectId]: q } : rest };
    }),
  mountChatColumn(projectId) {
    set(s => ({ chatColumns: { ...s.chatColumns, [projectId]: (s.chatColumns[projectId] ?? 0) + 1 } }));
    return () => set(s => ({ chatColumns: { ...s.chatColumns, [projectId]: Math.max(0, (s.chatColumns[projectId] ?? 1) - 1) } }));
  },
}));

// Crossing 1440 px re-applies the default: an open overlay must not turn into a docked column the user did not
// ask for, and a docked column must not stay behind as an overlay with a scrim over the timeline.
if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  window.matchMedia(RIGHT_DOCK_QUERY).addEventListener?.('change', () => {
    useChannelsStore.setState({ rightOpen: readRightOpen(), rightMode: 'info' });
  });
}

/** Ids of the people typing in a topic right now (the store drops them TYPING_TTL_MS after their last event). */
export function useTypingUsers(topicId: number | null): number[] {
  const users = useChannelsStore(s => (topicId === null ? undefined : s.typing[topicId]));
  return users ? Object.keys(users).map(Number) : [];
}

// ---------------------------------------------------------------------------------------------------
// Drafts and dismissed pins (localStorage)
// ---------------------------------------------------------------------------------------------------

/**
 * Drafts are per topic (`t:<id>`), per channel for the "全部" view's composer (`c:<id>`), and per paper for
 * the "发到频道" dialog (`q:<projectId>`).
 */
export type DraftKey = `t:${number}` | `c:${number}` | `q:${number}`;

// Both kinds of key carry the signed-in user's id: on a shared machine the next person to sign in must
// not find (and send) the previous one's unsent draft. Nothing is read or written while signed out.
// An explicit sign-out deletes the user's drafts (app/browser-keys.ts draftKeyPrefix); hidden pins stay.
const DRAFT_PREFIX = 'lt.draft.';
const PIN_PREFIX = 'lt.pinHidden.';
const me = (): number | null => useSession.getState().me?.id ?? null;
const draftStorageKey = (userId: number, key: DraftKey) => `${draftKeyPrefix(userId)}${key}`;
const pinKey = (userId: number, topicId: number) => `${PIN_PREFIX}${userId}.${topicId}`;

/**
 * Drops the keys of the first version, which had no user in them (`lt.draft.t:5`, `lt.pinHidden.5`):
 * whose they were is unknown, so they cannot be shown to anyone. Runs once when the feature loads.
 */
export function dropUnscopedDrafts(storage: Storage = localStorage): void {
  try {
    const old: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k === null) continue;
      if ((k.startsWith(DRAFT_PREFIX) && /^[tcq]:/.test(k.slice(DRAFT_PREFIX.length)))
        || (k.startsWith(PIN_PREFIX) && /^\d+$/.test(k.slice(PIN_PREFIX.length)))) old.push(k);
    }
    for (const k of old) storage.removeItem(k);
  } catch {
    // storage blocked: there is nothing to clean either
  }
}

export function readDraft(key: DraftKey): string {
  const user = me();
  if (user === null) return '';
  try {
    return localStorage.getItem(draftStorageKey(user, key)) ?? '';
  } catch {
    return '';
  }
}

export function writeDraft(key: DraftKey, text: string): void {
  const user = me();
  if (user === null) return;
  try {
    if (text.trim() === '') localStorage.removeItem(draftStorageKey(user, key));
    else localStorage.setItem(draftStorageKey(user, key), text);
  } catch {
    // storage blocked or full: the draft just is not kept
  }
}

/** The pinned message the user hid with ✕; a different pinned message shows again (DESIGN §2.3). */
export function hiddenPin(topicId: number): number | null {
  const user = me();
  if (user === null) return null;
  try {
    const v = Number(localStorage.getItem(pinKey(user, topicId)));
    return Number.isSafeInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

export function hidePin(topicId: number, messageId: number): void {
  const user = me();
  if (user === null) return;
  try {
    localStorage.setItem(pinKey(user, topicId), String(messageId));
  } catch {
    // ignore
  }
}
