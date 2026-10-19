import { fireEvent, screen, waitFor, within, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CollabSessionContext, EditorBusContext } from '../../../app/contexts.ts';
import type { EditorBus } from '../../../app/contracts.ts';
import { qk } from '../../../app/query.ts';
import { T } from '../../../app/testids.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { clearToasts } from '../../../app/ui/index.ts';
import { useWorkspace } from '../store.ts';
import { apiError, buildView, detail, file, newQueryClient, renderUi, signIn, stubApi } from '../test-helpers.tsx';
import { FileTreePanel } from './FileTreePanel.tsx';

const P = 7;

function fakeBus() {
  const listeners = new Set<(c: { fileId: number; line: number; column: number; section: null }) => void>();
  const bus = {
    openFile: vi.fn(),
    getCursor: () => null,
    onCursor: (cb: (c: { fileId: number; line: number; column: number; section: null }) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getView: () => null,
    getSelection: () => null, sectionAt: () => null,
    requestCompile: vi.fn(),
    showInPdf: vi.fn(),
  } satisfies EditorBus;
  return { bus, moveTo: (fileId: number) => listeners.forEach(cb => cb({ fileId, line: 1, column: 1, section: null })) };
}

function setup(over: Parameters<typeof detail>[1] = {}, session = new FakeCollabSession(P), qc = newQueryClient()) {
  qc.setQueryData(qk.project(P), detail(P, over));
  const { bus, moveTo } = fakeBus();
  const r = renderUi(
    <CollabSessionContext.Provider value={session}>
      <EditorBusContext.Provider value={bus}>
        <FileTreePanel projectId={P} />
      </EditorBusContext.Provider>
    </CollabSessionContext.Provider>,
    { qc },
  );
  return { ...r, bus, moveTo, session };
}

beforeEach(() => {
  signIn();
  localStorage.clear();
  useWorkspace.setState({ projectId: P, command: null, pendingOpen: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => clearToasts());
});

describe('FileTreePanel', () => {
  test('rows by path with test ids, folders first; clicking a text file opens it in the editor, the editor file is selected', async () => {
    const { bus, moveTo } = setup();
    const rows = screen.getAllByRole('treeitem').map(r => r.getAttribute('data-testid'));
    expect(rows).toEqual([T.fileItem('sections'), T.fileItem('sections/intro.tex'), T.fileItem('fig.png'), T.fileItem('main.tex')]);
    fireEvent.click(screen.getByTestId(T.fileItem('sections/intro.tex')));
    expect(bus.openFile).toHaveBeenCalledWith(3);
    act(() => moveTo(1));
    await waitFor(() => expect(screen.getByTestId(T.fileItem('main.tex')).getAttribute('aria-selected')).toBe('true'));
  });

  test('errors of the latest build: counted per file from the log summary, summed on a collapsed folder', async () => {
    const api = stubApi({
      'GET /api/projects/7/builds/b9/files/log.json': {
        entries: [
          { level: 'error', fileId: 3 }, { level: 'error', fileId: 3 }, { level: 'warning', fileId: 1 }, { level: 'error', fileId: null },
        ],
        errors: 3, warnings: 1, typesetting: 0, truncated: false, rawBytes: 10,
      },
    });
    const qc = newQueryClient();
    qc.setQueryData(qk.compile(P), { build: buildView(P, { buildId: 'b9', outcome: 'errors', errors: 3 }), job: null, state: null, worker: 'up' });
    setup({}, new FakeCollabSession(P), qc);
    const intro = screen.getByTestId(T.fileItem('sections/intro.tex'));
    await waitFor(() => expect(within(intro).getByRole('img', { name: '上次编译有 2 个错误' }).textContent).toBe('2'));
    expect(api.calls.map(c => `${c.key}?${c.url.searchParams}`)).toEqual(['GET /api/projects/7/builds/b9/files/log.json?view=summary']);
    expect(within(screen.getByTestId(T.fileItem('main.tex'))).queryByRole('img', { name: /个错误/ })).toBeNull();
    fireEvent.click(screen.getByTestId(T.fileItem('sections')));
    expect(within(screen.getByTestId(T.fileItem('sections'))).getByRole('img', { name: '上次编译有 2 个错误' })).toBeTruthy();
  });

  test('a build without errors asks for no log and shows no counts', () => {
    const api = stubApi({});
    const qc = newQueryClient();
    qc.setQueryData(qk.compile(P), { build: buildView(P), job: null, state: null, worker: 'up' });
    setup({}, new FakeCollabSession(P), qc);
    expect(screen.queryByRole('img', { name: /个错误/ })).toBeNull();
    expect(api.calls).toEqual([]);
  });

  test('a collapsed folder hides its files and is remembered', () => {
    setup();
    fireEvent.click(screen.getByTestId(T.fileItem('sections')));
    expect(screen.queryByTestId(T.fileItem('sections/intro.tex'))).toBeNull();
    expect(JSON.parse(localStorage.getItem(`lt.ws.${P}.collapsed`)!)).toEqual(['sections']);
  });

  test('new file: inline name, POST with the folder of the selection, added to the tree and opened', async () => {
    const api = stubApi({
      'POST /api/projects/7/files': ({ json }: { json: unknown }) => ({ file: file(9, (json as { path: string }).path) }),
    });
    const { bus } = setup();
    fireEvent.click(screen.getByTestId(T.fileItem('sections/intro.tex')));
    fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
    const input = screen.getByRole('textbox', { name: /新文件的名字/ });
    fireEvent.change(input, { target: { value: 'method.tex' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId(T.fileItem('sections/method.tex'))).toBeTruthy());
    expect(api.calls.find(c => c.key === 'POST /api/projects/7/files')?.json).toEqual({ path: 'sections/method.tex', kind: 'text' });
    expect(bus.openFile).toHaveBeenCalledWith(9);
  });

  test('invalid names are refused before any request', () => {
    const api = stubApi({});
    setup();
    fireEvent.click(screen.getByRole('button', { name: '新建文件夹' }));
    const input = screen.getByRole('textbox', { name: /新文件夹的名字/ });
    fireEvent.change(input, { target: { value: '..' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(api.calls).toEqual([]);
    expect(screen.getByRole('textbox', { name: /新文件夹的名字/ })).toBeTruthy();
  });

  test('rename with F2 sends the new path; a conflict keeps the field and says why', async () => {
    const api = stubApi({ 'PATCH /api/files/3': apiError(409, 'conflict', '已有同名文件：sections/a.tex') });
    setup();
    const row = screen.getByTestId(T.fileItem('sections/intro.tex'));
    fireEvent.keyDown(row, { key: 'F2' });
    const input = screen.getByRole('textbox', { name: '重命名 intro.tex' });
    fireEvent.change(input, { target: { value: 'a.tex' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getAllByText('已有同名文件：sections/a.tex').length).toBeGreaterThan(0));
    expect(api.calls[0]).toMatchObject({ key: 'PATCH /api/files/3', json: { path: 'sections/a.tex' } });
    api.on('PATCH /api/files/3', { files: [file(3, 'sections/a.tex')] });
    fireEvent.keyDown(screen.getByRole('textbox', { name: '重命名 intro.tex' }), { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId(T.fileItem('sections/a.tex'))).toBeTruthy());
  });

  test('delete asks first; the main file cannot be deleted from the menu', async () => {
    const api = stubApi({ 'DELETE /api/files/3': { deletedIds: [3] } });
    setup();
    fireEvent.contextMenu(screen.getByTestId(T.fileItem('main.tex')));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '删除' }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.keyDown(menu, { key: 'Escape' });
    fireEvent.keyDown(screen.getByTestId(T.fileItem('sections/intro.tex')), { key: 'Delete' });
    const dialog = await screen.findByRole('dialog', { name: '删除文件' });
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(screen.queryByTestId(T.fileItem('sections/intro.tex'))).toBeNull());
    expect(api.calls.map(c => c.key)).toEqual(['DELETE /api/files/3']);
  });

  test('upload: an existing name asks to replace, then sends overwrite=1', async () => {
    let n = 0;
    const api = stubApi({
      'POST /api/projects/7/upload': ({ form }: { form: FormData | null }) =>
        form?.get('overwrite') === '1' ? { file: file(4, 'fig.png', 'binary'), replaced: true } : (n++, apiError(409, 'conflict', '已有同名文件：fig.png', { path: 'fig.png', fileId: 4 })),
    });
    setup();
    const input = screen.getByTestId('file-upload-input') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([new Uint8Array([1, 2])], 'fig.png', { type: 'image/png' })] } });
    const dialog = await screen.findByRole('dialog', { name: '文件已存在' });
    fireEvent.click(within(dialog).getByRole('button', { name: '替换' }));
    await waitFor(() => expect(api.calls.filter(c => c.key === 'POST /api/projects/7/upload')).toHaveLength(2));
    expect(n).toBe(1);
    const second = api.calls.at(-1)!.form!;
    expect(second.get('dir')).toBe('');
    expect(second.get('overwrite')).toBe('1');
  });

  test('dragging a file onto a folder moves it there', async () => {
    const api = stubApi({ 'PATCH /api/files/1': { files: [file(1, 'sections/main.tex')] } });
    setup();
    const data = new Map<string, string>();
    const dt = { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? '', get types() { return [...data.keys()]; }, files: [], effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(screen.getByTestId(T.fileItem('main.tex')), { dataTransfer: dt });
    fireEvent.dragOver(screen.getByTestId(T.fileItem('sections')), { dataTransfer: dt });
    fireEvent.drop(screen.getByTestId(T.fileItem('sections')), { dataTransfer: dt });
    await waitFor(() => expect(api.calls[0]).toMatchObject({ key: 'PATCH /api/files/1', json: { path: 'sections/main.tex' } }));
  });

  test('presence: avatars of the people in a file (not mine); a folded folder shows the people inside; click follows', async () => {
    const session = new FakeCollabSession(P);
    session.addPeer({ id: 2, name: '张三', colorIndex: 1 }, { fileId: 3, mode: 'editing', lastInputAt: Date.now() });
    session.presence.setLocal({ fileId: 3 });
    setup({}, session);
    expect(await screen.findByTestId(T.fileAvatar('sections/intro.tex', 2))).toBeTruthy();
    expect(screen.queryByTestId(T.fileAvatar('sections/intro.tex', 1))).toBeNull();
    fireEvent.click(screen.getByTestId(T.fileItem('sections')));
    expect(await screen.findByTestId(T.fileAvatar('sections', 2))).toBeTruthy();
    fireEvent.click(screen.getByTestId(T.fileAvatar('sections', 2)));
    expect(session.presence.awareness.getLocalState()).toMatchObject({ following: 2, followPaused: false });
    session.destroy();
  });

  test('viewers get no actions and no dragging', () => {
    setup({ myRole: 'viewer' });
    expect(screen.queryByRole('button', { name: '新建文件' })).toBeNull();
    expect(screen.getByTestId(T.fileItem('main.tex')).getAttribute('draggable')).toBe('false');
  });

  test('the menubar command 新建文件 opens the name field', () => {
    setup();
    act(() => useWorkspace.getState().send('new-file'));
    expect(screen.getByRole('textbox', { name: /新文件的名字/ })).toBeTruthy();
  });
});
