import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { ProjectPresenceState } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeCollabSession, presenceState } from '../../../app/testing/FakeCollabSession.ts';
import type { RemoteCursor } from '../presence/remote-cursors.ts';
import { FollowController } from './controller.ts';
import {
  ABSENT_GRACE_MS, bannerText, ENDED_VISIBLE_MS, followedTab, followReducer, IDLE, presenceOf, scrollMode, type FollowState,
} from './machine.ts';

const ALICE = { id: 1, name: 'Alice', colorIndex: 0 as const };
const BOB = { id: 2, name: '张三', colorIndex: 1 as const };

const bob = (p: Partial<ProjectPresenceState> = {}) => presenceState(BOB, 'tab-b', { fileId: 5, section: { number: '3.2', title: 'Setup', level: 5, line: 40 }, ...p });

describe('follow state machine (ARCH §5.3, DESIGN §2.4)', () => {
  const following = followReducer(IDLE, { type: 'follow', userId: BOB.id, state: bob(), now: 0 });

  it('idle → following; presence says following = userId, not paused', () => {
    expect(following.phase).toBe('following');
    expect(presenceOf(following)).toEqual({ following: BOB.id, followPaused: false });
    expect(bannerText(following)).toBe('正在跟随 张三 · §3.2');
  });

  it('local input pauses: following stays, followPaused = true; the banner click resumes', () => {
    const paused = followReducer(following, { type: 'localInput' });
    expect(paused.phase).toBe('paused');
    expect(presenceOf(paused)).toEqual({ following: BOB.id, followPaused: true });
    expect(bannerText(paused)).toBe('跟随已暂停 · 点此回到 张三');
    expect(followReducer(paused, { type: 'localInput' })).toBe(paused);
    const resumed = followReducer(paused, { type: 'resume' });
    expect(resumed.phase).toBe('following');
  });

  it('while paused, the banner tells when the person moved to another section', () => {
    const paused = followReducer(following, { type: 'localInput' });
    const same = followReducer(paused, { type: 'presence', state: bob({ lastInputAt: 5 }), now: 0 });
    expect(same.moved).toBe(false);
    const moved = followReducer(paused, { type: 'presence', state: bob({ section: { number: '4', title: 'Results', level: 4, line: 90 } }), now: 0 });
    expect(bannerText(moved)).toBe('张三 已移到 §4 · 点此跟上');
  });

  it('a section that becomes known after pausing, in the file the person just opened, is not a move', () => {
    // The person opened another file; their section there is published once that file's outline is parsed.
    const opened = followReducer(following, { type: 'presence', state: bob({ fileId: 12, section: null }), now: 0 });
    const paused = followReducer(opened, { type: 'localInput' });
    const known = followReducer(paused, { type: 'presence', state: bob({ fileId: 12, section: { number: '1', title: 'Chapter', level: 4, line: 1 } }), now: 0 });
    expect(known.moved).toBe(false);
    expect(bannerText(known)).toBe('跟随已暂停 · 点此回到 张三');
    // Moving on from there is.
    const moved = followReducer(known, { type: 'presence', state: bob({ fileId: 12, section: { number: '2', title: 'Next', level: 4, line: 9 } }), now: 0 });
    expect(bannerText(moved)).toBe('张三 已移到 §2 · 点此跟上');
    // And so is switching files, even into a file without a known section.
    const elsewhere = followReducer(paused, { type: 'presence', state: bob({ fileId: 13, section: null }), now: 0 });
    expect(elsewhere.moved).toBe(true);
  });

  it('the person missing from presence for 3 s ends following with "已离开", then idle 3 s later', () => {
    let s: FollowState = followReducer(following, { type: 'presence', state: null, now: 1000 });
    expect(s.phase).toBe('following');
    s = followReducer(s, { type: 'tick', now: 1000 + ABSENT_GRACE_MS - 1 });
    expect(s.phase).toBe('following');
    // Back in time: the grace starts over.
    s = followReducer(s, { type: 'presence', state: bob(), now: 3500 });
    expect(s.missingSince).toBeNull();
    s = followReducer(s, { type: 'presence', state: null, now: 4000 });
    s = followReducer(s, { type: 'tick', now: 4000 + ABSENT_GRACE_MS });
    expect(s.phase).toBe('ended');
    expect(bannerText(s)).toBe('张三 已离开');
    expect(presenceOf(s)).toEqual({ following: null, followPaused: false });
    expect(followReducer(s, { type: 'tick', now: 4000 + ABSENT_GRACE_MS + ENDED_VISIBLE_MS - 1 }).phase).toBe('ended');
    expect(followReducer(s, { type: 'tick', now: 4000 + ABSENT_GRACE_MS + ENDED_VISIBLE_MS })).toBe(IDLE);
  });

  it('following someone who is not in presence starts the 3 s grace at once', () => {
    const absent = followReducer(IDLE, { type: 'follow', userId: 99, state: null, name: 'Ghost', now: 1000 });
    expect(absent).toMatchObject({ phase: 'following', missingSince: 1000 });
    expect(bannerText(absent)).toBe('正在跟随 Ghost');
    expect(followReducer(absent, { type: 'tick', now: 1000 + ABSENT_GRACE_MS - 1 }).phase).toBe('following');
    expect(followReducer(absent, { type: 'tick', now: 1000 + ABSENT_GRACE_MS })).toMatchObject({ phase: 'ended', ended: { reason: 'left' } });
    // Showing up in time cancels it.
    expect(followReducer(absent, { type: 'presence', state: bob(), now: 2000 }).missingSince).toBeNull();
  });

  it('Escape ends following from following and from paused, with no banner', () => {
    for (const from of [following, followReducer(following, { type: 'localInput' })]) {
      const ended = followReducer(from, { type: 'escape', now: 0 });
      expect(ended.phase).toBe('ended');
      expect(bannerText(ended)).toBeNull();
      expect(followReducer(ended, { type: 'tick', now: 0 })).toBe(IDLE);
    }
    expect(followReducer(IDLE, { type: 'escape', now: 0 })).toBe(IDLE);
  });

  it('scrolls to the cursor while the person typed within 300 ms, else follows the viewport', () => {
    expect(scrollMode(1000, 1300)).toBe('cursor');
    expect(scrollMode(1000, 1301)).toBe('viewport');
  });

  it('follows the tab with the latest input', () => {
    const states = new Map([
      [1, presenceState(BOB, 'old', { lastInputAt: 100 })],
      [2, presenceState(BOB, 'new', { lastInputAt: 900 })],
      [3, presenceState(ALICE, 'mine', { lastInputAt: 2000 })],
    ]);
    expect(followedTab(states, BOB.id)?.tabId).toBe('new');
    expect(followedTab(states, 99)).toBeNull();
  });
});

describe('FollowController', () => {
  // The controller reads Date.now(), which the fake timers move along.
  const cleanups: (() => void)[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
  });
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
    vi.useRealTimers();
  });

  function setup(lines = 200, serverOffset?: number) {
    const session = new FakeCollabSession(1, { user: ALICE });
    const doc = Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join('\n');
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc }) });
    let current: number | null = 5;
    const cursors: RemoteCursor[] = [];
    const opened: number[] = [];
    const writes: [number | null, boolean][] = [];
    const states: FollowState[] = [];
    const scrolled = vi.spyOn(view, 'dispatch');
    const controller = new FollowController({
      presence: session.presence,
      currentFileId: () => current,
      openFile: id => {
        opened.push(id);
        current = id;
      },
      view: () => view,
      remoteCursors: () => cursors,
      writeFollow: (f, p) => {
        writes.push([f, p]);
        session.presence.setLocal({ following: f, followPaused: p });
      },
      onState: s => states.push(s),
      ...(serverOffset === undefined ? {} : { serverOffset: () => serverOffset }),
    });
    cleanups.push(() => {
      controller.destroy();
      view.destroy();
      session.destroy();
    });
    return { session, view, controller, cursors, opened, writes, states, scrolled, setCurrent: (id: number | null) => (current = id) };
  }

  it('starts when my presence `following` is set from outside, and writes the paused flag on local input', () => {
    const t = setup();
    t.session.addPeer(BOB, { fileId: 5, lastInputAt: Date.now() - 10_000, viewport: { fromLine: 50, toLine: 80 } });
    t.session.presence.setLocal({ following: BOB.id, followPaused: false });
    expect(t.controller.state.phase).toBe('following');
    t.controller.localInput();
    expect(t.controller.state.phase).toBe('paused');
    expect(t.session.presence.awareness.getLocalState()).toMatchObject({ following: BOB.id, followPaused: true });
    t.controller.bannerClick();
    expect(t.session.presence.awareness.getLocalState()).toMatchObject({ following: BOB.id, followPaused: false });
    // Stopped from outside.
    t.session.presence.setLocal({ following: null });
    expect(t.controller.state.phase).toBe('idle');
  });

  it('opens the file the person is in, and switches again when they do (not while paused)', () => {
    const t = setup();
    const peer = t.session.addPeer(BOB, { fileId: 7 });
    t.controller.follow(BOB.id);
    expect(t.opened).toEqual([7]);
    t.controller.fileOpened();
    peer.setPresence({ fileId: 8 });
    expect(t.opened).toEqual([7, 8]);
    t.controller.localInput();
    peer.setPresence({ fileId: 9 });
    expect(t.opened).toEqual([7, 8]);
    expect(t.controller.state.moved).toBe(true);
  });

  it('centres the cursor of someone typing; otherwise syncs to their viewport', () => {
    const t = setup();
    const peer = t.session.addPeer(BOB, { fileId: 5, lastInputAt: Date.now() - 10_000, viewport: { fromLine: 120, toLine: 160 } });
    t.cursors.push({ clientId: 99, user: { id: BOB.id, name: BOB.name, colorIndex: 1, color: '', colorLight: '' }, tabId: peer.tabId, anchor: 30, head: 30, movedAt: 0 });
    t.controller.follow(BOB.id);
    // Not typing: my viewport goes to theirs (line 120 at the top); no scrollIntoView is dispatched.
    expect(t.scrolled).not.toHaveBeenCalled();
    expect(t.view.scrollDOM.scrollTop).toBe(t.view.lineBlockAt(t.view.state.doc.line(120).from).top);
    // Typing now (their cursor moved this instant): the cursor is centred, at most 10 times a second.
    vi.advanceTimersByTime(200);
    t.cursors[0]!.movedAt = Date.now();
    t.controller.remoteActivity();
    t.controller.remoteActivity();
    vi.advanceTimersByTime(150);
    expect(t.scrolled).toHaveBeenCalledTimes(1);
    const spec = t.scrolled.mock.calls[0]![0] as { effects: { value: { range: { head: number }; y: string } } };
    expect(spec.effects.value).toMatchObject({ range: { head: 30 }, y: 'center' });
  });

  it('reads their lastInputAt in the server clock: a local clock 3 min slow does not make an old input "typing now"', () => {
    // The server is 3 min ahead of this tab; Bob's last input was 10 s ago in the server's time.
    const offset = 180_000;
    const t = setup(200, offset);
    const peer = t.session.addPeer(BOB, { fileId: 5, lastInputAt: Date.now() + offset - 10_000, viewport: { fromLine: 120, toLine: 160 } });
    t.cursors.push({ clientId: 99, user: { id: BOB.id, name: BOB.name, colorIndex: 1, color: '', colorLight: '' }, tabId: peer.tabId, anchor: 30, head: 30, movedAt: 0 });
    t.controller.follow(BOB.id);
    // Viewport sync, not cursor centring.
    expect(t.scrolled).not.toHaveBeenCalled();
    expect(t.view.scrollDOM.scrollTop).toBe(t.view.lineBlockAt(t.view.state.doc.line(120).from).top);
    // An input stamped by the server just now is "typing now".
    vi.advanceTimersByTime(200);
    peer.setPresence({ lastInputAt: Date.now() + offset });
    vi.advanceTimersByTime(150);
    expect(t.scrolled).toHaveBeenCalled();
  });

  it('clicking the avatar of the person I follow while paused (presence followPaused: false) resumes', () => {
    const t = setup();
    t.session.addPeer(BOB, { fileId: 5 });
    // The outline avatars and the top bar write presence directly.
    t.session.presence.setLocal({ following: BOB.id, followPaused: false });
    t.controller.localInput();
    expect(t.controller.state.phase).toBe('paused');
    t.session.presence.setLocal({ following: BOB.id, followPaused: false });
    expect(t.controller.state.phase).toBe('following');
    expect(bannerText(t.controller.state)).toBe('正在跟随 张三');
    expect(t.session.presence.awareness.getLocalState()).toMatchObject({ following: BOB.id, followPaused: false });
    // And the other way round: paused from outside.
    t.session.presence.setLocal({ following: BOB.id, followPaused: true });
    expect(t.controller.state.phase).toBe('paused');
  });

  it('a ?follow= link to someone not in presence ends after 3 s, though presence stays quiet', () => {
    const t = setup();
    t.session.presence.setLocal({ following: 99, followPaused: false });
    expect(t.controller.state.phase).toBe('following');
    vi.advanceTimersByTime(ABSENT_GRACE_MS + 300);
    expect(t.controller.state.phase).toBe('ended');
    expect(t.session.presence.awareness.getLocalState()).toMatchObject({ following: null, followPaused: false });
    vi.advanceTimersByTime(ENDED_VISIBLE_MS + 300);
    expect(t.controller.state.phase).toBe('idle');
  });

  it('ends after the person has been gone for 3 s, and on Escape', () => {
    const t = setup();
    const peer = t.session.addPeer(BOB, { fileId: 5 });
    t.controller.follow(BOB.id);
    peer.leave();
    expect(t.controller.state.phase).toBe('following');
    vi.advanceTimersByTime(ABSENT_GRACE_MS + 300);
    expect(t.controller.state.phase).toBe('ended');
    expect(bannerText(t.controller.state)).toBe('张三 已离开');
    expect(t.session.presence.awareness.getLocalState()).toMatchObject({ following: null, followPaused: false });
    vi.advanceTimersByTime(ENDED_VISIBLE_MS + 300);
    expect(t.controller.state.phase).toBe('idle');

    t.session.addPeer(BOB, { fileId: 5 });
    t.controller.follow(BOB.id);
    expect(t.controller.escape()).toBe(true);
    expect(t.controller.state.phase).toBe('idle');
    expect(t.controller.escape()).toBe(false);
  });
});
