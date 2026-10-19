import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { RelPosJSON } from '@labtex/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { yCollab } from 'y-codemirror.next';
import * as Y from 'yjs';
import { FakeCollabSession, type FakePeer } from '../../../app/testing/FakeCollabSession.ts';
import { flushAfterFrame } from '../frame.ts';
import { LABEL_VISIBLE_MS, remoteCursorLooks, remoteCursors, remoteCursorsOf, setFollowedUser } from './remote-cursors.ts';

const ALICE = { id: 1, name: 'Alice', colorIndex: 0 as const };
const BOB = { id: 2, name: 'Bob', colorIndex: 1 as const };
const CAROL = { id: 3, name: 'Carol', colorIndex: 1 as const };   // same colour as Bob
const DAVE = { id: 4, name: 'Dave', colorIndex: 4 as const };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** `before`: runs before the view exists (states already in the awareness when the file opens). */
function setup(text = 'hello world\nsecond line', before?: (session: FakeCollabSession) => void) {
  const session = new FakeCollabSession(1, { user: ALICE, files: { 1: text } });
  before?.(session);
  let now = 1_000_000;
  const ytext = session.doc(1).getText('content');
  const parent = document.createElement('div');
  document.body.append(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: ytext.toString(),
      extensions: [
        yCollab(ytext, null, { undoManager: false }),
        remoteCursors({ awareness: session.fileAwareness(1), text: ytext, selfUserId: ALICE.id, now: () => now }),
      ],
    }),
  });
  cleanups.push(() => {
    view.destroy();
    parent.remove();
    session.destroy();
  });
  return {
    session,
    view,
    ytext,
    advance: (ms: number) => (now += ms),
    tick: () => new Promise<void>(r => queueMicrotask(r)),
  };
}

/** Puts a peer's caret (and selection) at [anchor, head] of its copy of file 1. */
function place(peer: FakePeer, anchor: number, head = anchor) {
  const f = peer.file(1);
  const rel = (i: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(f.text, i)) as RelPosJSON;
  f.awareness.setLocalStateField('cursor', { anchor: rel(anchor), head: rel(head) });
}

describe('remote cursors', () => {
  it('resolves other people\'s carets and selections and keeps them in place through edits', async () => {
    const t = setup();
    const bob = t.session.addPeer(BOB);
    place(bob, 6, 11);   // "world"
    await t.tick();
    expect(remoteCursorsOf(t.view)).toMatchObject([{ user: { name: 'Bob' }, anchor: 6, head: 11 }]);
    // A local insertion before it moves it along.
    t.view.dispatch({ changes: { from: 0, insert: '>> ' } });
    expect(remoteCursorsOf(t.view)[0]).toMatchObject({ anchor: 9, head: 14 });
    // So does a remote one (through Yjs).
    bob.file(1).text.insert(0, '#');
    expect(remoteCursorsOf(t.view)[0]).toMatchObject({ anchor: 10, head: 15 });
  });

  it('does not draw my own other tabs, and forgets people who leave', async () => {
    const t = setup();
    const me2 = t.session.addPeer(ALICE);
    const bob = t.session.addPeer(BOB);
    place(me2, 1);
    place(bob, 2);
    await t.tick();
    expect(remoteCursorsOf(t.view).map(c => c.user.name)).toEqual(['Bob']);
    bob.leave();
    await t.tick();
    expect(remoteCursorsOf(t.view)).toEqual([]);
  });

  it('shows the name tag for 3 s after the person moved, always for the person I follow', async () => {
    const t = setup();
    const bob = t.session.addPeer(BOB);
    place(bob, 3);
    await t.tick();
    expect(remoteCursorLooks(t.view)[0]).toMatchObject({ name: 'Bob', label: true });
    t.advance(LABEL_VISIBLE_MS - 1);
    expect(remoteCursorLooks(t.view)[0]!.label).toBe(true);
    t.advance(1);
    expect(remoteCursorLooks(t.view)[0]!.label).toBe(false);
    place(bob, 4);   // moved again
    await t.tick();
    expect(remoteCursorLooks(t.view)[0]!.label).toBe(true);
    t.advance(LABEL_VISIBLE_MS);
    t.view.dispatch({ effects: setFollowedUser.of(BOB.id) });
    expect(remoteCursorLooks(t.view)[0]!.label).toBe(true);
  });

  it('draws a later joiner with the same colour dashed, its tag always on', async () => {
    const t = setup();
    const bob = t.session.addPeer(BOB);
    place(bob, 1);
    await t.tick();
    const carol = t.session.addPeer(CAROL);
    const dave = t.session.addPeer(DAVE);
    place(carol, 2);
    place(dave, 3);
    await t.tick();
    t.advance(LABEL_VISIBLE_MS);
    const looks = Object.fromEntries(remoteCursorLooks(t.view).map(l => [l.name, l]));
    expect(looks.Bob).toMatchObject({ dashed: false, label: false });
    expect(looks.Carol).toMatchObject({ dashed: true, label: true });
    expect(looks.Dave).toMatchObject({ dashed: false, label: false });
  });

  it('publishes my selection as `cursor` in the file awareness while focused, and clears it on destroy', () => {
    const t = setup();
    const aw = t.session.fileAwareness(1);
    // Focus as the browser reports it (happy-dom's synchronous selectionchange would re-enter the view).
    Object.defineProperty(t.view, 'hasFocus', { get: () => true });
    t.view.dispatch({ selection: { anchor: 2, head: 5 } });
    // Written after the frame showing the change, once.
    expect((aw.getLocalState() as { cursor?: unknown }).cursor ?? null).toBeNull();
    flushAfterFrame();
    const cursor = (aw.getLocalState() as { cursor?: { anchor: RelPosJSON; head: RelPosJSON } }).cursor;
    expect(cursor).toBeTruthy();
    const doc = t.ytext.doc!;
    const at = (r: RelPosJSON) => Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(r), doc)!.index;
    expect([at(cursor!.anchor), at(cursor!.head)]).toEqual([2, 5]);
    t.view.destroy();
    expect((aw.getLocalState() as { cursor?: unknown }).cursor).toBeNull();
  });

  it('writes my caret once per frame, and not for remote edits away from it', () => {
    const t = setup();
    const aw = t.session.fileAwareness(1);
    const bob = t.session.addPeer(BOB);
    Object.defineProperty(t.view, 'hasFocus', { get: () => true });
    let writes = 0;
    aw.on('update', ({ updated }: { updated: number[] }) => {
      if (updated.includes(aw.clientID)) writes++;
    });
    // Three keystrokes before the frame: one write.
    for (const ch of 'abc') t.view.dispatch({ changes: { from: 3 + 'abc'.indexOf(ch), insert: ch }, selection: { anchor: 4 + 'abc'.indexOf(ch) } });
    flushAfterFrame();
    expect(writes).toBe(1);
    // Bob typing on the second line leaves my caret where it was relative to the text.
    bob.file(1).text.insert(t.ytext.length, '!');
    flushAfterFrame();
    expect(writes).toBe(1);
    // Bob typing at my caret moves it relative to the text: written again.
    bob.file(1).text.insert(6, '?');
    flushAfterFrame();
    expect(writes).toBe(2);
  });
});

// The server rewrites `user` in a file awareness state but checks nothing else (ARCH §5.4): any member who
// can open the file, viewers included, can send any `cursor`.
describe('remote cursors: malformed cursors from other clients', () => {
  const malformed: Record<string, unknown> = {
    'null ends': { anchor: null, head: null },
    'not an object': 'line 1',
    'empty positions': { anchor: {}, head: {} },
    'ids of the wrong type': { anchor: { item: { client: 'x', clock: 1 } }, head: { item: { client: 1, clock: -1 } } },
    'extra fields': { anchor: { item: { client: 1, clock: 1 }, evil: true }, head: { item: { client: 1, clock: 1 } } },
    'another root type': { anchor: { tname: 'elsewhere', item: null }, head: { tname: 'elsewhere', item: null } },
  };

  for (const [name, cursor] of Object.entries(malformed)) {
    it(`counts as no cursor and stops nobody: ${name}`, async () => {
      const t = setup();
      const bob = t.session.addPeer(BOB, { fileId: 1 });
      const carol = t.session.addPeer(CAROL, { fileId: 1 });
      // Registered after the plugin: still hears every change.
      const heard = vi.fn();
      t.session.fileAwareness(1).on('change', heard);
      expect(() => bob.file(1).awareness.setLocalStateField('cursor', cursor)).not.toThrow();
      expect(heard).toHaveBeenCalled();
      place(carol, 3);
      await t.tick();
      expect(remoteCursorsOf(t.view).map(c => c.user.name)).toEqual(['Carol']);
      // Resolving a name must not create a type in the document.
      expect(t.session.doc(1).share.has('elsewhere')).toBe(false);
    });
  }

  it('one already there when the file opens: the others are drawn and my cursor is written', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const t = setup('hello world\nsecond line', session => {
        session.addPeer(BOB, { fileId: 1 }).file(1).awareness.setLocalStateField('cursor', { anchor: null, head: null });
        place(session.addPeer(CAROL, { fileId: 1 }), 3);
      });
      await t.tick();
      // CodeMirror logs a crashed plugin with console.error and drops it.
      expect(errors).not.toHaveBeenCalled();
      expect(remoteCursorsOf(t.view).map(c => c.user.name)).toEqual(['Carol']);
      expect(remoteCursorLooks(t.view).map(c => c.name)).toEqual(['Carol']);
      Object.defineProperty(t.view, 'hasFocus', { get: () => true });
      t.view.dispatch({ selection: { anchor: 5 } });
      flushAfterFrame();
      expect(t.session.fileAwareness(1).getLocalState()?.cursor).toMatchObject({ head: expect.any(Object) });
    } finally {
      errors.mockRestore();
    }
  });

  it('a cursor that later becomes well-formed is drawn', async () => {
    const t = setup();
    const bob = t.session.addPeer(BOB, { fileId: 1 });
    bob.file(1).awareness.setLocalStateField('cursor', { anchor: null, head: null });
    await t.tick();
    expect(remoteCursorsOf(t.view)).toEqual([]);
    place(bob, 4);
    await t.tick();
    expect(remoteCursorsOf(t.view).map(c => [c.user.name, c.head])).toEqual([['Bob', 4]]);
  });
});
