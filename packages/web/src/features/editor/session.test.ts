import { runScopeHandlers } from '@codemirror/view';
import { DEFAULT_EDITOR_PREFS, type FileEntry, type ProjectPresenceState, type ProjectRole } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAnchor } from '../../app/anchors.ts';
import { lastFileKey } from '../../app/browser-keys.ts';
import { editedWithin, resetLocalEditsForTests } from '../../app/local-edits.ts';
import { resetRegistryForTests } from '../../app/registry.ts';
import { dispatchServerEvent } from '../../app/sse.ts';
import { FakeCollabSession } from '../../app/testing/FakeCollabSession.ts';
import { EditorBusImpl } from './bus.ts';
import { flushAfterFrame } from './frame.ts';
import { outlineField, refreshOutline } from './outline/field.ts';
import { appendRecentEdit } from './recent-edits/extension.ts';
import { EditorSession, MAX_OPEN_FILES, type EditorSessionOptions } from './session.ts';
import type { SpellClient } from './spelling/client.ts';
import { misspellingsField } from './spelling/extension.ts';
import { useEditorStore, type OutlineSnapshot } from './store.ts';

const ALICE = { id: 1, name: 'Alice', colorIndex: 0 as const };
const BOB = { id: 2, name: 'Bob', colorIndex: 1 as const };

const MAIN = ['\\documentclass{article}', '\\begin{document}', '\\section{Intro}', 'Text.', '\\section{Method}', '\\subsection{Data}', 'More.', '\\end{document}'].join('\n');

const entry = (id: number, path: string): FileEntry => ({ id, path, kind: 'text', size: 0, contentHash: null, updatedAt: 0 });

function options(over: Partial<EditorSessionOptions> = {}): EditorSessionOptions {
  return {
    files: [entry(1, 'main.tex'), entry(2, 'refs.bib'), entry(3, 'notes.txt')],
    mainFileId: 1,
    role: 'editor',
    writable: true,
    prefs: DEFAULT_EDITOR_PREFS,
    spellProject: false,
    activeThresholdMs: 60_000,
    recentEditWindowMs: 600_000,
    extensions: [],
    ...over,
  };
}

const spellStub = { check: async () => new Set<string>(), onChange: () => () => {}, suggest: async () => [] } as unknown as SpellClient;

interface Setup { collab: FakeCollabSession; bus: EditorBusImpl; editor: EditorSession; storage: Map<string, string>; parent: HTMLElement }
const setups: Setup[] = [];

function setup(opts: Partial<EditorSessionOptions> = {}, files: Record<number, string> = { 1: MAIN, 2: '@article{k,}', 3: 'notes' }, init?: (s: Omit<Setup, 'editor'>) => void): Setup {
  const collab = new FakeCollabSession(7, { user: ALICE, files });
  const bus = new EditorBusImpl();
  const storage = new Map<string, string>();
  const parent = document.createElement('div');
  document.body.append(parent);
  init?.({ collab, bus, storage, parent });
  const editor = new EditorSession(
    parent,
    {
      projectId: 7,
      collab,
      bus,
      me: { id: ALICE.id, name: ALICE.name },
      colorOf: id => (id === BOB.id ? BOB.colorIndex : null),
      nameOf: id => (id === BOB.id ? BOB.name : null),
      spellClient: () => spellStub,
      openSpellMenu: () => {},
      openContextMenu: () => false,
      onReadOnlyInput: () => readOnlyInput(),
      fetchText: async id => {
        const text = rawTexts.get(id);
        if (text === undefined) throw new Error('404');
        return text;
      },
      storage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => void storage.set(k, v) },
    },
    options(opts),
  );
  // happy-dom fires selectionchange synchronously while CodeMirror sets the DOM selection on focus, which
  // re-enters the view; the browser does not. Focus is not what these tests are about.
  vi.spyOn(editor.view, 'focus').mockImplementation(() => {});
  const s = { collab, bus, editor, storage, parent };
  setups.push(s);
  return s;
}

const flush = () => new Promise<void>(r => setTimeout(r, 0));
let readOnlyInput = vi.fn();
/** What GET /api/files/:id/raw answers (files read for the section numbers across \input). */
let rawTexts = new Map<number, string>();
const localPresence = (s: Setup) => s.collab.presence.awareness.getLocalState() as ProjectPresenceState;

beforeEach(() => {
  useEditorStore.getState().reset(7);
  readOnlyInput = vi.fn();
  rawTexts = new Map();
});
afterEach(() => {
  for (const s of setups.splice(0)) {
    s.editor.destroy();
    s.collab.destroy();
    s.parent.remove();
  }
  resetRegistryForTests();
});

describe('EditorSession', () => {
  it('opens the main file by default and remembers the last file per project', async () => {
    const s = setup();
    // Until the file is there, nothing is editable (keys pressed then must not land in an empty placeholder).
    expect(s.editor.view.contentDOM.contentEditable).toBe('false');
    await flush();
    expect(s.editor.view.contentDOM.contentEditable).toBe('true');
    expect(s.editor.currentFileId).toBe(1);
    expect(s.editor.view.state.doc.toString()).toBe(MAIN);
    expect(s.storage.get(lastFileKey(7))).toBe('1');
    expect(useEditorStore.getState()).toMatchObject({ openFiles: [1], currentFileId: 1 });
  });

  it('opens the remembered file before the file list arrives, and turns LaTeX on once its path is known', async () => {
    const s = setup({ files: [] }, undefined, ({ storage }) => storage.set(lastFileKey(7), '1'));
    await flush();
    expect(s.editor.currentFileId).toBe(1);
    expect(s.editor.view.state.field(outlineField, false)).toBeUndefined();
    // Its type is not known yet: the outline panel waits instead of saying only .tex files have one.
    expect(useEditorStore.getState().outline).toMatchObject({ fileId: 1, pending: true });
    s.editor.setOptions(options());
    expect(s.editor.view.state.field(outlineField, false)).toBeDefined();
    // The undo history and the document survived the reconfiguration.
    expect(s.editor.view.state.doc.toString()).toBe(MAIN);
  });

  it('publishes the numbered outline and writes the section and file to presence', async () => {
    const s = setup();
    await flush();
    const view = s.editor.view;
    // Let the outline scheduler run (100 ms) and be published (100 ms).
    await new Promise(r => setTimeout(r, 250));
    const outline = useEditorStore.getState().outline!;
    expect(outline.items.map(i => [i.number, i.title, i.line])).toEqual([['1', 'Intro', 3], ['2', 'Method', 5], ['2.1', 'Data', 6]]);
    const seen: number[] = [];
    s.bus.onCursor(c => seen.push(c.line));
    view.dispatch({ selection: { anchor: view.state.doc.line(7).from } });
    // The bus answers at once; the reports wait for the frame showing the change (frame.ts).
    expect(s.bus.getCursor()).toEqual({ fileId: 1, line: 7, column: 0 });
    expect(seen).toEqual([]);
    view.dispatch({ selection: { anchor: view.state.doc.line(7).from + 2 } });
    flushAfterFrame();
    expect(seen).toEqual([7]);
    expect(useEditorStore.getState().currentHeading).toBe(2);
    expect(localPresence(s)).toMatchObject({ fileId: 1, section: { number: '2.1', title: 'Data', level: 5, line: 6 } });
  });

  it('keeps an outline field only for LaTeX files, spelling only when both switches allow it', async () => {
    const off = setup();
    await flush();
    expect(off.editor.view.state.field(misspellingsField, false)).toBeUndefined();
    off.editor.setOptions(options({ spellProject: true, prefs: { ...DEFAULT_EDITOR_PREFS, spellLang: 'en' } }));
    expect(off.editor.view.state.field(misspellingsField, false)).toBeDefined();
    off.editor.setOptions(options({ spellProject: true, prefs: { ...DEFAULT_EDITOR_PREFS, spellLang: 'off' } }));
    expect(off.editor.view.state.field(misspellingsField, false)).toBeUndefined();
    off.editor.openFile(2);
    await flush();
    expect(off.editor.view.state.field(outlineField, false)).toBeUndefined();
    expect(useEditorStore.getState().outline).toBeNull();
  });

  it('closes tabs beyond 8, least recently shown first, and releases their handles', async () => {
    const files: Record<number, string> = {};
    const entries: FileEntry[] = [];
    for (let id = 1; id <= MAX_OPEN_FILES + 2; id++) {
      files[id] = `file ${id}`;
      entries.push(entry(id, `f${id}.tex`));
    }
    const s = setup({ files: entries, mainFileId: 1 }, files);
    await flush();
    for (let id = 2; id <= MAX_OPEN_FILES + 2; id++) {
      s.editor.openFile(id);
      await flush();
    }
    expect(useEditorStore.getState().openFiles).toHaveLength(MAX_OPEN_FILES);
    expect(useEditorStore.getState().openFiles).not.toContain(1);
    expect(useEditorStore.getState().openFiles).not.toContain(2);
    expect(s.collab.openCount(1)).toBe(0);
    expect(s.collab.openCount(MAX_OPEN_FILES + 2)).toBe(1);
  });

  it('numbers sections across the main file\'s \input tree: the outline and presence say 4.1, as the PDF does', async () => {
    const main = ['\\documentclass{article}', '\\begin{document}', '\\input{sections/s00}', '\\input{sections/s01}', '\\input{sections/s02}', '\\input{sections/s03}', '\\end{document}'].join('\n');
    const sec = (title: string) => `\\section{${title}}\n\\subsection{${title} part 1}\n\\subsection{${title} part 2}`;
    const files = [entry(1, 'main.tex'), entry(10, 'sections/s00.tex'), entry(11, 'sections/s01.tex'), entry(12, 'sections/s02.tex'), entry(13, 'sections/s03.tex'), entry(14, 'notes.tex')];
    const texts: Record<number, string> = { 1: main, 10: sec('Intro'), 11: sec('Method'), 12: sec('Results'), 13: sec('Profiling'), 14: '\\section{Scratch}' };
    rawTexts = new Map(Object.entries(texts).map(([id, t]) => [Number(id), t]));
    const s = setup({ files }, texts);
    await flush();
    s.editor.openFile(13);
    await flush();
    await vi.waitFor(() => expect(useEditorStore.getState().outline?.items.map(i => i.number)).toEqual(['4', '4.1', '4.2']), { timeout: 2000 });
    // The cursor in "Profiling part 1" is §4.1 for everyone (presence.section, the channel's 正在编辑 list).
    s.editor.view.dispatch({ selection: { anchor: s.editor.view.state.doc.line(2).from } });
    flushAfterFrame();
    await vi.waitFor(() => expect(localPresence(s).section).toMatchObject({ number: '4.1', title: 'Profiling part 1' }));
    // The bus answers the same for the channel's quote anchors (EditorBus.sectionAt), only for the file on screen.
    expect(s.bus.sectionAt(13, 2)).toMatchObject({ number: '4.1', title: 'Profiling part 1' });
    expect(s.bus.sectionAt(13, 3)).toMatchObject({ number: '4.2', title: 'Profiling part 2' });
    expect(s.bus.sectionAt(13, 1)).toMatchObject({ number: '4', title: 'Profiling' });
    expect(s.bus.sectionAt(12, 3)).toBeNull();
    // A file the main file never includes is not numbered (rather than restarting at 1).
    s.editor.openFile(14);
    await flush();
    await vi.waitFor(() => expect(useEditorStore.getState().outline?.items.map(i => [i.title, i.number])).toEqual([['Scratch', null]]), { timeout: 2000 });
  });

  it('closes the tab of a deleted file that is not on screen', async () => {
    const s = setup();
    await flush();
    s.editor.openFile(3);
    await flush();
    s.editor.openFile(1);
    await flush();
    s.editor.setOptions(options({ files: [entry(1, 'main.tex'), entry(2, 'refs.bib')] }));
    await flush();
    expect(useEditorStore.getState().openFiles).toEqual([1]);
    expect(s.editor.currentFileId).toBe(1);
    expect(s.collab.openCount(3)).toBe(0);
    expect(useEditorStore.getState().gone).toBeNull();
  });

  it('a file deleted by someone else while on screen is not replaced by another file: the focus goes, the pane says who', async () => {
    const s = setup({ files: [entry(1, 'main.tex'), entry(4, 'chapter.tex')] }, { 1: MAIN, 4: 'Chapter line two.' });
    await flush();
    s.editor.openFile(4);
    await flush();
    vi.mocked(s.editor.view.focus).mockRestore();
    const blur = vi.spyOn(s.editor.view.contentDOM, 'blur');
    vi.spyOn(s.editor.view, 'hasFocus', 'get').mockReturnValue(true);
    dispatchServerEvent({ type: 'filetree.changed', projectId: 7, changes: [{ op: 'remove', fileId: 4 }], by: BOB.id });
    s.editor.setOptions(options({ files: [entry(1, 'main.tex')] }));
    await flush();
    expect(blur).toHaveBeenCalled();
    expect(s.editor.currentFileId).toBeNull();
    expect(useEditorStore.getState().openFiles).toEqual([1]);
    expect(useEditorStore.getState().gone).toEqual({ fileId: 4, path: 'chapter.tex', byName: 'Bob', unsavedText: null, nextFileId: 1 });
    // Keys go nowhere: the view holds an empty read-only state, main.tex is untouched.
    expect(s.editor.view.state.readOnly).toBe(true);
    expect(s.editor.view.contentDOM.contentEditable).toBe('false');
    expect(s.editor.view.state.doc.toString()).toBe('');
    expect(s.collab.doc(1).getText('content').toString()).toBe(MAIN);
    expect(s.collab.openCount(4)).toBe(0);
    // Opening a file ends the notice.
    s.editor.openFile(1);
    await flush();
    expect(useEditorStore.getState().gone).toBeNull();
    expect(s.editor.currentFileId).toBe(1);
  });

  it('keeps the text of a deleted file the server had not taken yet, for "另存为新文件"', async () => {
    const s = setup({ files: [entry(1, 'main.tex'), entry(4, 'sec/chapter.tex')] }, { 1: MAIN, 4: 'Chapter.' });
    await flush();
    s.editor.openFile(4);
    await flush();
    s.editor.view.dispatch({ changes: { from: 8, insert: ' typed offline' } });
    s.collab.setUnsyncedChanges(4, 3);
    s.editor.setOptions(options({ files: [entry(1, 'main.tex')] }));   // `by` unknown (a resync)
    await flush();
    expect(useEditorStore.getState().gone).toMatchObject({ fileId: 4, path: 'sec/chapter.tex', byName: null, unsavedText: 'Chapter. typed offline' });
  });

  it('a file I deleted myself (from the file tree) just closes, and the next tab opens', async () => {
    const s = setup({ files: [entry(1, 'main.tex'), entry(4, 'chapter.tex')] }, { 1: MAIN, 4: 'Chapter.' });
    await flush();
    s.editor.openFile(4);
    await flush();
    dispatchServerEvent({ type: 'filetree.changed', projectId: 7, changes: [{ op: 'remove', fileId: 4 }], by: ALICE.id });
    s.editor.setOptions(options({ files: [entry(1, 'main.tex')] }));
    await flush();
    expect(s.editor.currentFileId).toBe(1);
    expect(useEditorStore.getState().gone).toBeNull();
  });

  it('turns read-only at once when the project says so (role change, archiving), before the server\'s new scope', async () => {
    const s = setup();
    await flush();
    expect(s.editor.view.state.readOnly).toBe(false);
    s.editor.setOptions(options({ role: 'viewer', writable: false }));
    expect(s.editor.view.state.readOnly).toBe(true);
    expect(localPresence(s).mode).not.toBe('editing');
    s.editor.setOptions(options({ role: 'owner', writable: false }));   // archived
    expect(s.editor.view.state.readOnly).toBe(true);
    s.editor.setOptions(options({ role: 'owner', writable: true }));
    expect(s.editor.view.state.readOnly).toBe(false);
    expect(s.editor.view.state.doc.toString()).toBe(MAIN);
  });

  it('follows the handle\'s scope change event without new options (the server reconnected with another scope)', async () => {
    const s = setup();
    await flush();
    expect(s.editor.view.state.readOnly).toBe(false);
    s.collab.setReadOnly(1, true);
    expect(s.editor.view.state.readOnly).toBe(true);
    s.collab.setReadOnly(1, false);
    expect(s.editor.view.state.readOnly).toBe(false);
  });

  it('takes the new handle when the session started the file afresh (refused local changes)', async () => {
    const s = setup();
    await flush();
    const before = s.editor.currentHandle;
    s.editor.view.dispatch({ selection: { anchor: 5 } });
    s.collab.replace(1);
    await flush();
    expect(s.editor.currentHandle).not.toBe(before);
    expect(s.editor.currentFileId).toBe(1);
    expect(s.editor.view.state.selection.main.head).toBe(5);
    expect(s.collab.openCount(1)).toBe(1);   // the old handle was released
    expect(s.editor.currentHandle!.doc).not.toBe(before!.doc);   // the new document
    expect(s.collab.handleListeners(1)).toBe(2);   // only the new handle's subscriptions are left
  });

  it('a refused keystroke in a read-only file is reported (EditorPane explains it once); moving around is not', async () => {
    const s = setup({ role: 'commenter', writable: false });
    await flush();
    expect(s.editor.view.state.readOnly).toBe(true);
    const key = (k: string, mods: KeyboardEventInit = {}) =>
      s.editor.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods }));
    key('ArrowDown');
    key('c', { ctrlKey: true });
    expect(readOnlyInput).not.toHaveBeenCalled();
    key('S');
    expect(readOnlyInput).toHaveBeenCalledTimes(1);
    expect(s.collab.doc(1).getText('content').toString()).toBe(MAIN);
  });

  it('switches to read-only in place when the handle becomes read-only (role change)', async () => {
    const s = setup();
    await flush();
    expect(s.editor.view.state.readOnly).toBe(false);
    (s.editor.currentHandle as { readOnly: boolean }).readOnly = true;
    s.editor.setOptions(options({ role: 'commenter' }));
    expect(s.editor.view.state.readOnly).toBe(true);
    expect(s.editor.view.state.doc.toString()).toBe(MAIN);
  });

  it('applies EditorPrefs.keymap in place: Emacs bindings win over the defaults they collide with', async () => {
    const s = setup();
    await flush();
    const press = (key: string, mods: { ctrlKey?: boolean; altKey?: boolean } = {}) =>
      runScopeHandlers(s.editor.view, new KeyboardEvent('keydown', { key, ...mods }), 'editor');
    const head = () => s.editor.view.state.selection.main.head;
    s.editor.view.dispatch({ selection: { anchor: s.editor.view.state.doc.line(3).from } });
    expect(press('e', { ctrlKey: true })).toBe(false);   // default keymap: nothing on Ctrl-e
    s.editor.setOptions(options({ prefs: { ...DEFAULT_EDITOR_PREFS, keymap: 'emacs' } }));
    expect(press('e', { ctrlKey: true })).toBe(true);
    expect(head()).toBe(s.editor.view.state.doc.line(3).to);
    expect(press('a', { ctrlKey: true })).toBe(true);
    expect(head()).toBe(s.editor.view.state.doc.line(3).from);
    expect(press('f', { altKey: true })).toBe(true);
    expect(head()).toBeGreaterThan(s.editor.view.state.doc.line(3).from);
    // Ctrl-b is backward-char, not \textbf, and the text is untouched.
    expect(press('b', { ctrlKey: true })).toBe(true);
    expect(s.editor.view.state.doc.toString()).toBe(MAIN);
    // Back to 'default': the default bindings again.
    s.editor.setOptions(options({ prefs: { ...DEFAULT_EDITOR_PREFS, keymap: 'default' } }));
    expect(press('e', { ctrlKey: true })).toBe(false);
    expect(s.editor.view.state.doc.toString()).toBe(MAIN);
  });

  it('notes my own edits for the PDF swap, never a collaborator\'s', async () => {
    const s = setup();
    await flush();
    const bob = s.collab.addPeer(BOB).file(1).text;
    resetLocalEditsForTests();
    bob.insert(bob.length, 'remote');
    expect(s.editor.view.state.doc.toString().endsWith('remote')).toBe(true);
    expect(editedWithin(60_000)).toBe(false);
    s.editor.view.dispatch({ selection: { anchor: 3 } });   // moving the cursor is not an edit
    expect(editedWithin(60_000)).toBe(false);
    s.editor.view.dispatch({ changes: { from: 0, insert: 'a' }, userEvent: 'input.type' });
    expect(editedWithin(60_000)).toBe(true);
  });

  it('converges with a collaborator typing at the same time', async () => {
    const s = setup();
    await flush();
    const bob = s.collab.addPeer(BOB);
    const remote = bob.file(1).text;
    for (let i = 0; i < 20; i++) {
      s.editor.view.dispatch({ changes: { from: 0, insert: 'a' }, userEvent: 'input.type' });
      remote.insert(remote.length, 'b');
    }
    const mine = s.editor.view.state.doc.toString();
    expect(mine).toBe(remote.toString());
    expect(mine.startsWith('a'.repeat(20))).toBe(true);
    expect(mine.endsWith('b'.repeat(20))).toBe(true);
  });

  it('draws other people\'s recent insertions unless EditorPrefs.showRecentEdits is false', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const s = setup();
      await flush();
      const doc = s.collab.doc(1);
      appendRecentEdit(doc.getArray('recent'), doc.getText('content'), BOB.id, { from: 0, to: 14, lastAt: Date.now() });
      await flush();
      const marks = () => s.editor.view.contentDOM.querySelectorAll('.lt-recent').length;
      expect(marks()).toBeGreaterThan(0);
      s.editor.setOptions(options({ prefs: { ...DEFAULT_EDITOR_PREFS, showRecentEdits: false } }));
      expect(marks()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a jump target from the bus: line and column, or an anchor', async () => {
    const s = setup();
    s.bus.openFile(1, { line: 5, column: 3 });   // before anything is open: replayed on attach (already attached here)
    await flush();
    expect(s.bus.getCursor()).toEqual({ fileId: 1, line: 5, column: 3 });
    s.bus.openFile(1, { line: 999 });
    await flush();
    expect(s.bus.getCursor()?.line).toBe(8);   // clamped to the last line
  });

  it('puts a flashed line 72 px below the top, an anchor a third down, other lines in the middle', async () => {
    const s = setup();
    await flush();
    const view = s.editor.view;
    Object.defineProperty(view.scrollDOM, 'clientHeight', { configurable: true, get: () => 600 });
    const placements: unknown[] = [];
    const dispatch = view.dispatch.bind(view);
    vi.spyOn(view, 'dispatch').mockImplementation((...specs: Parameters<typeof view.dispatch>) => {
      for (const spec of specs as { effects?: unknown }[]) {
        for (const e of [spec.effects ?? []].flat() as { value?: { y?: string; yMargin?: number } }[]) {
          if (e.value && 'y' in e.value) placements.push({ y: e.value.y, yMargin: e.value.yMargin });
        }
      }
      return dispatch(...(specs as [never]));
    });
    s.bus.openFile(1, { line: 5, flash: true });   // PDF double click, log entry
    s.bus.openFile(1, { line: 3 });                 // outline
    const anchor = makeAnchor(s.editor.currentHandle!, 30, 40, { pathHint: 'main.tex', section: null });
    s.bus.openFile(1, { anchor: { from: anchor.from, to: anchor.to }, flash: true });   // a quote
    await flush();
    expect(placements).toEqual([{ y: 'start', yMargin: 72 }, { y: 'center', yMargin: 5 }, { y: 'start', yMargin: 200 }]);
  });

  it('reopens the main file when the remembered one turns out to be deleted', async () => {
    // File 5 was deleted since the last visit; its local copy still opens at once (0 RTT).
    const s = setup({ files: [] }, { 1: MAIN, 5: 'old' }, ({ storage }) => storage.set(lastFileKey(7), '5'));
    await flush();
    expect(s.editor.currentFileId).toBe(5);
    s.editor.setOptions(options({ files: [entry(1, 'main.tex')] }));
    await flush();
    expect(s.editor.currentFileId).toBe(1);
    expect(useEditorStore.getState().openFiles).toEqual([1]);
    expect(s.collab.openCount(5)).toBe(0);
  });

  it('does not open the main file over a remembered file that is still being opened', async () => {
    const s = setup({ files: [] }, undefined, ({ storage }) => storage.set(lastFileKey(7), '3'));
    s.editor.setOptions(options());   // the list arrives while file 3's handle is on its way
    await flush();
    await flush();
    expect(s.editor.currentFileId).toBe(3);
    expect(s.collab.openCount(1)).toBe(0);
  });

  it('refreshes the outline without the scheduler (refreshOutline is pure)', () => {
    const s = setup();
    return flush().then(() => {
      const value = refreshOutline(s.editor.view.state);
      expect(value.status).toBe('complete');
      expect(value.items).toHaveLength(3);
    });
  });
});

describe('EditorSession: role changes while a file is open', () => {
  const press = (s: Setup, key: string, mods: KeyboardEventInit = {}) =>
    runScopeHandlers(s.editor.view, new KeyboardEvent('keydown', { key, ctrlKey: true, ...mods }), 'editor');
  /** The project detail reloads after the reconnect with the new role (same extension list). */
  const demote = (s: Setup, role: ProjectRole, readOnly: boolean, over: Partial<EditorSessionOptions> = {}) => {
    (s.editor.currentHandle as { readOnly: boolean }).readOnly = readOnly;
    s.editor.setOptions(options({ role, ...over }));
  };

  it('Mod-z, Mod-y and Mod-Shift-z do nothing once the file turned read-only, and work again after', async () => {
    const s = setup();
    await flush();
    const view = s.editor.view;
    const text = () => s.collab.doc(1).getText('content').toString();
    view.dispatch({ changes: { from: view.state.doc.line(4).to, insert: ' Mine.' }, userEvent: 'input.type' });
    const edited = text();
    demote(s, 'viewer', true);
    // Swallowed (the browser's own undo must not run either), and the text stays.
    expect(press(s, 'z')).toBe(true);
    expect(press(s, 'y')).toBe(true);
    expect(press(s, 'z', { shiftKey: true })).toBe(true);
    expect(text()).toBe(edited);
    // Writable again: the history was kept.
    demote(s, 'editor', false);
    press(s, 'z');
    expect(text()).toBe(MAIN);
    press(s, 'y');
    expect(text()).toBe(edited);
  });

  it('rebuilds the registered extensions with the new role, and records my insertions only while I can write', async () => {
    const roles: ProjectRole[] = [];
    const extensions = [{ id: 'probe', factory: (ctx: { role: ProjectRole }) => (roles.push(ctx.role), []) }];
    const s = setup({ extensions });
    const change = (role: ProjectRole, readOnly: boolean) => demote(s, role, readOnly, { extensions });
    await flush();
    const view = s.editor.view;
    const recent = s.collab.doc(1).getArray('recent');
    // A burst ends when the cursor leaves it.
    const typeAndLeave = () => {
      view.dispatch({ changes: { from: view.state.doc.line(4).to, insert: 'abc' }, selection: { anchor: view.state.doc.line(4).to + 3 }, userEvent: 'input.type' });
      view.dispatch({ selection: { anchor: 0 } });
    };
    expect(roles).toEqual(['editor']);
    typeAndLeave();
    expect(recent.length).toBe(1);

    change('viewer', true);
    expect(roles.at(-1)).toBe('viewer');
    expect(s.editor.context()?.role).toBe('viewer');
    typeAndLeave();   // (a dispatch is not stopped by read-only; nothing records it)
    expect(recent.length).toBe(1);

    change('commenter', true);
    expect(roles.at(-1)).toBe('commenter');
    change('editor', false);
    expect(roles.at(-1)).toBe('editor');
    typeAndLeave();
    expect(recent.length).toBe(2);
    // An unrelated option change does not rebuild them.
    const builds = roles.length;
    s.editor.setOptions(options({ role: 'editor', extensions, prefs: { ...DEFAULT_EDITOR_PREFS, fontSize: 16 } }));
    expect(roles.length).toBe(builds);
  });
});

describe('EditorSession: reports while other people type', () => {
  it('fires no onCursor while someone types elsewhere, and one when my section changes under me', async () => {
    const s = setup({}, { 1: [...MAIN.split('\n').slice(0, -1), '% remote:', '\\end{document}'].join('\n') });
    await flush();
    const view = s.editor.view;
    view.dispatch({ selection: { anchor: view.state.doc.line(4).from + 2 } });
    await new Promise(r => setTimeout(r, 250));   // outline extracted and published
    flushAfterFrame();
    const seen: { line: number; title: string | undefined }[] = [];
    s.bus.onCursor(c => seen.push({ line: c.line, title: c.section?.title }));
    const bob = s.collab.addPeer(BOB, { fileId: 1 }).file(1).text;
    for (let i = 0; i < 12; i++) {
      bob.insert(bob.toString().indexOf('% remote:') + 9, 'x');
      await new Promise(r => setTimeout(r, 30));
      flushAfterFrame();
    }
    await new Promise(r => setTimeout(r, 250));
    flushAfterFrame();
    expect(seen).toEqual([]);
    // Bob renames the section my cursor is in: the line stays, the section changes.
    const at = bob.toString().indexOf('Intro');
    bob.insert(at + 5, 'duction');
    await new Promise(r => setTimeout(r, 250));
    flushAfterFrame();
    expect(seen).toEqual([{ line: 4, title: 'Introduction' }]);
  });

  it('never shows "no headings ⚠" while a file is not parsed yet, and shows its last outline again at once', async () => {
    const snapshots: OutlineSnapshot[] = [];
    const off = useEditorStore.subscribe((st, prev) => {
      if (st.outline !== prev.outline && st.outline) snapshots.push(st.outline);
    });
    try {
      const s = setup({ files: [entry(1, 'main.tex'), entry(2, 'ch.tex')] }, { 1: MAIN, 2: '\\section{C}\n' });
      await new Promise(r => setTimeout(r, 300));
      s.editor.openFile(2);
      await new Promise(r => setTimeout(r, 300));
      const before = snapshots.length;
      s.editor.openFile(1);
      await flush();
      expect(snapshots.filter(o => o.partial)).toEqual([]);
      expect(snapshots.filter(o => o.pending).map(o => o.fileId)).toEqual([1, 2]);
      // Back to file 1: its outline from last time stands in until the new extraction.
      expect(snapshots[before]).toMatchObject({ fileId: 1, partial: false });
      expect(snapshots[before]!.pending).toBeUndefined();
      expect(snapshots[before]!.items.map(i => i.title)).toEqual(['Intro', 'Method', 'Data']);
    } finally {
      off();
    }
  });
});
