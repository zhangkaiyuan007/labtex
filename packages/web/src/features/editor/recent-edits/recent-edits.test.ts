import { ChangeSet, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { RecentEdit } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { yCollab } from 'y-codemirror.next';
import * as Y from 'yjs';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { BURST_PAUSE_MS, BurstRecorder, nextTierChange, recentTier, type Burst } from './bursts.ts';
import { appendRecentEdit, RECENT_MAX, recordRecentEdits, showRecentEdits } from './extension.ts';

const ALICE = { id: 1, name: 'Alice', colorIndex: 0 as const };
const BOB = { id: 2, name: 'Bob', colorIndex: 1 as const };

const insert = (len: number, at: number, text: string) => ChangeSet.of({ from: at, insert: text }, len);

describe('input bursts (ARCH §5.3: a pause over 2 s or a cursor jump ends one)', () => {
  it('merges continuous typing into one burst', () => {
    const out: Burst[] = [];
    const r = new BurstRecorder(b => out.push(b));
    let len = 10;
    for (let i = 0; i < 5; i++) {
      r.local(insert(len, 3 + i, 'x'), 1000 + i * 500);
      len++;
    }
    r.flush();
    expect(out).toEqual([{ from: 3, to: 8, startedAt: 1000, lastAt: 3000 }]);
  });

  it('splits on a pause longer than 2 s', () => {
    const out: Burst[] = [];
    const r = new BurstRecorder(b => out.push(b));
    r.local(insert(10, 0, 'ab'), 0);
    r.local(insert(12, 2, 'c'), BURST_PAUSE_MS);         // exactly 2 s: same burst
    r.local(insert(13, 3, 'd'), 2 * BURST_PAUSE_MS + 1);  // over 2 s after the last: a new one
    r.flush();
    expect(out.map(b => [b.from, b.to])).toEqual([[0, 3], [3, 4]]);
  });

  it('ends the burst when the timer finds the pause, and when the cursor jumps away', () => {
    const out: Burst[] = [];
    const r = new BurstRecorder(b => out.push(b));
    r.local(insert(10, 5, 'abc'), 0);
    expect(r.tick(1000)).toBe(BURST_PAUSE_MS + 1);
    expect(r.tick(BURST_PAUSE_MS + 1)).toBeNull();
    expect(out).toHaveLength(1);
    r.local(insert(13, 0, 'z'), 10_000);
    r.cursor(1, 10_001);   // still at its end: open
    expect(out).toHaveLength(1);
    r.cursor(9, 10_002);   // jumped away
    expect(out).toHaveLength(2);
  });

  it('moves with other people\'s edits; deleting alone does not start a burst', () => {
    const out: Burst[] = [];
    const r = new BurstRecorder(b => out.push(b));
    r.local(ChangeSet.of({ from: 2, to: 4 }, 10), 0);
    expect(r.current).toBeNull();
    r.local(insert(8, 4, 'hey'), 0);
    r.remote(insert(11, 0, '12'));
    expect(r.current).toMatchObject({ from: 6, to: 9 });
    r.flush();
    expect(out[0]).toMatchObject({ from: 6, to: 9 });
  });
});

describe('opacity tiers (ARCH §5.3)', () => {
  const N = 600_000;
  it('is 1 in [0, N/3), 2 in [N/3, 2N/3), 3 in [2N/3, N), gone at N', () => {
    expect(recentTier(0, N)).toBe(1);
    expect(recentTier(N / 3 - 1, N)).toBe(1);
    expect(recentTier(N / 3, N)).toBe(2);
    expect(recentTier((2 * N) / 3, N)).toBe(3);
    expect(recentTier(N - 1, N)).toBe(3);
    expect(recentTier(N, N)).toBeNull();
    expect(recentTier(-5, N)).toBe(1);   // clock skew between clients
  });

  it('redraws only at tier boundaries', () => {
    expect(nextTierChange(0, 1, N)).toBe(N / 3);
    expect(nextTierChange(0, N / 3, N)).toBe((2 * N) / 3);
    expect(nextTierChange(0, N - 1, N)).toBe(N);
    expect(nextTierChange(0, N, N)).toBeNull();
  });
});

describe('Y.Array("recent")', () => {
  it('stores from with assoc 0 and to with assoc -1, and trims my oldest entries beyond 500', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, 'hello world');
    const recent = doc.getArray<RecentEdit>('recent');
    recent.push([{ u: 9, from: { assoc: 0 }, to: { assoc: -1 }, at: 1 }]);
    for (let i = 0; i < RECENT_MAX + 3; i++) appendRecentEdit(recent, text, 1, { from: 0, to: 5, lastAt: i });
    expect(recent.length).toBe(RECENT_MAX);
    expect(recent.get(0).u).toBe(9);                     // others' entries are not mine to delete
    expect(recent.toArray().filter(e => e.u === 1)[0]!.at).toBe(4);
    const last = recent.get(recent.length - 1);
    expect(last.from.assoc).toBe(0);
    expect(last.to.assoc).toBe(-1);
    // Text typed right after the range stays outside it (assoc −1 on `to`).
    text.insert(5, '!!');
    const pos = (r: typeof last.from) => Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(r), doc)!.index;
    expect([pos(last.from), pos(last.to)]).toEqual([0, 5]);
  });
});

describe('Y.Array("recent") with a malformed entry', () => {
  it('trims my oldest entries past it', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, 'hello');
    const recent = doc.getArray<RecentEdit>('recent');
    (recent as Y.Array<unknown>).push([null]);
    for (let i = 0; i < RECENT_MAX; i++) appendRecentEdit(recent, text, 1, { from: 0, to: 5, lastAt: i });
    expect(recent.length).toBe(RECENT_MAX);
    expect(recent.get(0)).toBeNull();
    expect(recent.get(1).at).toBe(1);
  });
});

describe('the editor extensions', () => {
  let now = 0;
  const views: EditorView[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    now = 1_000_000;
  });
  afterEach(() => {
    for (const v of views.splice(0)) v.destroy();
    vi.useRealTimers();
  });

  function editor(session: FakeCollabSession, ext: (text: Y.Text, recent: Y.Array<RecentEdit>) => unknown) {
    const doc = session.doc(1);
    const text = doc.getText('content');
    const recent = doc.getArray<RecentEdit>('recent');
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: text.toString(), extensions: [yCollab(text, null, { undoManager: false }), ext(text, recent) as never] }),
    });
    views.push(view);
    return { view, text, recent };
  }

  const marks = (view: EditorView) =>
    [...view.contentDOM.querySelectorAll<HTMLElement>('.lt-recent')].map(el => [el.textContent, el.dataset.ucolor, el.dataset.tier]);

  it('records my typing as a burst, not edits arriving from others', () => {
    const session = new FakeCollabSession(1, { user: ALICE, files: { 1: 'abc' } });
    const { view, recent } = editor(session, (text, recent) => recordRecentEdits({ text, recent, userId: ALICE.id, now: () => now }));
    view.dispatch({ changes: { from: 3, insert: ' de' }, selection: { anchor: 6 }, userEvent: 'input.type' });
    now += 500;
    view.dispatch({ changes: { from: 6, insert: 'f' }, selection: { anchor: 7 }, userEvent: 'input.type' });
    const bob = session.addPeer(BOB);
    bob.file(1).text.insert(0, 'XX');   // a remote edit: moves the burst, is not mine
    expect(recent.length).toBe(0);
    now += BURST_PAUSE_MS + 1;
    vi.advanceTimersByTime(BURST_PAUSE_MS + 1);
    expect(recent.length).toBe(1);
    const e = recent.get(0);
    expect(e.u).toBe(ALICE.id);
    const doc = session.doc(1);
    const at = (r: typeof e.from) => Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(r), doc)!.index;
    expect(doc.getText('content').toString().slice(at(e.from), at(e.to))).toBe(' def');
    session.destroy();
  });

  it('marks other people\'s recent insertions in their colour and tier, never mine', async () => {
    const session = new FakeCollabSession(1, { user: ALICE, files: { 1: 'one two three four' } });
    const windowMs = 600_000;
    const colors: Record<number, 0 | 1> = { 1: 0, 2: 1 };
    const { view, text, recent } = editor(session, (text, recent) =>
      showRecentEdits({ text, recent, selfUserId: ALICE.id, windowMs, colorOf: u => colors[u] ?? null, now: () => now }));
    appendRecentEdit(recent, text, BOB.id, { from: 4, to: 7, lastAt: now });           // "two"
    appendRecentEdit(recent, text, ALICE.id, { from: 8, to: 13, lastAt: now });        // "three": mine
    await Promise.resolve();
    expect(marks(view)).toEqual([['two', '1', '1']]);
    now += windowMs / 3;
    vi.advanceTimersByTime(windowMs / 3 + 10);
    expect(marks(view)).toEqual([['two', '1', '2']]);
    now += windowMs / 3;
    vi.advanceTimersByTime(windowMs / 3 + 10);
    expect(marks(view)).toEqual([['two', '1', '3']]);
    now += windowMs / 3;
    vi.advanceTimersByTime(windowMs / 3 + 10);
    expect(marks(view)).toEqual([]);
    session.destroy();
  });

  it('skips malformed entries (any writer of the file can put them there), already present or arriving', async () => {
    const session = new FakeCollabSession(1, { user: ALICE, files: { 1: 'one two three' } });
    const doc = session.doc(1);
    const junk = [null, 'x', { u: BOB.id, at: now, from: null, to: null }, { u: BOB.id, at: now, from: {}, to: {} }, { u: BOB.id }];
    (doc.getArray('recent') as Y.Array<unknown>).push(junk);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { view, text, recent } = editor(session, (text, recent) =>
        showRecentEdits({ text, recent, selfUserId: ALICE.id, windowMs: 600_000, colorOf: () => 1, now: () => now }));
      (recent as Y.Array<unknown>).push([{ u: BOB.id, at: now, from: { item: { client: 'x', clock: 0 } }, to: null }]);
      appendRecentEdit(recent, text, BOB.id, { from: 4, to: 7, lastAt: now });
      await Promise.resolve();
      expect(errors).not.toHaveBeenCalled();
      expect(marks(view).map(m => m[0])).toEqual(['two']);
    } finally {
      errors.mockRestore();
      session.destroy();
    }
  });

  it('keeps a mark on its text while the document changes around it', async () => {
    const session = new FakeCollabSession(1, { user: ALICE, files: { 1: 'one two three' } });
    const { view, text, recent } = editor(session, (text, recent) =>
      showRecentEdits({ text, recent, selfUserId: ALICE.id, windowMs: 600_000, colorOf: () => 1, now: () => now }));
    appendRecentEdit(recent, text, BOB.id, { from: 4, to: 7, lastAt: now });
    await Promise.resolve();
    view.dispatch({ changes: { from: 0, insert: 'zero ' } });
    expect(marks(view).map(m => m[0])).toEqual(['two']);
    session.destroy();
  });
});
