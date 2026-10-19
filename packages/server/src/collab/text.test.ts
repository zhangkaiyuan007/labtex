// replaceRange / textEdits (§5.4.1): a restore or an upload over a file changes only the lines that differ,
// one delete + insert per changed run, so unchanged lines keep their Yjs items (final review, server #1).

import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { replaceRange, textEdits, type TextEdit } from './text.ts';

function apply(prev: string, edits: readonly TextEdit[]): string {
  let out = prev;
  for (let i = edits.length - 1; i >= 0; i--) {
    const e = edits[i]!;
    out = out.slice(0, e.at) + e.ins + out.slice(e.at + e.del);
  }
  return out;
}

/** Small deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const paper = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1} some text here`).join('\n') + '\n';

describe('textEdits', () => {
  test('two distant changes are two edits; everything between stays', () => {
    const prev = paper(60);
    const lines = prev.split('\n');
    lines[4] += ' EDIT-TOP';
    lines[57] += ' EDIT-BOTTOM';
    const cur = lines.join('\n');
    // Restoring the snapshot removes exactly the two additions.
    const edits = textEdits(cur, prev);
    expect(edits).toEqual([
      { at: cur.indexOf(' EDIT-TOP'), del: ' EDIT-TOP'.length, ins: '' },
      { at: cur.indexOf(' EDIT-BOTTOM'), del: ' EDIT-BOTTOM'.length, ins: '' },
    ]);
    expect(apply(cur, edits)).toBe(prev);
  });

  test('inserted and deleted lines, a changed word inside a line, no trailing newline', () => {
    const prev = 'a\nb\nc\nd\ne';
    const next = 'a\nB!\nc\nnew\nd\nee';
    const edits = textEdits(prev, next);
    expect(apply(prev, edits)).toBe(next);
    expect(edits).toEqual([
      { at: 2, del: 1, ins: 'B!' },
      { at: 6, del: 0, ins: 'new\n' },
      { at: 9, del: 0, ins: 'e' },
    ]);
  });

  test('never cuts a surrogate pair', () => {
    const prev = 'x\n\u{1F600}\ny\n';
    const next = 'x\n\u{1F601}\ny\n';   // same high surrogate, different low one
    const [e] = textEdits(prev, next);
    expect(e).toEqual({ at: 2, del: 2, ins: '\u{1F601}' });
  });

  test('random edits: the result is exact, edits are ordered and do not overlap', () => {
    const r = rng(42);
    const word = () => ['alpha', 'beta', '\\section{X}', '', '%', 'gamma delta', '\u{1F600}', 'end'][Math.floor(r() * 8)]!;
    for (let round = 0; round < 300; round++) {
      const lines = Array.from({ length: Math.floor(r() * 40) }, word);
      const prev = lines.join('\n') + (r() < 0.5 ? '\n' : '');
      const mutated = [...lines];
      for (let k = Math.floor(r() * 6); k > 0; k--) {
        const at = Math.floor(r() * (mutated.length + 1));
        const op = r();
        if (op < 0.33) mutated.splice(at, 1);
        else if (op < 0.66) mutated.splice(at, 0, word());
        else if (at < mutated.length) mutated[at] = mutated[at] + word();
      }
      const next = mutated.join('\n') + (r() < 0.5 ? '\n' : '');
      const edits = textEdits(prev, next);
      expect(apply(prev, edits)).toBe(next);
      for (let i = 1; i < edits.length; i++) expect(edits[i]!.at).toBeGreaterThanOrEqual(edits[i - 1]!.at + edits[i - 1]!.del);
    }
  });

  test('a rewrite beyond the Myers bound still keeps the unique unchanged lines', () => {
    const prev = Array.from({ length: 6000 }, (_, i) => (i % 3 === 0 ? `keep ${i}` : `old ${i}`)).join('\n');
    const next = Array.from({ length: 6000 }, (_, i) => (i % 3 === 0 ? `keep ${i}` : `new ${i}`)).join('\n');
    const t0 = performance.now();
    const edits = textEdits(prev, next);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(apply(prev, edits)).toBe(next);
    // No edit touches a "keep" line.
    for (const e of edits) expect(prev.slice(e.at, e.at + e.del)).not.toContain('keep');
  });

  test('a large file of repeated lines stays fast and exact (work budget, then unique-line anchors)', () => {
    const prev = Array.from({ length: 40_000 }, (_, i) => (i % 2 === 0 ? '' : i % 7 === 0 ? `x${i}` : '%')).join('\n');
    const lines = prev.split('\n');
    for (let i = 0; i < lines.length; i += 13) lines[i] = `changed ${i}`;
    const next = lines.join('\n');
    const t0 = performance.now();
    const edits = textEdits(prev, next);
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(apply(prev, edits)).toBe(next);
  });
});

describe('replaceRange', () => {
  test('a caret in the unchanged middle stays on its line (spec 06)', () => {
    const snapshot = paper(60);
    const lines = snapshot.split('\n');
    lines[4] += ' EDIT-TOP';
    lines[57] += ' EDIT-BOTTOM';
    const doc = new Y.Doc();
    const text = doc.getText('t');
    text.insert(0, lines.join('\n'));
    const line40 = text.toString().indexOf('line 40 ');
    const caret = Y.createRelativePositionFromTypeIndex(text, line40 + 5);
    expect(replaceRange(text, snapshot)).toBe(true);
    expect(text.toString()).toBe(snapshot);
    expect(Y.createAbsolutePositionFromRelativePosition(caret, doc)!.index).toBe(snapshot.indexOf('line 40 ') + 5);
    expect(replaceRange(text, snapshot)).toBe(false);
  });

  test('keystrokes typed concurrently in the unchanged middle land on their line on every replica', () => {
    const snapshot = paper(60);
    const lines = snapshot.split('\n');
    lines[4] += ' EDIT-TOP';
    lines[57] += ' EDIT-BOTTOM';
    const server = new Y.Doc();
    server.getText('t').insert(0, lines.join('\n'));
    const bob = new Y.Doc();
    Y.applyUpdate(bob, Y.encodeStateAsUpdate(server));
    // Bob types on line 40 while the server restores; neither has seen the other's change yet.
    const bt = bob.getText('t');
    bt.insert(bt.toString().indexOf('line 40 ') + 'line 40'.length, ' typing-during-restore');
    replaceRange(server.getText('t'), snapshot);
    Y.applyUpdate(bob, Y.encodeStateAsUpdate(server));
    Y.applyUpdate(server, Y.encodeStateAsUpdate(bob));
    const merged = server.getText('t').toString();
    expect(bob.getText('t').toString()).toBe(merged);
    expect(merged.split('\n')[39]).toBe('line 40 typing-during-restore some text here');
    expect(merged.split('\n')[4]).toBe('line 5 some text here');
  });
});
