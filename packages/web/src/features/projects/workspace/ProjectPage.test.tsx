// ProjectPage (ARCH §8.2, §8.13; DESIGN §2.4, §2.10, §4.17): opening in parallel — the queries are
// prefetched and the last file is opened before the project has even arrived; the session's lifetime; the
// top bar with the connection indicator left of the people; leaving on `project.removed`; the phone mode.

import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { lastFileKey } from '../../../app/browser-keys.ts';
import type { EditorBus, EditorModule } from '../../../app/contracts.ts';
import { qk } from '../../../app/query.ts';
import { noteServerTime, resetServerClockForTests } from '../../../app/server-clock.ts';
import { dispatchServerEvent } from '../../../app/sse.ts';
import { useNet } from '../../../app/stores/net.ts';
import { T } from '../../../app/testids.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { clearToasts } from '../../../app/ui/index.ts';
import { useWorkspace } from '../store.ts';
import { buildView, detail, newQueryClient, renderUi, signIn, stubApi } from '../test-helpers.tsx';
import { ProjectPage, workspaceDeps } from './ProjectPage.tsx';

vi.mock('./modules.ts', () => ({
  EditorPane: () => <div data-testid="stub-editor" />,
  OutlinePanel: () => <div data-testid="stub-outline" />,
  PdfPane: () => <div data-testid="stub-pdf" />,
  ProjectChatPanel: ({ topicId, variant, onCollapse }: { topicId: number; variant: string; onCollapse?: () => void }) => (
    <div data-testid="stub-chat">{`${variant}:${topicId}`}{onCollapse && <button type="button" data-testid="stub-chat-collapse" onClick={onCollapse} />}</div>
  ),
  ReviewPanel: () => <div data-testid="stub-review" />,
  loadEditorModule: () => Promise.reject(new Error('replaced in workspaceDeps')),
}));

const P = 7;

function fakeBus(): EditorBus {
  return {
    openFile: vi.fn(), getCursor: () => null, onCursor: () => () => {}, getView: () => null, getSelection: () => null, sectionAt: () => null,
    requestCompile: vi.fn(), showInPdf: vi.fn(),
  };
}

function setViewport(width: number, height: number): void {
  (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });
}

/** A promise with its resolver, to hold a response back. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => (resolve = r));
  return { promise, resolve };
}

const original = { ...workspaceDeps };
let sessions: FakeCollabSession[];

beforeEach(() => {
  signIn();
  localStorage.clear();
  useNet.getState().reset();
  useWorkspace.setState({ projectId: null, command: null, pendingOpen: null, narrowPane: 'editor' });
  sessions = [];
  workspaceDeps.createSession = projectId => {
    const s = new FakeCollabSession(projectId, { files: { 3: 'intro' } });
    vi.spyOn(s, 'openFile');
    vi.spyOn(s, 'destroy');
    sessions.push(s);
    return s;
  };
  workspaceDeps.loadEditor = async () => ({ createEditorBus: fakeBus, EditorPane: () => null, OutlinePanel: () => null }) as EditorModule;
  setViewport(1920, 1080);
});

afterEach(() => {
  Object.assign(workspaceDeps, original);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  act(() => clearToasts());
});

describe('ProjectPage', () => {
  test('on mount: the project, threads and compile queries go out together, and the last file opens before the project arrives', async () => {
    localStorage.setItem(lastFileKey(P), '3');
    const project = deferred<unknown>();
    const api = stubApi({
      [`GET /api/projects/${P}`]: () => project.promise,
      [`GET /api/projects/${P}/threads`]: { threads: [] },
      [`GET /api/projects/${P}/compile`]: { build: null, job: null, state: { dirty: false, autoAt: null }, worker: 'up' },
      'GET /api/channels': { channels: [] },
    });
    const { qc } = renderUi(<ProjectPage projectId={P} />, { qc: newQueryClient() });

    await waitFor(() => expect(sessions[0]?.openFile).toHaveBeenCalledWith(3));
    const keys = api.calls.map(c => c.key);
    expect(keys).toEqual(expect.arrayContaining([`GET /api/projects/${P}`, `GET /api/projects/${P}/threads`, `GET /api/projects/${P}/compile`]));
    expect(api.calls.find(c => c.key === `GET /api/projects/${P}/threads`)!.url.searchParams.get('status')).toBe('all');
    expect(sessions).toHaveLength(1);
    expect(qc.getQueryData(qk.project(P))).toBeUndefined();   // still on its way

    project.resolve({ project: detail(P, { name: '主稿 v3' }) });
    expect(await screen.findByText('主稿 v3')).toBeTruthy();
    expect(screen.getByTestId('stub-chat').textContent).toBe(`column:${100 + P}`);
    expect(qc.getQueryData(qk.threads(P))).toEqual([]);
  });

  test('without a remembered file nothing is opened early; a junk value is ignored', async () => {
    localStorage.setItem(lastFileKey(P), 'abc');
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] } });
    renderUi(<ProjectPage projectId={P} />);
    await screen.findByText(`论文 ${P}`);
    expect(sessions[0]!.openFile).not.toHaveBeenCalled();
  });

  test('a remembered file that the cached tree no longer has (or that is not text) is not opened early', async () => {
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] } });
    for (const remembered of ['99', '4']) {   // deleted; fig.png
      localStorage.setItem(lastFileKey(P), remembered);
      const qc = newQueryClient();
      qc.setQueryData(qk.project(P), detail(P));
      const { unmount } = renderUi(<ProjectPage projectId={P} />, { qc });
      await screen.findByText(`论文 ${P}`);
      expect(sessions.at(-1)!.openFile).not.toHaveBeenCalled();
      unmount();
    }
  });

  test('the top bar compares other people\'s server-stamped lastInputAt with the server\'s now (local clock 3 min fast)', async () => {
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] } });
    noteServerTime(Date.now() - 180_000);
    try {
      const { unmount } = renderUi(<ProjectPage projectId={P} />);
      await screen.findByText(`论文 ${P}`);
      act(() => {
        // Stamped by the server just now: in the local clock that is 3 min ago.
        sessions[0]!.addPeer({ id: 2, name: '张三', colorIndex: 1 }, { mode: 'editing', lastInputAt: Date.now() - 180_000, fileId: 3 });
      });
      await screen.findByTestId(T.presenceAvatar(2));
      expect(screen.getByText('● 1 人在编辑')).toBeTruthy();
      unmount();
    } finally {
      resetServerClockForTests();
    }
  });

  test('the top bar: connection quality sits left of the people here; the session goes with the page', async () => {
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] } });
    const { unmount } = renderUi(<ProjectPage projectId={P} />);
    await screen.findByText(`论文 ${P}`);
    // The editor panel keeps the skip link's id but not T.editor as its test id (the editor host has that).
    expect(document.getElementById('editor')?.getAttribute('data-testid')).toBe('workspace-panel-editor');
    const s = sessions[0]!;
    act(() => {
      s.addPeer({ id: 2, name: '张三', colorIndex: 1 }, { mode: 'editing', lastInputAt: Date.now(), fileId: 3 });
    });
    const people = await screen.findByTestId(T.presenceAvatar(2));
    act(() => {
      useNet.getState().setTransportUp(true);
      useNet.getState().recordRtt(42);
    });
    const indicator = screen.getByRole('img', { name: '延迟 42 ms · 良好' });
    expect(indicator.closest('.lt-ws-top-right')).toBeTruthy();
    expect(indicator.compareDocumentPosition(people) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('● 1 人在编辑')).toBeTruthy();
    act(() => useNet.getState().setTransportUp(false));
    expect(screen.getByRole('img', { name: '离线' })).toBeTruthy();

    unmount();
    expect(s.destroy).toHaveBeenCalledTimes(1);
  });

  test('folding the discussion leaves a "展开讨论" button over the PDF with the topic\'s unread count', async () => {
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] } });
    const qc = newQueryClient();
    qc.setQueryData(qk.topics(10), [{ id: 100 + P, unread: 4 }]);
    renderUi(<ProjectPage projectId={P} />, { qc });
    await screen.findByText(`论文 ${P}`);
    expect(screen.getByTestId('stub-chat')).toBeTruthy();   // open by default from 1600 up
    expect(screen.queryByRole('button', { name: '展开讨论' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '收起讨论栏' }));
    const fab = await screen.findByRole('button', { name: '展开讨论' });
    expect(screen.getByTestId('workspace-pdf').contains(fab)).toBe(true);
    expect(fab.classList.contains('lt-overlay')).toBe(true);
    expect(fab.textContent).toContain('4');
    fireEvent.click(fab);
    expect(await screen.findByTestId('stub-chat')).toBeTruthy();
  });

  test('the inline discussion column gets the header\'s ⇥ (onCollapse = the top bar\'s toggle); the overlay does not', async () => {
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] } });
    const { unmount } = renderUi(<ProjectPage projectId={P} />);
    await screen.findByText(`论文 ${P}`);
    fireEvent.click(screen.getByTestId('stub-chat-collapse'));
    expect(await screen.findByRole('button', { name: '展开讨论' })).toBeTruthy();
    expect(screen.queryByTestId('stub-chat')).toBeNull();
    expect(useWorkspace.getState().prefs.chatOpen).toBe(false);
    unmount();
    // 900–1199: the discussion is an overlay, which closes its own way.
    setViewport(1000, 900);
    try {
      renderUi(<ProjectPage projectId={P} />);
      await screen.findByText(`论文 ${P}`);
      fireEvent.click(screen.getByRole('button', { name: '打开讨论栏' }));
      expect(await screen.findByTestId('stub-chat')).toBeTruthy();
      expect(screen.queryByTestId('stub-chat-collapse')).toBeNull();
    } finally {
      setViewport(1920, 1080);
    }
  });

  test('project.removed for this paper: a toast and back to the paper list', async () => {
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] }, 'GET /api/projects': { projects: [] } });
    const { loc, qc } = renderUi(<ProjectPage projectId={P} />, { path: `/p/${P}` });
    await screen.findByText(`论文 ${P}`);
    act(() => dispatchServerEvent({ type: 'project.removed', projectId: P + 1, reason: 'deleted' }, qc));
    expect(loc.history?.at(-1)).toBe(`/p/${P}`);
    act(() => dispatchServerEvent({ type: 'project.removed', projectId: P, reason: 'access_revoked' }, qc));
    await waitFor(() => expect(loc.history?.at(-1)).toBe('/projects'));
    expect(document.querySelector('.lt-toast-message')?.textContent).toBe('你已经不能访问这篇论文');
  });

  test('offline: the network failing keeps the workspace on the cached detail, and the last file still opens', async () => {
    localStorage.setItem(lastFileKey(P), '3');
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    const qc = newQueryClient();
    qc.setQueryData(qk.project(P), detail(P, { name: '离线也能开' }));
    await qc.invalidateQueries({ queryKey: qk.project(P) });   // stale: the page refetches and fails
    renderUi(<ProjectPage projectId={P} />, { qc });
    expect(await screen.findByText('离线也能开')).toBeTruthy();
    await waitFor(() => expect(qc.getQueryState(qk.project(P))?.status).toBe('error'));
    expect(screen.queryByText('打不开这篇论文')).toBeNull();
    expect(screen.getByTestId('workspace')).toBeTruthy();
    expect(sessions[0]!.openFile).toHaveBeenCalledWith(3);
  });

  test('the feature keeps project lists and details in the persisted query cache', async () => {
    const { isPersistedQueryKey } = await import('../../../app/query.ts');
    await import('../index.ts');
    expect(isPersistedQueryKey(qk.project(P))).toBe(true);
    expect(isPersistedQueryKey(qk.projects({ deleted: '1' }))).toBe(true);
    expect(isPersistedQueryKey(qk.compile(P))).toBe(false);
  });

  test('a paper that cannot be opened says so', async () => {
    stubApi({ 'GET /api/channels': { channels: [] } });   // GET /api/projects/7 → 404
    renderUi(<ProjectPage projectId={P} />);
    expect(await screen.findByText('打不开这篇论文')).toBeTruthy();
  });

  test('the rail: a click on the selected tab folds the panel; Mod+Shift+F opens the search', async () => {
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] } });
    renderUi(<ProjectPage projectId={P} />);
    await screen.findByText(`论文 ${P}`);
    const files = screen.getByRole('tab', { name: '文件' });
    expect(files.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(files);
    expect(files.getAttribute('aria-selected')).toBe('false');
    fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true });
    expect(screen.getByRole('tab', { name: '搜索' }).getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByRole('region', { name: '全项目搜索' })).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(`lt.ws.${P}`)!)).toMatchObject({ railTab: 'search', railOpen: true });
  });

  test('keyboard regions (DESIGN §6.2): the skip link "跳到编辑器" comes first, F6 / Shift+F6 cycle 顶栏 → rail → 文件面板 → 编辑器 → PDF → 讨论栏', async () => {
    // happy-dom lays nothing out: every element counts as on screen.
    const shown = vi.spyOn(HTMLElement.prototype, 'checkVisibility').mockReturnValue(true);
    onTestFinished(() => shown.mockRestore());
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] } });
    workspaceDeps.loadEditor = async () => ({
      createEditorBus: fakeBus,
      EditorPane: () => null,
      OutlinePanel: () => null,
    }) as unknown as EditorModule;
    renderUi(<ProjectPage projectId={P} />);
    await screen.findByText(`论文 ${P}`);
    // Stand-ins for the editor's and the PDF pane's own elements (their chunks are stubbed here).
    const cm = document.createElement('div');
    cm.className = 'cm-content';
    cm.contentEditable = 'true';
    screen.getByTestId('workspace-editor').append(cm);
    const pdfBar = document.createElement('div');
    pdfBar.className = 'lt-pdf-toolbar';
    screen.getByTestId('workspace-pdf').append(pdfBar);

    const skip = screen.getByRole('link', { name: '跳到编辑器' });
    const workspace = screen.getByTestId('workspace');
    expect(workspace.querySelector('a, button')).toBe(skip);
    fireEvent.click(skip);
    expect(document.activeElement).toBe(cm);

    const at = () => document.activeElement as HTMLElement;
    fireEvent.keyDown(at(), { key: 'F6' });
    expect(at().className).toContain('lt-pdf-toolbar');
    fireEvent.keyDown(at(), { key: 'F6' });
    expect(at().className).toContain('lt-ws-chat');
    fireEvent.keyDown(at(), { key: 'F6' });
    expect(at().className).toContain('lt-ws-top');
    fireEvent.keyDown(at(), { key: 'F6' });
    expect(at().className).toContain('lt-ws-rail');
    fireEvent.keyDown(at(), { key: 'F6' });
    expect(at().className).toContain('lt-ws-railpanel');
    fireEvent.keyDown(at(), { key: 'F6', shiftKey: true });
    expect(at().className).toContain('lt-ws-rail');
    fireEvent.keyDown(at(), { key: 'F6', shiftKey: true });
    expect(at().className).toContain('lt-ws-top');
  });

  test('?logs=1 shows the PDF pane (which opens its log panel) when the layout hid it', async () => {
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] } });
    localStorage.setItem(`lt.ws.${P}`, JSON.stringify({ railTab: 'files', railOpen: true, chatOpen: false, layout: 'editor' }));
    const { loc } = renderUi(<ProjectPage projectId={P} />, { path: `/p/${P}` });
    await screen.findByText(`论文 ${P}`);
    expect(screen.queryByTestId('stub-pdf')).toBeNull();
    act(() => loc.navigate(`/p/${P}?logs=1`));
    expect(await screen.findByTestId('stub-pdf')).toBeTruthy();
    expect(useWorkspace.getState().prefs.layout).toBe('split');

    // Once per link: hiding the PDF again afterwards sticks.
    act(() => useWorkspace.getState().setPrefs({ layout: 'editor' }));
    expect(screen.queryByTestId('stub-pdf')).toBeNull();
  });

  test('?logs=1 on a narrow screen switches to the PDF pane', async () => {
    setViewport(800, 900);
    stubApi({ [`GET /api/projects/${P}`]: { project: detail(P) }, 'GET /api/channels': { channels: [] } });
    renderUi(<ProjectPage projectId={P} />, { path: `/p/${P}?logs=1` });
    expect(await screen.findByTestId('stub-pdf')).toBeTruthy();
    expect(useWorkspace.getState().narrowPane).toBe('pdf');
  });

  test('below 600 the phone reading mode: PDF and discussion tabs, no collaboration session', async () => {
    setViewport(390, 844);
    const editing = { userId: 2, name: '张三', colorIndex: 1, fileId: 1, filePath: 'main.tex', section: null, line: 3, mode: 'editing',
      pdfOpen: false, following: null, tabs: 1, lastInputAt: Date.now() };
    stubApi({
      [`GET /api/projects/${P}`]: { project: detail(P) },
      'GET /api/channels': { channels: [] },
      [`GET /api/projects/${P}/compile`]: { build: buildView(P, { finishedAt: Date.now() - 125_000 }), job: null, state: null, worker: 'up' },
      'GET /api/live': { projects: [{ projectId: P, channelId: 10, topicId: 107, projectName: 'x', userCount: 1, users: [editing] }] },
    });
    renderUi(<ProjectPage projectId={P} />);
    expect(await screen.findByTestId('workspace-mobile')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'PDF' }).getAttribute('aria-checked')).toBe('true');
    expect(await screen.findByTestId('stub-pdf')).toBeTruthy();
    // DESIGN §2.10: one status line at the bottom of the PDF tab.
    await waitFor(() => expect(screen.getByTestId('mobile-status').textContent).toBe('编译 ✓ 2 分钟前 · 1 人在编辑'));
    fireEvent.click(screen.getByRole('radio', { name: '讨论' }));
    expect(await screen.findByTestId('stub-chat')).toBeTruthy();
    expect(sessions).toHaveLength(0);
    expect(screen.queryByRole('img', { name: /延迟|离线/ })).toBeNull();
  });
});
