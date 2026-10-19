import { EditorView, runScopeHandlers } from '@codemirror/view';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lastFileKey } from '../../app/browser-keys.ts';
import { resetRegistryForTests, registerEditorMenuItem } from '../../app/registry.ts';
import { resetSessionForTests } from '../../app/stores/session.ts';
import { T } from '../../app/testids.ts';
import { qk } from '../../app/query.ts';
import { dispatchServerEvent } from '../../app/sse.ts';
import type { ProjectDetail } from '@labtex/shared';
import type { SpellMenuRequest } from './spelling/extension.ts';
import { useEditorStore } from './store.ts';
import { EditorPane, recoveryPath } from './EditorPane.tsx';
import { OutlinePanel } from './OutlinePanel.tsx';
import { BOB, setupWorkspace, type Workspace } from './testing/workspace.tsx';

// The real spelling client starts a Web Worker; a stub stands in. openSpellMenu is captured from the
// spelling extension's config so a test can open the menu as a right click would.
const spell = vi.hoisted(() => ({
  check: vi.fn(async () => new Set<string>()),
  suggest: vi.fn(async (_word: string) => [] as string[]),
  learn: vi.fn(async (_word: string) => {}),
  ignore: vi.fn(),
  onChange: () => () => {},
}));
vi.mock('./spelling/default-client.ts', () => ({ spellClient: () => spell }));
let openSpellMenu: ((req: SpellMenuRequest) => void) | null = null;
vi.mock('./spelling/extension.ts', async importOriginal => {
  const real = await importOriginal<typeof import('./spelling/extension.ts')>();
  return {
    ...real,
    spelling: (config: Parameters<typeof real.spelling>[0]) => {
      openSpellMenu = config.openMenu;
      return real.spelling(config);
    },
  };
});

const MAIN = ['\\documentclass{article}', '\\begin{document}', '\\section{Intro}', 'Hello world.', '\\section{Method}', 'Details.', '\\end{document}'].join('\n');

let ws: Workspace | null = null;
beforeEach(() => {
  localStorage.clear();
  resetRegistryForTests();
});
afterEach(() => {
  ws?.destroy();
  ws = null;
  resetSessionForTests();
  useEditorStore.getState().reset(null);
});

async function opened(w: Workspace, path: string) {
  await waitFor(() => expect(useEditorStore.getState().currentFileId).toBe(w.fileId(path)));
}

describe('EditorPane', () => {
  it('opens the main file, shows it in a tab and mirrors the shared text', async () => {
    ws = setupWorkspace({ files: { 'main.tex': MAIN, 'refs.bib': '@article{a,}' } });
    await opened(ws, 'main.tex');
    expect(ws.text()).toBe(MAIN);
    expect(screen.getByRole('tab', { name: /main\.tex/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId(T.editor).querySelector('.cm-content')).not.toBeNull();
    expect(localStorage.getItem(lastFileKey(1))).toBe(String(ws.fileId('main.tex')));

    // A collaborator's edit arrives through Yjs.
    const bob = ws.collab.addPeer(BOB);
    act(() => bob.file(ws!.fileId('main.tex')).text.insert(0, '% hi\n'));
    expect(ws.text().startsWith('% hi\n')).toBe(true);
  });

  it('types into the Y.Text and undoes through the Y.UndoManager', async () => {
    ws = setupWorkspace({ files: { 'main.tex': MAIN } });
    await opened(ws, 'main.tex');
    const view = ws.view();
    act(() => view.dispatch({ changes: { from: 0, insert: 'X' }, userEvent: 'input.type' }));
    expect(ws.collab.doc(1).getText('content').toString().startsWith('X\\documentclass')).toBe(true);
    const undo = screen.getByRole('button', { name: '撤销' });
    act(() => fireEvent.click(undo));
    expect(ws.collab.doc(1).getText('content').toString()).toBe(MAIN);
  });

  it('opens files through the bus at a line, and switches tabs', async () => {
    ws = setupWorkspace({ files: { 'main.tex': MAIN, 'intro.tex': 'a\nb\nc\nd' } });
    await opened(ws, 'main.tex');
    act(() => ws!.bus.openFile(ws!.fileId('intro.tex'), { line: 3 }));
    await opened(ws, 'intro.tex');
    expect(ws.bus.getCursor()).toEqual({ fileId: ws.fileId('intro.tex'), line: 3, column: 0 });
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    act(() => fireEvent.click(screen.getByRole('tab', { name: /main\.tex/ })));
    await opened(ws, 'main.tex');
    // Closing the shown tab shows its neighbour.
    act(() => fireEvent.click(screen.getByRole('button', { name: '关闭 main.tex' })));
    await opened(ws, 'intro.tex');
    expect(screen.getAllByRole('tab')).toHaveLength(1);
  });

  it('is read-only for commenters: keys and input are refused, selecting works', async () => {
    ws = setupWorkspace({ files: { 'main.tex': MAIN }, role: 'commenter' });
    await opened(ws, 'main.tex');
    const view = ws.view();
    expect(view.state.readOnly).toBe(true);
    // Still focusable and selectable (to quote or comment, ARCH §8.5).
    expect(view.contentDOM.getAttribute('contenteditable')).toBe('true');
    act(() => view.dispatch({ selection: { anchor: 5, head: 20 } }));
    expect(ws.bus.getSelection()).toMatchObject({ from: 5, to: 20, text: MAIN.slice(5, 20) });
    // Every editing key the editor binds refuses, and so do the input handlers (typed text, brackets).
    for (const key of [{ key: 'Enter' }, { key: 'Tab' }, { key: 'Backspace' }, { key: 'd', ctrlKey: true }, { key: 'b', ctrlKey: true }, { key: 'D', ctrlKey: true, shiftKey: true }]) {
      expect(runScopeHandlers(view, new KeyboardEvent('keydown', key), 'editor') && view.state.doc.toString() !== MAIN).toBe(false);
    }
    const typed = view.state.facet(EditorView.inputHandler).some(h => h(view, 3, 3, '{', () => view.state.update({ changes: { from: 3, insert: '{' } })));
    expect(typed).toBe(false);
    expect(view.state.doc.toString()).toBe(MAIN);
    expect((screen.getByRole('button', { name: '粗体' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says why it is read-only: a chip in the tab row, and a toast the first time a key is refused', async () => {
    ws = setupWorkspace({ files: { 'main.tex': MAIN }, role: 'commenter' });
    await opened(ws, 'main.tex');
    expect(screen.getByTestId('editor-readonly').textContent).toBe('只读 · 你是评论者（可以加批注）');
    const press = (key: string) => fireEvent.keyDown(ws!.view().contentDOM, { key });
    act(() => press('S'));
    act(() => press('x'));
    await screen.findAllByText('这篇论文对你是只读的：你是评论者（可以加批注）');
    expect([...document.querySelectorAll('.lt-toast')].filter(t => t.textContent?.includes('只读的'))).toHaveLength(1);
    expect(ws.text()).toBe(MAIN);
  });

  it('turns read-only in place when the owner makes me a viewer or archives the paper (the SSE refetch), and back', async () => {
    ws = setupWorkspace({ files: { 'main.tex': MAIN }, role: 'editor' });
    await opened(ws, 'main.tex');
    const view = ws.view();
    expect(view.state.readOnly).toBe(false);
    expect(screen.queryByTestId('editor-readonly')).toBeNull();
    const patch = (p: Partial<ProjectDetail>) => act(() => void ws!.qc.setQueryData<ProjectDetail>(qk.project(1), d => ({ ...d!, ...p })));
    const chip = () => screen.queryByTestId('editor-readonly')?.textContent ?? null;
    // The handle still says read-write (the server has not reconnected yet): the role decides at once.
    patch({ myRole: 'viewer' });
    await waitFor(() => expect(view.state.readOnly).toBe(true));
    expect(chip()).toBe('只读 · 你是查看者');
    patch({ myRole: 'editor', archived: true });
    await waitFor(() => expect(chip()).toBe('只读 · 论文已归档'));
    expect(view.state.readOnly).toBe(true);
    patch({ archived: false });
    await waitFor(() => expect(view.state.readOnly).toBe(false));
    expect(chip()).toBeNull();
    expect(view.state.doc.toString()).toBe(MAIN);
  });

  it('a file someone else deleted while I was in it: a notice instead of main.tex, and its unsaved text can be saved as a new file', async () => {
    ws = setupWorkspace({ files: { 'main.tex': MAIN, 'sec/chapter.tex': 'Chapter.' } });
    await opened(ws, 'main.tex');
    const chapter = ws.fileId('sec/chapter.tex');
    act(() => ws!.bus.openFile(chapter));
    await opened(ws, 'sec/chapter.tex');
    const created: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      created.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ file: { id: 9, path: 'chapter (恢复的副本).tex', kind: 'text', size: 1, contentHash: null, updatedAt: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    // Bob deletes it (the projects feature patches the tree from filetree.changed).
    act(() => {
      dispatchServerEvent({ type: 'filetree.changed', projectId: 1, changes: [{ op: 'remove', fileId: chapter }], by: BOB.id });
      ws!.qc.setQueryData<ProjectDetail>(qk.project(1), d => ({ ...d!, files: d!.files.filter(f => f.id !== chapter) }));
    });
    const notice = await screen.findByTestId('editor-gone');
    expect(notice.textContent).toContain('chapter.tex 已被 Bob 删除');
    expect(useEditorStore.getState().currentFileId).toBeNull();
    expect(screen.getByRole('button', { name: '打开 main.tex' })).toBeTruthy();
    // Keys typed now reach no file; main.tex is untouched.
    fireEvent.keyDown(ws.view().contentDOM, { key: 'Z' });
    expect(ws.collab.doc(1).getText('content').toString()).toBe(MAIN);
    // With text the server had not taken (the session's unsynced count), the notice offers to keep it.
    act(() => {
      useEditorStore.getState().setGone({ ...useEditorStore.getState().gone!, unsavedText: 'Chapter. typed offline' });
    });
    expect(notice.textContent).toContain('还有没同步到服务器的修改');
    fireEvent.click(screen.getByRole('button', { name: '另存为新文件' }));
    await waitFor(() => expect(created).toEqual([{ path: 'chapter (恢复的副本).tex', kind: 'text', text: 'Chapter. typed offline' }]));
    vi.unstubAllGlobals();
  });

  it('recoveryPath: next to the deleted file while its folder exists, numbered when taken', () => {
    expect(recoveryPath('sec/chapter.tex', [{ path: 'sec', kind: 'folder' }])).toBe('sec/chapter (恢复的副本).tex');
    expect(recoveryPath('sec/chapter.tex', [])).toBe('chapter (恢复的副本).tex');
    expect(recoveryPath('a.tex', [{ path: 'a (恢复的副本).tex', kind: 'text' }])).toBe('a (恢复的副本 2).tex');
  });

  it('opens the spelling menu on a misspelled word and applies the choice', async () => {
    ws = setupWorkspace({ files: { 'main.tex': 'Thsi is it' }, spellLang: 'en' });
    await opened(ws, 'main.tex');
    const view = ws.view();
    // The session opened the menu through EditorPane: simulate the request the extension makes.
    act(() => {
      view.dispatch({ selection: { anchor: 1 } });
    });
    spell.suggest.mockResolvedValue(['This', 'Thai']);
    const word = { from: 0, to: 4, text: 'Thsi' };
    act(() => openSpellMenu!({ view, word, x: 10, y: 10 }));
    await screen.findByTestId('spell-suggestion-0');
    expect(screen.getByTestId('spell-suggestion-0').textContent).toBe('This');
    act(() => fireEvent.click(screen.getByTestId('spell-suggestion-0')));
    expect(ws.text()).toBe('This is it');
    act(() => openSpellMenu!({ view, word: { from: 8, to: 10, text: 'it' }, x: 0, y: 0 }));
    await screen.findByTestId('spell-learn');
    act(() => fireEvent.click(screen.getByTestId('spell-learn')));
    expect(spell.learn).toHaveBeenCalledWith('it');
  });

  it('shows the word count of the current file', async () => {
    ws = setupWorkspace({ files: { 'main.tex': MAIN } });
    await opened(ws, 'main.tex');
    act(() => useEditorStore.getState().openWordCount(1));
    const dialog = await screen.findByTestId('word-count');
    expect(dialog.textContent).toContain('英文单词');
    // Intro, Hello, world, Method, Details: heading words count too (as in Overleaf's counter); 2 headings.
    expect(dialog.textContent).toMatch(/英文单词5/);
    expect(dialog.textContent).toMatch(/节标题2/);
  });

  it('shows the selection actions other features register, enabled by their `when`', async () => {
    const run = vi.fn();
    // Registered in the "wrong" order (chunks load in any order): 批注 still comes first (DESIGN §2.4).
    registerEditorMenuItem({ id: T.sendToChannel, label: '发到频道', when: ({ hasSelection }) => hasSelection, run: vi.fn() });
    registerEditorMenuItem({ id: T.addComment, label: '批注', when: ({ hasSelection }) => hasSelection, run });
    ws = setupWorkspace({ files: { 'main.tex': MAIN } });
    await opened(ws, 'main.tex');
    const button = () => screen.getByRole('button', { name: '批注' }) as HTMLButtonElement;
    const toolbar = screen.getByRole('toolbar', { name: '格式' });
    const labels = [...toolbar.querySelectorAll('button')].map(b => b.textContent).filter(t => t === '批注' || t === '发到频道');
    expect(labels).toEqual(['批注', '发到频道']);
    expect(button().disabled).toBe(true);
    act(() => ws!.view().dispatch({ selection: { anchor: 0, head: 10 } }));
    await waitFor(() => expect(button().disabled).toBe(false));
    act(() => fireEvent.click(button()));
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ fileId: 1, from: 0, to: 10, role: 'editor' }));
  });

  it('waits for the workspace session and bus (ProjectPage creates them after its first render)', () => {
    const { container, unmount } = render(<><EditorPane projectId={1} /><OutlinePanel projectId={1} /></>);
    expect(container.querySelector('.lt-editor[aria-busy="true"] .lt-skeleton')).not.toBeNull();
    expect(screen.getByRole('region', { name: '大纲' }).getAttribute('aria-busy')).toBe('true');
    expect(container.querySelector('.cm-editor')).toBeNull();
    unmount();
  });

  it('follows whoever my presence `following` names (top bar, ?follow= link) and shows the banner', async () => {
    ws = setupWorkspace({ files: { 'main.tex': MAIN, 'intro.tex': 'x' } });
    act(() => {
      ws!.collab.addPeer(BOB, { fileId: 2, section: { number: '1', title: 'Intro', level: 4, line: 1 }, mode: 'editing' });
    });
    await opened(ws, 'main.tex');
    // What ProjectPage (WP3) does for ?follow=2, and the top bar's avatars and 👁 menu.
    act(() => ws!.collab.presence.setLocal({ following: 2, followPaused: false }));
    await waitFor(() => expect(screen.getByTestId(T.followBanner).textContent).toContain('正在跟随 Bob · §1'));
    await opened(ws, 'intro.tex');
    expect(ws.collab.presence.awareness.getLocalState()).toMatchObject({ following: 2, followPaused: false });
  });
});
