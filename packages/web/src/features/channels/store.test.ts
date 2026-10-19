// The right column's open state (DESIGN §2.3 右栏): docked and open by default from 1440 px unless the user
// closed it there; below, an overlay that only opens on demand. Crossing the breakpoint re-applies the default.
// Drafts and hidden pins belong to the signed-in user (a shared machine must not hand one user's unsent
// draft to the next).

import { afterEach, describe, expect, test } from 'vitest';
import { resetSessionForTests, useSession } from '../../app/stores/session.ts';
import { me } from '../../app/testing/fixtures.ts';
import { dropUnscopedDrafts, hiddenPin, hidePin, readDraft, useChannelsStore, writeDraft } from './store.ts';

type HappyWindow = Window & { happyDOM: { setViewport(v: { width: number; height: number }): void } };
const setWidth = (width: number) => (window as unknown as HappyWindow).happyDOM.setViewport({ width, height: 900 });
const flush = () => new Promise(r => setTimeout(r, 0));

afterEach(() => {
  localStorage.clear();
  setWidth(1024);
  resetSessionForTests();
});

describe('right column and the viewport', () => {
  test('wide: open; narrow: closed; back to wide: open again', async () => {
    setWidth(1500);
    await flush();
    expect(useChannelsStore.getState().rightOpen).toBe(true);
    setWidth(1100);
    await flush();
    expect(useChannelsStore.getState().rightOpen).toBe(false);
    setWidth(1600);
    await flush();
    expect(useChannelsStore.getState().rightOpen).toBe(true);
  });

  test('closing the docked column is remembered; closing an overlay is not', async () => {
    setWidth(1500);
    await flush();
    useChannelsStore.getState().toggleRight('info');               // close it where it docks
    expect(useChannelsStore.getState().rightOpen).toBe(false);
    setWidth(1100);
    await flush();
    useChannelsStore.getState().toggleRight('info');               // open, then close the overlay
    useChannelsStore.getState().toggleRight('info');
    setWidth(1500);
    await flush();
    expect(useChannelsStore.getState().rightOpen).toBe(false);     // still the user's choice for the wide layout
    useChannelsStore.getState().toggleRight('info');
    setWidth(1100);
    await flush();
    setWidth(1500);
    await flush();
    expect(useChannelsStore.getState().rightOpen).toBe(true);
  });

  test('search requests open the panel; closing it returns to the default', async () => {
    setWidth(1100);
    await flush();
    const before = useChannelsStore.getState().searchRequest.seq;
    useChannelsStore.getState().openSearch('all');
    const s = useChannelsStore.getState();
    expect([s.rightOpen, s.rightMode, s.searchRequest]).toEqual([true, 'search', { scope: 'all', seq: before + 1 }]);
    s.closeSearch();
    expect([useChannelsStore.getState().rightOpen, useChannelsStore.getState().rightMode]).toEqual([false, 'info']);
  });
});

describe('drafts and hidden pins', () => {
  test('are kept per user: the next user on the machine sees none of them; nothing while signed out', () => {
    useSession.setState({ me: me(1) });
    writeDraft('t:5', '还没发出去的回复');
    hidePin(5, 77);
    expect(readDraft('t:5')).toBe('还没发出去的回复');
    expect(hiddenPin(5)).toBe(77);

    useSession.setState({ me: me(2, 'Bob') });
    expect(readDraft('t:5')).toBe('');
    expect(hiddenPin(5)).toBeNull();

    useSession.setState({ me: null });
    expect(readDraft('t:5')).toBe('');
    writeDraft('t:5', 'x');
    expect(Object.keys(localStorage).filter(k => k.startsWith('lt.draft.'))).toEqual(['lt.draft.1.t:5']);

    useSession.setState({ me: me(1) });
    expect(readDraft('t:5')).toBe('还没发出去的回复');
  });

  test('keys from before drafts were per user are dropped; scoped ones and other settings stay', () => {
    localStorage.setItem('lt.draft.t:5', 'whose?');
    localStorage.setItem('lt.draft.q:7', 'whose?');
    localStorage.setItem('lt.pinHidden.5', '9');
    localStorage.setItem('lt.draft.1.t:5', 'mine');
    localStorage.setItem('lt.pinHidden.1.5', '9');
    localStorage.setItem('lt.shell.collapsed', '1');
    dropUnscopedDrafts();
    expect(Object.keys(localStorage).sort()).toEqual(['lt.draft.1.t:5', 'lt.pinHidden.1.5', 'lt.shell.collapsed']);
  });
});
