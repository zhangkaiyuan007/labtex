import { QUOTE_MAX_CHARS, YDOC_TEXT } from '@labtex/shared';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { fromBase64, makeAnchor, resolveAnchor, toBase64, truncateQuote } from './anchors.ts';
import type { FileHandle } from './contracts.ts';
import { FakeCollabSession } from './testing/FakeCollabSession.ts';

const TEXT = '\\section{Intro}\nPrior work on retrieval focuses\non single-hop settings.\n';
const QUOTE = 'retrieval focuses\non single-hop';

const sessions: FakeCollabSession[] = [];
async function open(text = TEXT): Promise<{ session: FakeCollabSession; f: FileHandle }> {
  const session = new FakeCollabSession(1, { files: { 10: text } });
  sessions.push(session);
  return { session, f: await session.openFile(10) };
}
afterEach(() => {
  for (const s of sessions.splice(0)) s.destroy();
});

const range = (s: string, sub: string) => {
  const from = s.indexOf(sub);
  return [from, from + sub.length] as const;
};

describe('makeAnchor', () => {
  it('records both ends, the lines and the quoted text', async () => {
    const { f } = await open();
    const [from, to] = range(TEXT, QUOTE);
    const a = makeAnchor(f, from, to, { pathHint: 'main.tex', section: { number: '1', title: 'Intro' } });
    expect(a).toMatchObject({
      fileId: 10,
      pathHint: 'main.tex',
      lineHint: 2,
      lineEnd: 3,
      quotedText: QUOTE,
      section: { number: '1', title: 'Intro' },
    });
    expect(a.from).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(a.to).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(resolveAnchor(f, a)).toEqual({ from, to, detached: false });
  });

  it('does not count a trailing line break as the next line', async () => {
    const { f } = await open('a\nbc\nd');
    expect(makeAnchor(f, 2, 5, { pathHint: 'x', section: null })).toMatchObject({ lineHint: 2, lineEnd: 2, quotedText: 'bc\n' });
    expect(makeAnchor(f, 4, 5, { pathHint: 'x', section: null })).toMatchObject({ lineHint: 2, lineEnd: 2, quotedText: '\n' });
  });

  it('rejects empty and out-of-range selections', async () => {
    const { f } = await open('abc');
    expect(() => makeAnchor(f, 1, 1, { pathHint: 'x', section: null })).toThrow(RangeError);
    expect(() => makeAnchor(f, 2, 1, { pathHint: 'x', section: null })).toThrow(RangeError);
    expect(() => makeAnchor(f, 0, 4, { pathHint: 'x', section: null })).toThrow(RangeError);
    expect(() => makeAnchor(f, -1, 2, { pathHint: 'x', section: null })).toThrow(RangeError);
  });

  it('anchors the whole text, including the very end', async () => {
    const { f } = await open('abc');
    const a = makeAnchor(f, 0, 3, { pathHint: 'x', section: null });
    expect(resolveAnchor(f, a)).toEqual({ from: 0, to: 3, detached: false });
    f.text.insert(3, 'd');
    expect(resolveAnchor(f, a)).toEqual({ from: 0, to: 3, detached: false });
  });

  it('truncates long quotes to QUOTE_MAX_CHARS with an ellipsis, never splitting a surrogate pair', () => {
    const long = 'x'.repeat(QUOTE_MAX_CHARS + 10);
    const t = truncateQuote(long);
    expect(t).toHaveLength(QUOTE_MAX_CHARS);
    expect(t.endsWith('…')).toBe(true);
    const emoji = `${'x'.repeat(QUOTE_MAX_CHARS - 2)}😀😀`;   // the cut would fall inside the first 😀
    const e = truncateQuote(emoji);
    expect(e.length).toBeLessThanOrEqual(QUOTE_MAX_CHARS);
    expect(e).toBe(`${'x'.repeat(QUOTE_MAX_CHARS - 2)}…`);
    expect(truncateQuote('short')).toBe('short');
  });
});

describe('resolveAnchor', () => {
  it('follows edits around the quote; text typed at its edges stays outside', async () => {
    const { f } = await open();
    const [from, to] = range(TEXT, QUOTE);
    const a = makeAnchor(f, from, to, { pathHint: 'main.tex', section: null });
    f.text.insert(0, '% header\n');            // before: shifts
    f.text.insert(from + 9, '>>');             // exactly at the start: outside (from has assoc 0)
    const shiftedTo = to + 9 + 2;
    f.text.insert(shiftedTo, '<<');            // exactly at the end: outside (to has assoc -1)
    const r = resolveAnchor(f, a)!;
    expect(r.detached).toBe(false);
    expect(f.text.toString().slice(r.from, r.to)).toBe(QUOTE);
    f.text.insert(r.from + 3, 'XYZ');          // inside: grows with the quote
    const r2 = resolveAnchor(f, a)!;
    expect(f.text.toString().slice(r2.from, r2.to)).toBe(`retXYZ${QUOTE.slice(3)}`);
  });

  it('is detached when the whole quoted text is deleted, and undo brings it back', async () => {
    const { f } = await open();
    const undo = new Y.UndoManager(f.text);
    const [from, to] = range(TEXT, QUOTE);
    const a = makeAnchor(f, from, to, { pathHint: 'main.tex', section: null });

    f.text.delete(from, to - from);
    const gone = resolveAnchor(f, a)!;
    expect(gone.detached).toBe(true);
    expect(gone.from).toBe(from);              // collapsed onto where the text was
    expect(gone.to).toBe(from);

    undo.undo();
    expect(f.text.toString()).toBe(TEXT);
    expect(resolveAnchor(f, a)).toEqual({ from, to, detached: false });
    undo.destroy();
  });

  it('after an undo of the deletion it is back on every replica: peers, the server copy, a reloaded doc', async () => {
    // Yjs's followUndoneDeletions only works in the doc that ran the undo; the others rely on the
    // re-attach rule (the exact quoted text back at the collapse point).
    const mk = (clientID: number) => {
      const doc = new Y.Doc();
      doc.clientID = clientID;
      return { fileId: 10, doc, text: doc.getText(YDOC_TEXT) } as unknown as FileHandle;
    };
    const [a, b, server] = [mk(1), mk(2), mk(3)];
    const all = [a, b, server];
    for (const src of all) {
      src.doc.on('update', (u: Uint8Array, origin: unknown) => {
        for (const dst of all) if (dst !== src && origin !== dst) Y.applyUpdate(dst.doc, u, src);
      });
    }
    a.text.insert(0, TEXT);
    const [from, to] = range(TEXT, QUOTE);
    const anchor = makeAnchor(a, from, to, { pathHint: 'main.tex', section: null });
    const undo = new Y.UndoManager(a.text, { captureTimeout: 0 });
    a.text.delete(from, to - from);
    for (const r of all) expect(resolveAnchor(r, anchor)!.detached).toBe(true);
    undo.undo();
    for (const r of all) {
      expect(r.text.toString()).toBe(TEXT);
      expect(resolveAnchor(r, anchor)).toEqual({ from, to, detached: false });
    }
    // Without quotedText only the undoing doc can tell (followUndoneDeletions).
    expect(resolveAnchor(b, { from: anchor.from, to: anchor.to })!.detached).toBe(true);
    const reloaded = mk(9);
    Y.applyUpdate(reloaded.doc, Y.encodeStateAsUpdate(a.doc));
    expect(resolveAnchor(reloaded, anchor)).toEqual({ from, to, detached: false });
    undo.destroy();
    for (const r of [...all, reloaded]) r.doc.destroy();
  });

  it('typed inside, deleted, undone: other replicas show the repaired range at once (shared repairDamagedQuote)', async () => {
    const SENTENCE_TEXT = '\\section{Intro}\nThe quick brown fox jumps over the lazy dog.\nA second line of text.\n';
    const mk = (clientID: number) => {
      const doc = new Y.Doc();
      doc.clientID = clientID;
      return { fileId: 10, doc, text: doc.getText(YDOC_TEXT) } as unknown as FileHandle;
    };
    const [a, b] = [mk(1), mk(2)];
    for (const [src, dst] of [[a, b], [b, a]] as const) {
      src.doc.on('update', (u: Uint8Array, origin: unknown) => { if (origin !== dst) Y.applyUpdate(dst.doc, u, src); });
    }
    a.text.insert(0, SENTENCE_TEXT);
    const [f, t] = range(SENTENCE_TEXT, 'quick brown fox');
    const anchor = makeAnchor(a, f, t, { pathHint: 'main.tex', section: null });
    // Resolved once before the edits: the cached text must follow every later change.
    expect(resolveAnchor(b, anchor)).toEqual({ from: f, to: t, detached: false });
    a.text.insert(f + 'quick '.length, 'very ');
    const undo = new Y.UndoManager(a.text);
    const sentence = range(a.text.toString(), 'The quick very brown fox jumps over the lazy dog.');
    a.text.delete(sentence[0], sentence[1] - sentence[0]);
    undo.stopCapturing();
    undo.undo();
    const restored = b.text.toString();
    expect(restored).toBe(a.text.toString());
    const [rf, rt] = range(restored, 'quick very brown fox');
    expect(resolveAnchor(b, anchor)).toEqual({ from: rf, to: rt, detached: false });
    // Without the quote nothing can be repaired: the raw positions come back as they resolve.
    const raw = resolveAnchor(b, { from: anchor.from, to: anchor.to })!;
    expect(restored.slice(raw.from, raw.to)).not.toBe('quick very brown fox');
    undo.destroy();
    a.doc.destroy();
    b.doc.destroy();
  });

  it('does not re-attach to different text, or to the same text somewhere else', async () => {
    const { f } = await open();
    const [from, to] = range(TEXT, QUOTE);
    const a = makeAnchor(f, from, to, { pathHint: 'main.tex', section: null });
    f.text.delete(from, to - from);
    f.text.insert(from, 'something else');
    expect(resolveAnchor(f, a)!.detached).toBe(true);
    f.text.insert(0, QUOTE);                     // the quote again, but far from where it collapsed
    expect(resolveAnchor(f, a)!.detached).toBe(true);
  });

  it('is detached when the deletion swallows the quote and more', async () => {
    const { f } = await open();
    const [from, to] = range(TEXT, QUOTE);
    const a = makeAnchor(f, from, to, { pathHint: 'main.tex', section: null });
    f.text.delete(from - 4, to - from + 8);
    expect(resolveAnchor(f, a)!.detached).toBe(true);
  });

  it('stays attached while any quoted character survives', async () => {
    const { f } = await open();
    const [from, to] = range(TEXT, QUOTE);
    const a = makeAnchor(f, from, to, { pathHint: 'main.tex', section: null });
    f.text.delete(from, to - from - 1);        // keep the last character
    const r = resolveAnchor(f, a)!;
    expect(r.detached).toBe(false);
    expect(f.text.toString().slice(r.from, r.to)).toBe(QUOTE.at(-1));
  });

  it('resolves in another replica of the document (what the server and other clients do)', async () => {
    const { session, f } = await open();
    const [from, to] = range(TEXT, QUOTE);
    const a = makeAnchor(f, from, to, { pathHint: 'main.tex', section: null });
    const peer = session.addPeer({ id: 2, name: 'Bob', colorIndex: 3 });
    const remote = peer.file(10);
    remote.text.insert(0, 'abc');               // edit on the other side, synced back
    const local = resolveAnchor(f, a)!;
    expect(local).toEqual({ from: from + 3, to: to + 3, detached: false });
    const remoteHandle = { ...f, doc: remote.doc, text: remote.text };
    expect(resolveAnchor(remoteHandle, a)).toEqual(local);
  });

  it('is detached in a document that never contained the quote', async () => {
    const { f } = await open();
    const a = makeAnchor(f, 1, 4, { pathHint: 'main.tex', section: null });
    const other = new Y.Doc();
    other.getText(YDOC_TEXT).insert(0, TEXT);    // same text, different items
    const r = resolveAnchor({ ...f, doc: other, text: other.getText(YDOC_TEXT) }, a);
    expect(r).toEqual({ from: 0, to: 0, detached: true });
    other.destroy();
  });

  it('returns null for data that is not an encoded position', async () => {
    const { f } = await open();
    expect(resolveAnchor(f, { from: 'not base64!', to: 'AAAA' })).toBeNull();
    expect(resolveAnchor(f, { from: '', to: '' })).toBeNull();
  });
});

describe('base64', () => {
  it('round-trips bytes with the standard alphabet and padding', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const s = toBase64(bytes);
    expect(s).toMatch(/^[A-Za-z0-9+/]*={0,2}$/);
    expect(fromBase64(s)).toEqual(bytes);
    expect(fromBase64('abc')).toBeNull();      // length not a multiple of 4
    expect(fromBase64('ab_c')).toBeNull();     // base64url alphabet is not accepted
  });
});
