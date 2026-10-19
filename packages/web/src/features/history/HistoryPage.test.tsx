import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { dispatchServerEvent } from '../../app/sse.ts';
import { useSession } from '../../app/stores/session.ts';
import { userSummary } from '../../app/testing/fixtures.ts';
import { T } from '../../app/testids.ts';
import { clearToasts, Toaster } from '../../app/ui/index.ts';
import { HistoryPage } from './HistoryPage.tsx';
import { EMPTY_TREE_SHA } from './selection.ts';
import { useHistoryStore } from './store.ts';
import { commit, errorResponse, projectDetail, sha, stubHistoryServer, textDiff, type HistoryServerState } from './test-fixtures.ts';
import './index.ts';   // installs the history.commit handler

const P = 7;
const NOW = new Date(2026, 9, 15, 15, 0).getTime();
const today = (h: number, m: number) => new Date(2026, 9, 15, h, m).getTime();

function baseState(over: Partial<HistoryServerState> = {}): HistoryServerState {
  return {
    project: projectDetail(P),
    commits: [
      commit(3, { createdAt: today(10, 42), authorId: 1, coauthorIds: [2], additions: 1318, deletions: 257, sections: ['3.2 Setup', '4 Results'], label: '投稿版' }),
      commit(2, { createdAt: today(9, 15), authorId: 3, additions: 38, deletions: 0, sections: ['2 Related'], trigger: 'manual' }),
      commit(1, { createdAt: today(8, 0), authorId: null, trigger: 'import' }),
    ],
    dirtySince: today(11, 0),
    diffs: {
      [`${sha(2)}..${sha(3)}`]: [
        textDiff('sections/method.tex'),
        textDiff('figures/fig3.pdf', { status: 'A', binary: true, hunks: [], newSize: 131 * 1024 }),
      ],
      [`${sha(1)}..${sha(2)}`]: [textDiff('main.tex')],
      [`${EMPTY_TREE_SHA}..${sha(1)}`]: [textDiff('main.tex', { status: 'A' })],
      [`${sha(1)}..${sha(3)}`]: [textDiff('main.tex'), textDiff('sections/method.tex')],
    },
    files: {
      [`${sha(2)}:sections/method.tex`]: 'line one\nwith a single seed.\nend\n',
      [`${sha(3)}:sections/method.tex`]: 'line one\nwith three random seeds.\nend\n',
    },
    ...over,
  };
}

function renderPage(state: HistoryServerState, opts: { sha?: string | null } = {}) {
  const server = stubHistoryServer(state);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const loc = memoryLocation({ path: `/p/${P}/history`, record: true });
  const ui = render(
    <QueryClientProvider client={qc}>
      <Router hook={loc.hook}>
        <HistoryPage projectId={P} sha={opts.sha ?? null} />
      </Router>
      <Toaster />
    </QueryClientProvider>,
  );
  return { ...ui, server, qc, loc };
}

const entry = (n: number) => screen.getByTestId(T.commit(sha(n)));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  useSession.setState({ users: new Map([[1, userSummary(1, '张三')], [2, userSummary(2, '李四')], [3, userSummary(3, '王五')]]) });
  useHistoryStore.setState({ projectId: null, comparison: null, anchor: null, path: null, mode: 'unified' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  act(() => clearToasts());
});

describe('HistoryPage', () => {
  test('lists snapshots with time, sha, label, people and the change line; opens on the newest', async () => {
    const { loc } = renderPage(baseState());
    await waitFor(() => expect(entry(3)).toBeTruthy());
    expect(screen.getByRole('heading', { name: '主稿 v3 · 历史' })).toBeTruthy();
    const e3 = within(entry(3));
    expect(e3.getByText('10:42')).toBeTruthy();
    expect(e3.getByText(sha(3).slice(0, 7))).toBeTruthy();
    expect(e3.getByText('投稿版')).toBeTruthy();
    expect(e3.getByText('张三、李四')).toBeTruthy();
    expect(e3.getByText('+1,318 −257 · §3.2 §4')).toBeTruthy();
    expect(within(entry(1)).getByText('自动保存')).toBeTruthy();
    expect(within(entry(2)).getByRole('img', { name: '手动保存' })).toBeTruthy();
    expect(screen.getByText('今天')).toBeTruthy();

    // Newest selected, compared with the one before it; the URL follows.
    await waitFor(() => expect(entry(3).getAttribute('aria-selected')).toBe('true'));
    expect(loc.history?.at(-1)).toBe(`/p/${P}/history/${sha(3)}`);
    await waitFor(() => expect(screen.getByText('2 个文件 · +1 −1')).toBeTruthy());
    expect(screen.getByRole('option', { name: /figures\/fig3.pdf/ })).toBeTruthy();
  });

  test('the URL sha selects that snapshot; Shift+click selects a range', async () => {
    renderPage(baseState(), { sha: sha(2) });
    await waitFor(() => expect(entry(2).getAttribute('aria-selected')).toBe('true'));
    expect(entry(3).getAttribute('aria-selected')).toBe('false');
    await waitFor(() => expect(screen.getByText('1 个文件 · +1 −1')).toBeTruthy());

    fireEvent.click(entry(3), { shiftKey: true });
    await waitFor(() => expect(entry(3).getAttribute('aria-selected')).toBe('true'));
    expect(entry(2).getAttribute('aria-selected')).toBe('true');
    expect(entry(1).getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('listbox', { name: '快照' }).getAttribute('data-range')).toBe('true');
    expect(useHistoryStore.getState().comparison).toEqual({ from: sha(1), to: sha(3) });
    await waitFor(() => expect(screen.getByText('2 个文件 · +2 −2')).toBeTruthy());

    fireEvent.click(entry(1));
    expect(useHistoryStore.getState().comparison).toEqual({ from: EMPTY_TREE_SHA, to: sha(1) });
  });

  test('a binary file shows its size change instead of lines', async () => {
    renderPage(baseState());
    const fig = await screen.findByRole('option', { name: /figures\/fig3.pdf/ });
    fireEvent.click(fig);
    expect(await screen.findByText('新增（131 KB）')).toBeTruthy();
  });

  test('"有未快照的改动 [比较]" takes a snapshot and compares it', async () => {
    const fresh = commit(4, { createdAt: today(11, 5), trigger: 'manual' });
    const state = baseState({ snapshot: fresh, diffs: { ...baseState().diffs, [`${sha(3)}..${sha(4)}`]: [textDiff('main.tex')] } });
    const { server } = renderPage(state);
    const button = await screen.findByTestId(T.saveVersion);
    expect(screen.getByText('有未快照的改动')).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() => expect(server.requests.some(r => r.method === 'POST' && r.url.pathname.endsWith('/history/snapshot'))).toBe(true));
    await waitFor(() => expect(entry(4).getAttribute('aria-selected')).toBe('true'));
    await waitFor(() => expect(screen.queryByText('有未快照的改动')).toBeNull());
  });

  test('viewers see neither [比较] nor restore and label actions, only the download menu', async () => {
    renderPage(baseState({ project: projectDetail(P, { myRole: 'viewer' }) }));
    await waitFor(() => expect(entry(3).getAttribute('aria-selected')).toBe('true'));
    expect(screen.getByText('有未快照的改动')).toBeTruthy();
    expect(screen.queryByTestId(T.saveVersion)).toBeNull();
    expect(screen.queryByTestId(T.restore)).toBeNull();
    expect(screen.getByRole('button', { name: '更多' })).toBeTruthy();
  });

  test('restore: confirm dialog, whole paper → POST restore with the sha', async () => {
    const { server } = renderPage(baseState(), { sha: sha(2) });
    await waitFor(() => expect(entry(2).getAttribute('aria-selected')).toBe('true'));
    fireEvent.click(screen.getByTestId(T.restore));
    const dialog = await screen.findByRole('dialog', { name: '恢复到此版本' });
    expect(within(dialog).getByText(/把内容恢复成 09:15 的样子；现在的内容不会丢，仍然在历史里/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '恢复' }));
    await waitFor(() => expect(server.requests.find(r => r.url.pathname.endsWith('/history/restore'))?.body).toEqual({ sha: sha(2) }));
    // The toast, and its copy in the Toaster's live region.
    expect((await screen.findAllByText('已把论文恢复到 09:15 的版本')).length).toBeGreaterThan(0);
  });

  test('restore: only the ticked files (a rename sends both names)', async () => {
    const state = baseState({ dirtySince: null });
    state.diffs[`${sha(2)}..${sha(3)}`] = [
      textDiff('a.tex'),
      textDiff('new name.tex', { status: 'R', oldPath: 'old name.tex' }),
      textDiff('c.tex', { status: 'A' }),
    ];
    const { server } = renderPage(state, { sha: sha(2) });
    await waitFor(() => expect(entry(2).getAttribute('aria-selected')).toBe('true'));
    fireEvent.click(screen.getByTestId(T.restore));
    const dialog = await screen.findByRole('dialog', { name: '恢复到此版本' });
    fireEvent.click(within(dialog).getByLabelText('只恢复勾选的文件'));
    const restoreButton = within(dialog).getByRole('button', { name: '恢复' }) as HTMLButtonElement;
    expect(restoreButton.disabled).toBe(true);
    fireEvent.click(await within(dialog).findByLabelText(/new name\.tex → old name\.tex/));
    fireEvent.click(within(dialog).getByLabelText(/c\.tex（这个版本里没有，恢复后删除）/));
    fireEvent.click(restoreButton);
    await waitFor(() => expect(server.requests.find(r => r.url.pathname.endsWith('/history/restore'))?.body)
      .toEqual({ sha: sha(2), paths: ['old name.tex', 'new name.tex', 'c.tex'] }));
    // The snapshot taken first found nothing new (the stub answers { commit: null }): "now" is the head.
    const order = server.requests.map(r => `${r.method} ${r.url.pathname.replace(`/api/projects/${P}`, '')}${r.url.search}`)
      .filter(r => /snapshot|diff\?from=2|restore/.test(r));
    expect(order).toEqual(['POST /history/snapshot', `GET /history/diff?from=${sha(2)}&to=${sha(3)}`, 'POST /history/restore']);
  });

  test('restore of single files: edits the cached list does not know about are snapshotted first, then listed', async () => {
    // dirtySince is null in the list (it is not refreshed while someone edits elsewhere), yet there are edits.
    const fresh = commit(4, { createdAt: today(11, 5), trigger: 'manual' });
    const state = baseState({ snapshot: fresh, dirtySince: null });
    state.diffs[`${sha(2)}..${sha(4)}`] = [textDiff('intro.tex')];
    const { server } = renderPage(state, { sha: sha(2) });
    await waitFor(() => expect(entry(2).getAttribute('aria-selected')).toBe('true'));
    fireEvent.click(screen.getByTestId(T.restore));
    const dialog = await screen.findByRole('dialog', { name: '恢复到此版本' });
    expect(server.requests.some(r => r.url.pathname.endsWith('/history/snapshot'))).toBe(false);   // not for a whole-paper restore
    fireEvent.click(within(dialog).getByLabelText('只恢复勾选的文件'));
    fireEvent.click(await within(dialog).findByLabelText(/intro\.tex/));
    fireEvent.click(within(dialog).getByRole('button', { name: '恢复' }));
    await waitFor(() => expect(server.requests.find(r => r.url.pathname.endsWith('/history/restore'))?.body)
      .toEqual({ sha: sha(2), paths: ['intro.tex'] }));
    const order = server.requests.map(r => `${r.method} ${r.url.pathname.replace(`/api/projects/${P}`, '')}${r.url.search}`)
      .filter(r => /snapshot|diff\?from=2|restore/.test(r));
    expect(order).toEqual(['POST /history/snapshot', `GET /history/diff?from=${sha(2)}&to=${sha(4)}`, 'POST /history/restore']);
  });

  test('label: PUT with the trimmed label; the list shows it', async () => {
    const { server } = renderPage(baseState(), { sha: sha(2) });
    await waitFor(() => expect(entry(2).getAttribute('aria-selected')).toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: '打标签' }));
    const dialog = await screen.findByRole('dialog', { name: '打标签' });
    fireEvent.change(within(dialog).getByPlaceholderText('例如：投稿版'), { target: { value: '  初稿 ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(server.requests.find(r => r.method === 'PUT')?.body).toEqual({ label: '初稿' }));
    await waitFor(() => expect(within(entry(2)).getByText('初稿')).toBeTruthy());
  });

  test('a history.commit event shows the new snapshot', async () => {
    const state = baseState();
    const { qc } = renderPage(state);
    await waitFor(() => expect(entry(3)).toBeTruthy());
    const c4 = commit(4, { createdAt: today(12, 0), trigger: 'interval' });
    state.commits = [c4, ...state.commits];
    act(() => dispatchServerEvent({ type: 'history.commit', projectId: P, commit: c4 }, qc));
    await waitFor(() => expect(entry(4)).toBeTruthy());
    expect(within(entry(4)).getByRole('img', { name: '持续编辑时定时保存' })).toBeTruthy();
  });

  test('a sha older than the first page is fetched by sha with the first page: one round trip, no paging', async () => {
    const commits = Array.from({ length: 7 }, (_, i) => commit(7 - i, { createdAt: today(8, 7 - i) }));
    const { server, loc } = renderPage(baseState({ commits, pageSize: 2 }), { sha: sha(1) });
    await waitFor(() => expect(useHistoryStore.getState().comparison).toEqual({ from: EMPTY_TREE_SHA, to: sha(1) }));
    const paths = server.requests.map(r => r.url.pathname);
    // Both requests leave before either answer is used: the lookup is among the page's first requests.
    expect(paths.slice(0, 3)).toEqual(expect.arrayContaining([`/api/projects/${P}/history`, `/api/projects/${P}/history/commits/${sha(1)}`]));
    expect(paths.filter(p => p.endsWith('/history'))).toHaveLength(1);
    expect(server.requests.some(r => r.url.searchParams.has('before'))).toBe(false);
    expect(loc.history).toEqual([`/p/${P}/history`]);   // the URL keeps the linked sha
    // The diff of that snapshot, and its actions, although the list has not reached it.
    await waitFor(() => expect(server.requests.some(r => r.url.pathname.endsWith('/diff') && r.url.searchParams.get('to') === sha(1))).toBe(true));
    expect(screen.queryByTestId(T.commit(sha(1)))).toBeNull();
    expect(screen.getByRole('button', { name: '恢复到此版本' })).toBeTruthy();
    expect(screen.queryByText('正在查找这个版本…')).toBeNull();
  });

  test('labelling a linked snapshot the list has not reached updates its actions', async () => {
    const commits = Array.from({ length: 7 }, (_, i) => commit(7 - i, { createdAt: today(8, 7 - i) }));
    renderPage(baseState({ commits, pageSize: 2 }), { sha: sha(1) });
    fireEvent.click(await screen.findByRole('button', { name: '打标签' }));
    const dialog = await screen.findByRole('dialog', { name: '打标签' });
    fireEvent.change(within(dialog).getByPlaceholderText('例如：投稿版'), { target: { value: '初稿' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('button', { name: '改标签' })).toBeTruthy();
  });

  test('when the lookup by sha fails, the older pages are searched as far back as the history goes (no page cap)', async () => {
    // 60 snapshots, two per page: 30 requests, past the old cap of 20 pages. Shas differ in their first 7 digits.
    const commits = Array.from({ length: 60 }, (_, i) => 60 - i)
      .map(n => commit(n, { createdAt: today(8, 0) + n * 1000, sha: String(n).padStart(3, '0').repeat(14).slice(0, 40) }));
    const oldest = commits.at(-1)!.sha;
    const intercept = (method: string, url: URL) => (url.pathname.includes('/history/commits/') ? errorResponse(500, 'internal', '服务器出错了') : undefined);
    const { server, loc } = renderPage(baseState({ commits, pageSize: 2, intercept }), { sha: oldest });
    expect(await screen.findByText('正在查找这个版本…')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId(T.commit(oldest)).getAttribute('aria-selected')).toBe('true'), { timeout: 5000 });
    expect(server.requests.filter(r => r.url.pathname.endsWith('/history')).length).toBe(30);
    // The first page is 50; older ones are as large as the server allows.
    expect(server.requests.filter(r => r.url.pathname.endsWith('/history')).slice(0, 2).map(r => r.url.searchParams.get('limit'))).toEqual(['50', '100']);
    expect(loc.history).toEqual([`/p/${P}/history`]);   // the URL's sha was found: no rewrite to the newest
    expect(screen.queryByText('找不到这个版本，显示的是最新的快照')).toBeNull();
  });

  test('lookup and an older page both fail: the newest snapshot, one toast, no retry loop', async () => {
    const commits = Array.from({ length: 7 }, (_, i) => commit(7 - i, { createdAt: today(8, 7 - i) }));
    const intercept = (method: string, url: URL) =>
      method === 'GET' && (url.pathname.includes('/history/commits/') || (url.pathname.endsWith('/history') && url.searchParams.has('before')))
        ? errorResponse(500, 'internal', '服务器出错了')
        : undefined;
    const { server, loc } = renderPage(baseState({ commits, pageSize: 2, intercept }), { sha: sha(1) });
    await waitFor(() => expect(entry(7).getAttribute('aria-selected')).toBe('true'));
    expect(loc.history?.at(-1)).toBe(`/p/${P}/history/${sha(7)}`);
    expect((await screen.findAllByText('读取更早的快照失败，显示的是最新的快照')).length).toBeGreaterThan(0);
    await new Promise(r => setTimeout(r, 50));
    expect(server.requests.filter(r => r.url.searchParams.has('before')).length).toBe(1);
    // The end of the list offers a retry instead of loading by itself.
    expect(screen.getByText('读取更早的快照失败')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });

  test('the list fails to load: an error with [重试], not "no snapshots yet"', async () => {
    let fail = true;
    const intercept = (method: string, url: URL) =>
      fail && method === 'GET' && url.pathname.endsWith('/history') ? errorResponse(500, 'internal', '服务器出错了') : undefined;
    renderPage(baseState({ intercept }));
    expect(await screen.findByText('服务器出错了')).toBeTruthy();
    expect(screen.queryByText(/还没有快照/)).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(entry(3).getAttribute('aria-selected')).toBe('true'));
    expect(screen.queryByText('服务器出错了')).toBeNull();
  });

  test('no snapshots at all: the empty state', async () => {
    renderPage(baseState({ commits: [], dirtySince: null }));
    expect(await screen.findByText('还没有快照。编辑后停一会儿，会自动保存一个。')).toBeTruthy();
    expect(screen.getByText('还没有快照。')).toBeTruthy();
  });

  test('a paper the reader cannot see (404) is the NotFound page', async () => {
    const intercept = () => errorResponse(404, 'not_found', '找不到这篇论文');
    renderPage(baseState({ intercept }));
    expect(await screen.findByText('找不到这个页面')).toBeTruthy();
    expect(screen.queryByTestId(T.history)).toBeNull();
    expect(screen.queryByText(/还没有快照/)).toBeNull();
  });

  test('a sha that is not in the history (the lookup says 404): the newest snapshot, one error toast, no paging', async () => {
    const commits = Array.from({ length: 7 }, (_, i) => commit(7 - i, { createdAt: today(8, 7 - i) }));
    const { loc, server } = renderPage(baseState({ commits, pageSize: 2 }), { sha: 'e'.repeat(40) });
    await waitFor(() => expect(entry(7).getAttribute('aria-selected')).toBe('true'));
    expect(loc.history?.at(-1)).toBe(`/p/${P}/history/${sha(7)}`);
    expect(server.requests.some(r => r.url.searchParams.has('before'))).toBe(false);
    await waitFor(() => expect(screen.getAllByText('找不到这个版本，显示的是最新的快照').length).toBeGreaterThan(0));
    // One toast (plus its live-region copy), not one per render.
    expect(screen.getAllByText('找不到这个版本，显示的是最新的快照').length).toBeLessThanOrEqual(2);
  });

  test('phones get a notice instead of the page', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(max-width: 599px)', addEventListener() {}, removeEventListener() {} }));
    renderPage(baseState());
    expect(screen.getByText('历史版本暂不在手机上提供，请在电脑上打开。')).toBeTruthy();
  });
});
