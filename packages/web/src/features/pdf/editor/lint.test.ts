// Compile errors in the editor (ARCH §8.6; DESIGN §2.6 "编辑器里的标注"): the latest build's log entries for
// this file become markers in a gutter left of the line numbers, only error lines are tinted, and the
// messages show when hovering a marker. The tests hand the extension the editor's CodeMirror the way cm.ts
// loads it.

import { EditorState } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';
import type { LogEntry, ParsedLog } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorBus, EditorExtContext, FileHandle } from '../../../app/contracts.ts';
import { qk, queryClient } from '../../../app/query.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { resetLogStoreForTests } from '../logs/log-data.ts';
import { build, PROJECT_ID, snapshot } from '../test-fixtures.ts';
import { loadCmCore } from './cm.ts';
import { compileLint, diagnosticsFor } from './lint.ts';

const entry = (over: Partial<LogEntry>): LogEntry => ({
  level: 'error', source: 'latex', message: 'Undefined control sequence.', path: 'main.tex', fileId: 101, line: 2, content: null, raw: '', ...over,
});
const DOC = 'line one\nline two\nline three\nline four';

describe('diagnosticsFor', () => {
  it("takes this file's errors and warnings and places them on their lines", () => {
    const state = EditorState.create({ doc: DOC });
    const list = diagnosticsFor(state, [
      entry({ line: 2 }),
      entry({ level: 'warning', message: 'Citation undefined', line: 4 }),
      entry({ level: 'typesetting', message: 'Overfull \\hbox', line: 3 }),
      entry({ fileId: 102, line: 1 }),
      entry({ line: null }),
      entry({ source: 'bibtex', message: "I didn't find a database entry", line: 1 }),
    ], 101);
    expect(list).toEqual([
      { from: 9, severity: 'error', source: 'LaTeX', message: 'Undefined control sequence.' },
      { from: 29, severity: 'warning', source: 'LaTeX', message: 'Citation undefined' },
      { from: 0, severity: 'error', source: 'BibTeX', message: "I didn't find a database entry" },
    ]);
  });

  it('puts lines past the end on the last line (the file shrank since the build)', () => {
    const state = EditorState.create({ doc: DOC });
    expect(diagnosticsFor(state, [entry({ line: 99 })], 101)[0]).toMatchObject({ from: 29 });
  });
});

describe('compileLint', () => {
  let view: EditorView | null = null;
  const log: ParsedLog = {
    entries: [
      entry({ line: 2 }),
      entry({ level: 'warning', message: 'W', line: 3 }),
      entry({ level: 'warning', source: 'bibtex', message: 'Second on line two', line: 2 }),
    ],
    errors: 1, warnings: 2, typesetting: 0, truncated: false, rawBytes: 1,
  };

  beforeEach(() => {
    resetLogStoreForTests();
    queryClient.clear();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(log), { status: 200 })));
  });
  afterEach(() => {
    view?.destroy();
    view = null;
    vi.unstubAllGlobals();
  });

  async function mount() {
    const ctx: EditorExtContext = {
      projectId: PROJECT_ID, fileId: 101, file: {} as FileHandle, role: 'editor', bus: {} as EditorBus, collab: new FakeCollabSession(PROJECT_ID),
    };
    const extension = compileLint(await loadCmCore())(ctx);
    view = new EditorView({ state: EditorState.create({ doc: DOC, extensions: [lineNumbers(), extension] }), parent: document.body });
    return view;
  }
  /** The markers in the gutter, by severity, in line order. */
  const markers = (v: EditorView) =>
    [...v.dom.querySelectorAll('.lt-pdf-gutter .lt-pdf-marker')].map(m => m.className.replace('lt-pdf-marker ', ''));
  const markedText = (v: EditorView) => [...v.dom.querySelectorAll('.lt-pdf-error-line')].map(l => l.textContent);
  const messages = (v: EditorView) =>
    [...v.dom.querySelectorAll('.cm-tooltip.lt-pdf-diagnostics .lt-pdf-diagnostic')].map(d => [d.className.replace('lt-pdf-diagnostic ', ''), d.textContent]);
  const failing = () => queryClient.setQueryData(qk.compile(PROJECT_ID), snapshot({ build: build({ outcome: 'errors', errors: 1, warnings: 2 }) }));

  it('shows the latest failing build in the gutter, tints the error line, and clears when the build is clean', async () => {
    failing();
    const v = await mount();
    // One marker per line, the worst severity on it: line two has an error and a warning.
    await vi.waitFor(() => expect(markers(v)).toEqual(['lt-pdf-marker-error', 'lt-pdf-marker-warning']));
    expect(markedText(v)).toEqual(['line two']);

    // Edits move the markers with their lines.
    v.dispatch({ changes: { from: 0, insert: 'new first line\n' } });
    expect(markedText(v)).toEqual(['line two']);
    expect(markers(v)).toEqual(['lt-pdf-marker-error', 'lt-pdf-marker-warning']);

    queryClient.setQueryData(qk.compile(PROJECT_ID), snapshot({ build: build({ outcome: 'ok' }) }));
    await vi.waitFor(() => expect(markers(v)).toEqual([]));
    expect(markedText(v)).toEqual([]);
  });

  it('puts its gutter left of the line numbers', async () => {
    failing();
    const v = await mount();
    await vi.waitFor(() => expect(markers(v)).toHaveLength(2));
    const gutters = [...v.dom.querySelectorAll('.cm-gutters > .cm-gutter')].map(g => g.className);
    expect(gutters[0]).toContain('lt-pdf-gutter');
    expect(gutters[1]).toContain('cm-lineNumbers');
  });

  it('drops the marker of a line joined to the one before it, keeps the others on line starts', async () => {
    failing();
    const v = await mount();
    await vi.waitFor(() => expect(markers(v)).toHaveLength(2));
    // Join line three (the warning) onto line two: its marker goes, line two's stays.
    const lineTwo = v.state.doc.line(2);
    v.dispatch({ changes: { from: lineTwo.to, to: lineTwo.to + 1 } });
    expect(markers(v)).toEqual(['lt-pdf-marker-error']);
    expect(markedText(v)).toEqual(['line twoline three']);
  });

  it('shows the messages of a line when its marker is hovered, and hides them when the pointer leaves', async () => {
    failing();
    const v = await mount();
    await vi.waitFor(() => expect(markers(v)).toHaveLength(2));
    const marker = v.dom.querySelector<HTMLElement>('.lt-pdf-marker-error')!;
    marker.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await vi.waitFor(() => expect(messages(v)).toEqual([
      ['lt-pdf-diagnostic-error', 'Undefined control sequence.LaTeX'],
      ['lt-pdf-diagnostic-warning', 'Second on line twoBibTeX'],
    ]));

    // Far from the marker (happy-dom lays nothing out: every rect is at 0,0) and not over the messages.
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 500, clientY: 500 }));
    await vi.waitFor(() => expect(messages(v)).toEqual([]));
  });

  it('keeps the messages open while the pointer is over them, and closes them on an edit', async () => {
    failing();
    const v = await mount();
    await vi.waitFor(() => expect(markers(v)).toHaveLength(2));
    v.dom.querySelector('.lt-pdf-marker-warning')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await vi.waitFor(() => expect(messages(v)).toEqual([['lt-pdf-diagnostic-warning', 'WLaTeX']]));

    const inside = v.dom.querySelector('.lt-pdf-diagnostic')!;
    inside.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 500, clientY: 500 }));
    expect(messages(v)).toHaveLength(1);

    v.dispatch({ changes: { from: 0, insert: 'x' } });
    await vi.waitFor(() => expect(messages(v)).toEqual([]));
  });

  it('draws nothing in the text itself: no marks, only line decorations', async () => {
    failing();
    const v = await mount();
    await vi.waitFor(() => expect(markers(v)).toHaveLength(2));
    for (const line of v.dom.querySelectorAll('.cm-line')) expect(line.children.length, line.textContent!).toBe(0);
  });

  it('does not fetch the log of a clean build', async () => {
    queryClient.setQueryData(qk.compile(PROJECT_ID), snapshot({ build: build({ outcome: 'ok', errors: 0, warnings: 0 }) }));
    await mount();
    await new Promise(r => setTimeout(r, 10));
    expect(fetch).not.toHaveBeenCalled();
  });
});
