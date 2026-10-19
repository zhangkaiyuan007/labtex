// The admin "网络" section (DESIGN §2.9; ARCH §11 WP1 acceptance, 2026-10-14): empty state, the window's
// windowMs on the request, column sorting with nulls last, the 60 s refresh and [刷新].

import { NET_STATS_DEFAULT_WINDOW_MS, type NetStatsResponse, type NetUserStats } from '@labtex/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userSummary } from '../../../app/testing/fixtures.ts';
import { fakeServer, renderWithApp, signIn, teardown } from '../test-support.tsx';
import { AdminNet, NET_REFRESH_MS } from './AdminNet.tsx';

const NOW = new Date(2026, 9, 15, 15, 0).getTime();
const stat = (userId: number, over: Partial<NetUserStats> = {}): NetUserStats => ({
  userId, samples: 100, rttP50: 40, rttP95: 80, dlKbpsP50: 5000, lastSampleAt: NOW - 2 * 60_000, ...over,
});

function serve(byWindow: Record<number, NetUserStats[]>) {
  return fakeServer({
    'GET /api/admin/net': ({ query }) => {
      const windowMs = Number(query.get('windowMs') ?? NET_STATS_DEFAULT_WINDOW_MS);
      return { windowMs, users: byWindow[windowMs] ?? [] } satisfies NetStatsResponse;
    },
  });
}

const rowIds = () =>
  within(screen.getByTestId('admin-net-table')).getAllByRole('row').slice(1).map(r => Number(r.getAttribute('data-testid')!.split('-').pop()));
const header = (name: string) => screen.getByRole('columnheader', { name: new RegExp(name) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  signIn({ siteRole: 'admin' }, undefined, [userSummary(1, 'Alice'), userSummary(2, '李四'), userSummary(3, '张三'), userSummary(4, '王五')]);
});
afterEach(() => {
  vi.useRealTimers();
  teardown();
});

describe('AdminNet', () => {
  test('header texts: what is measured, the shared thresholds, memory only', async () => {
    serve({});
    renderWithApp(<AdminNet />);
    expect(screen.getByRole('heading', { name: '网络' })).toBeTruthy();
    expect(screen.getByText('每位成员打开论文时，每 10 秒测一次到服务器的往返（标签页在后台时 30 秒）。')).toBeTruthy();
    expect(screen.getByText('良好 < 100 ms · 一般 < 250 ms · 较差 ≥ 250 ms（和论文顶栏的信号格同一套标准）')).toBeTruthy();
    expect(screen.getByText('数据只保存在服务器内存里，重启后从零开始。')).toBeTruthy();
    await screen.findByTestId('admin-net-empty');
  });

  test('no samples → the empty state', async () => {
    serve({});
    renderWithApp(<AdminNet />);
    expect((await screen.findByTestId('admin-net-empty')).textContent).toBe('这段时间没有数据。成员打开论文后才会开始测量。');
    expect(screen.queryByTestId('admin-net-table')).toBeNull();
  });

  test('the window control sends the right windowMs (24 h by default)', async () => {
    const server = serve({ 3_600_000: [stat(2)], 604_800_000: [stat(2), stat(3)] });
    renderWithApp(<AdminNet />);
    await screen.findByTestId('admin-net-empty');
    expect(server.callsTo('GET /api/admin/net').map(c => c.query.get('windowMs'))).toEqual(['86400000']);
    expect(screen.getByRole('radio', { name: '24 小时' }).getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByRole('radio', { name: '1 小时' }));
    await waitFor(() => expect(rowIds()).toEqual([2]));
    fireEvent.click(screen.getByRole('radio', { name: '7 天' }));
    await waitFor(() => expect(rowIds()).toHaveLength(2));
    expect(server.callsTo('GET /api/admin/net').map(c => c.query.get('windowMs'))).toEqual(['86400000', '3600000', '604800000']);
  });

  test('rows: name in the user colour, signal bars and rounded ms, Mbps / kbps, "—" for null, relative last sample', async () => {
    serve({ [NET_STATS_DEFAULT_WINDOW_MS]: [
      stat(2, { rttP50: 161.6, rttP95: 412.2, dlKbpsP50: 3100, samples: 120 }),
      stat(3, { rttP50: 46, rttP95: 138, dlKbpsP50: 820, samples: 842 }),
      stat(9, { rttP50: null, rttP95: null, dlKbpsP50: null, samples: 3, lastSampleAt: NOW - 5 * 86_400_000 }),
    ] });
    renderWithApp(<AdminNet />);
    const row2 = await screen.findByTestId('admin-net-row-2');
    const cells = within(row2).getAllByRole('cell').map(c => c.textContent);
    // The first cell is the (decorative) avatar's initial plus the name.
    expect(cells).toEqual(['四李四', '162 ms', '412 ms', '3.1 Mbps', '120', '2 分钟前']);
    expect(within(row2).getByRole('img', { name: '较差' })).toBeTruthy();
    expect(within(row2).getByRole('img', { name: '一般' })).toBeTruthy();
    expect(row2.querySelector('.lt-adminpage-name[data-ucolor="1"]')?.textContent).toBe('李四');
    const row3 = screen.getByTestId('admin-net-row-3');
    expect(within(row3).getAllByRole('cell')[3]!.textContent).toBe('820 kbps');
    expect(within(row3).getByRole('img', { name: '良好' })).toBeTruthy();
    const row9 = within(screen.getByTestId('admin-net-row-9')).getAllByRole('cell').map(c => c.textContent);
    expect(row9).toEqual(['用户 #9', '—', '—', '—', '3', '5 天前']);
  });

  test('sorting: default 95% worst first, click to sort and click again to reverse; null always last; aria-sort follows', async () => {
    serve({ [NET_STATS_DEFAULT_WINDOW_MS]: [
      stat(1, { rttP95: 90, rttP50: 30, samples: 5 }),
      stat(2, { rttP95: 412, rttP50: 160, samples: 120 }),
      stat(3, { rttP95: null, rttP50: null, samples: 50 }),
      stat(4, { rttP95: 138, rttP50: 46, samples: 842 }),
    ] });
    renderWithApp(<AdminNet />);
    await screen.findByTestId('admin-net-table');
    expect(rowIds()).toEqual([2, 4, 1, 3]);
    expect(header('往返 95%').getAttribute('aria-sort')).toBe('descending');
    expect(header('往返 中位').getAttribute('aria-sort')).toBe('none');

    fireEvent.click(within(header('往返 95%')).getByRole('button'));
    expect(rowIds()).toEqual([1, 4, 2, 3]);
    expect(header('往返 95%').getAttribute('aria-sort')).toBe('ascending');

    fireEvent.click(within(header('往返 中位')).getByRole('button'));
    expect(rowIds()).toEqual([2, 4, 1, 3]);
    expect(header('往返 中位').getAttribute('aria-sort')).toBe('descending');
    expect(header('往返 95%').getAttribute('aria-sort')).toBe('none');

    fireEvent.click(within(header('样本')).getByRole('button'));
    expect(rowIds()).toEqual([4, 2, 3, 1]);
    fireEvent.click(within(header('成员')).getByRole('button'));
    // zh-CN collation: Han names by pinyin (李 lǐ, 王 wáng, 张 zhāng), Latin script after them.
    expect(rowIds()).toEqual([2, 4, 3, 1]);
  });

  test('[刷新] fetches again; the page refreshes itself every 60 s', async () => {
    const server = serve({ [NET_STATS_DEFAULT_WINDOW_MS]: [stat(2)] });
    renderWithApp(<AdminNet />);
    await screen.findByTestId('admin-net-table');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(server.callsTo('GET /api/admin/net')).toHaveLength(2));
    expect(NET_REFRESH_MS).toBe(60_000);
  });

  test('errors without data offer a retry', async () => {
    const server = fakeServer({ 'GET /api/admin/net': [403, { error: { code: 'forbidden', message: '只有管理员可以访问' } }] });
    renderWithApp(<AdminNet />);
    await screen.findByText('只有管理员可以访问');
    server.on('GET /api/admin/net', { windowMs: NET_STATS_DEFAULT_WINDOW_MS, users: [] });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByTestId('admin-net-empty');
  });
});
