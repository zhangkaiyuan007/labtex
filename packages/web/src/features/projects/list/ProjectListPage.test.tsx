// ProjectListPage (DESIGN §2.11): the three tabs and their requests, sorting and the filter, the row menu
// (archive / delete for owners), the recycle bin with "剩 N 天" and [恢复], and no create buttons for guests.

import { PROJECT_UNDELETE_DAYS } from '@labtex/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { T } from '../../../app/testids.ts';
import { objectColorOf } from '../../../app/object-color.ts';
import { channel } from '../../../app/testing/fixtures.ts';
import { clearToasts } from '../../../app/ui/index.ts';
import { detail, renderUi, signIn, stubApi, summary } from '../test-helpers.tsx';
import { ProjectListPage } from './ProjectListPage.tsx';

const DAY = 86_400_000;

beforeEach(() => signIn());
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => clearToasts());
});

const names = () => [...document.querySelectorAll('tbody tr')].map(r => r.querySelector('.lt-plist-name-text')!.textContent);

describe('ProjectListPage', () => {
  test('all papers by latest activity; a header sorts; the filter narrows; a row opens the paper', async () => {
    const api = stubApi({
      'GET /api/projects': { projects: [summary(1, { name: '综述', lastActivityAt: 10 }), summary(2, { name: '主稿 v3', lastActivityAt: 30 }), summary(3, { name: 'Appendix', lastActivityAt: 20, myRole: 'viewer' })] },
      'GET /api/channels': { channels: [channel(10, 'acl-2027')] },
    });
    const { loc } = renderUi(<ProjectListPage />, { path: '/projects' });
    await screen.findByText('主稿 v3');
    expect(names()).toEqual(['主稿 v3', 'Appendix', '综述']);
    expect(api.calls[0]!.url.search).toBe('');
    fireEvent.click(screen.getByRole('button', { name: '名称' }));
    expect(names()).toEqual(['Appendix', '主稿 v3', '综述'].sort((a, b) => a.localeCompare(b, 'zh-CN')));
    fireEvent.change(screen.getByLabelText('按名称筛选'), { target: { value: '主稿' } });
    expect(names()).toEqual(['主稿 v3']);
    expect(screen.getAllByText('# acl-2027')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('project-row-2'));
    expect(loc.history?.at(-1)).toBe('/p/2');
  });

  test('"← 返回" leaves the page (it is outside the app shell); a long title stays one ellipsed line with its full text in the tooltip', async () => {
    const long = 'NeurIPS 2027 附录：关于检索增强解析的完整证明与补充实验（超长标题测试）';
    stubApi({ 'GET /api/projects': { projects: [summary(7, { name: long })] }, 'GET /api/channels': { channels: [] } });
    const { loc } = renderUi(<ProjectListPage />, { path: '/projects' });
    const link = await screen.findByRole('link', { name: long });
    expect(link.className).toContain('lt-plist-name-text');
    expect(link.getAttribute('title')).toBe(long);
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(loc.history?.at(-1)).toBe('/');
  });

  test('each row carries the paper\'s 24 px document tile in its object colour, with one glyph (DESIGN §2.11)', async () => {
    stubApi({ 'GET /api/projects': { projects: [summary(7, { name: '检索增强' }), summary(8, { name: 'ACL draft' })] }, 'GET /api/channels': { channels: [] } });
    renderUi(<ProjectListPage />, { path: '/projects' });
    await screen.findByRole('link', { name: '检索增强' });
    const tiles = [7, 8].map(id => screen.getByTestId(`project-row-${id}`).querySelector<HTMLElement>('.lt-doc-tile'));
    expect(tiles.map(t => [t?.dataset.size, t?.dataset.ocolor, t?.textContent])).toEqual([
      ['24', objectColorOf(7), '检'], ['24', objectColorOf(8), 'A'],
    ]);
  });

  test('tabs ask for archived=1 and deleted=1; the recycle bin shows the days left and restores', async () => {
    const now = Date.now();
    const api = stubApi({
      'GET /api/projects': ({ url }: { url: URL }) => ({
        projects: url.searchParams.get('deleted') === '1'
          ? [summary(5, { name: '删掉的', deletedAt: now - 2 * DAY, ownerId: 1 }), summary(6, { name: '别人的', deletedAt: now - DAY, ownerId: 2 })]
          : url.searchParams.get('archived') === '1' ? [summary(4, { name: '归档的', archived: true })] : [],
      }),
      'GET /api/channels': { channels: [] },
      'POST /api/projects/5/undelete': { project: detail(5, { name: '删掉的' }) },
    });
    renderUi(<ProjectListPage />);
    expect(await screen.findByText('还没有论文')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '已归档' }));
    expect(await screen.findByText('归档的')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '回收站' }));
    expect(await screen.findByText('删掉的')).toBeTruthy();
    expect(api.calls.map(c => c.url.search)).toEqual(expect.arrayContaining(['?archived=1', '?deleted=1']));
    expect(screen.getByText(`删除的论文保留 ${PROJECT_UNDELETE_DAYS} 天，之后彻底删除`)).toBeTruthy();
    const mine = screen.getByTestId('project-row-5');
    expect(within(mine).getByText(`剩 ${PROJECT_UNDELETE_DAYS - 2} 天`)).toBeTruthy();
    expect(within(screen.getByTestId('project-row-6')).queryByRole('button', { name: '恢复' })).toBeNull();   // not the owner
    fireEvent.click(within(mine).getByRole('button', { name: '恢复' }));
    await waitFor(() => expect(api.calls.some(c => c.key === 'POST /api/projects/5/undelete')).toBe(true));
    expect(document.querySelector('.lt-toast-message')?.textContent).toBe('已恢复《删掉的》');
  });

  test('the row menu: owners archive and delete (the name typed to confirm); others only open', async () => {
    const api = stubApi({
      'GET /api/projects': { projects: [summary(1, { name: '主稿' }), summary(2, { name: '看看', myRole: 'viewer' })] },
      'GET /api/channels': { channels: [] },
      'PATCH /api/projects/1': { project: detail(1, { name: '主稿', archived: true }) },
      'DELETE /api/projects/1': { ok: true },
    });
    renderUi(<ProjectListPage />);
    await screen.findByText('主稿');
    fireEvent.click(screen.getByRole('button', { name: '看看 的操作' }));
    expect(screen.queryByRole('menuitem', { name: '删除' })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: '主稿 的操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '归档' }));
    await waitFor(() => expect(api.calls.find(c => c.key === 'PATCH /api/projects/1')?.json).toEqual({ archived: true }));
    fireEvent.click(screen.getByRole('button', { name: '主稿 的操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    const dialog = await screen.findByRole('dialog', { name: '删除论文' });
    const confirm = within(dialog).getByRole('button', { name: '删除' });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('论文名称'), { target: { value: '主稿' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(api.calls.find(c => c.key === 'DELETE /api/projects/1')?.json).toEqual({ confirmName: '主稿' }));
  });

  test('guests get no [新建论文] and no [导入 zip]', async () => {
    signIn({ siteRole: 'guest' });
    stubApi({ 'GET /api/projects': { projects: [] }, 'GET /api/channels': { channels: [] } });
    renderUi(<ProjectListPage />);
    await screen.findByText('还没有论文');
    expect(screen.queryByTestId(T.projectNew)).toBeNull();
    expect(screen.queryByRole('button', { name: '导入 zip' })).toBeNull();
  });
});
