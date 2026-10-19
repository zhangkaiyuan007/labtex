// The admin "成员" table (DESIGN §2.9): columns, the ⋯ menu per row, disabling with confirmation, the
// temporary password shown once.

import type { AdminUserView } from '@labtex/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useSession } from '../../../app/stores/session.ts';
import { userSummary } from '../../../app/testing/fixtures.ts';
import { apiError, fakeServer, findToast, renderWithApp, signIn, teardown } from '../test-support.tsx';
import { AdminUsers } from './AdminUsers.tsx';

const NOW = new Date(2026, 9, 15, 15, 0).getTime();

const view = (id: number, name: string, over: Partial<AdminUserView> = {}): AdminUserView => ({
  ...userSummary(id, name), email: null, createdAt: NOW - 86_400_000 * 30, projectCount: 2, ...over,
});

let users: AdminUserView[];

function serve() {
  return fakeServer({
    'GET /api/admin/users': () => ({ users }),
    'PATCH /api/admin/users/:userId': ({ params, body }) => {
      const b = body as { siteRole?: AdminUserView['siteRole']; disabled?: boolean };
      users = users.map(u => (u.id === Number(params.userId)
        ? { ...u, ...(b.siteRole ? { siteRole: b.siteRole } : {}), ...(b.disabled !== undefined ? { disabled: b.disabled, online: false } : {}) }
        : u));
      return { user: users.find(u => u.id === Number(params.userId))! };
    },
    'POST /api/admin/users/:userId/reset-password': { tempPassword: 'Ab3dEf7hJk9mNp2q' },
  });
}

async function openMenu(name: string) {
  fireEvent.click(await screen.findByRole('button', { name: `${name} 的操作` }));
  return screen.findByRole('menu');
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  users = [
    view(1, 'Alice', { siteRole: 'admin', online: true }),
    view(2, '张三', { lastSeenAt: NOW - 3 * 60_000 }),
    view(3, '王五', { siteRole: 'guest', projectCount: 1 }),
    view(4, '赵六', { disabled: true }),
  ];
  signIn({ id: 1, siteRole: 'admin' });
});
afterEach(() => {
  vi.useRealTimers();
  teardown();
});

describe('AdminUsers', () => {
  test('columns: avatar, name, username, site role, last seen (online dot), projects, state', async () => {
    serve();
    renderWithApp(<AdminUsers />);
    const row = (id: number) => within(screen.getByTestId(`admin-user-${id}`)).getAllByRole('cell').slice(1, 7).map(c => c.textContent);
    await screen.findByTestId('admin-user-1');
    expect(row(1)).toEqual(['Alice', 'u1', '管理员', '在线', '2', '正常']);
    expect(row(2)).toEqual(['张三', 'u2', '成员', '3 分钟前', '2', '正常']);
    expect(row(3)).toEqual(['王五', 'u3', '访客', '—', '1', '正常']);
    expect(row(4)).toEqual(['赵六', 'u4', '成员', '—', '2', '已停用']);
  });

  test('menus offer what applies: admins cannot act on themselves; guests can be promoted; disabled users re-enabled', async () => {
    serve();
    renderWithApp(<AdminUsers />);
    await screen.findByTestId('admin-user-1');
    expect(screen.queryByRole('button', { name: 'Alice 的操作' })).toBeNull();
    const items = async (name: string) => {
      const menu = await openMenu(name);
      const labels = within(menu).getAllByRole('menuitem').map(i => i.textContent);
      fireEvent.keyDown(menu, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      return labels;
    };
    expect(await items('张三')).toEqual(['设为管理员', '重置密码', '停用']);
    expect(await items('王五')).toEqual(['设为管理员', '升为成员', '重置密码', '停用']);
    expect(await items('赵六')).toEqual(['设为管理员', '重置密码', '恢复启用']);
  });

  test('升为成员 patches the role, updates the row and the session’s users', async () => {
    const server = serve();
    useSession.getState().setUsers([userSummary(3, '王五', { siteRole: 'guest' })]);
    renderWithApp(<AdminUsers />);
    fireEvent.click(within(await openMenu('王五')).getByRole('menuitem', { name: '升为成员' }));
    await findToast('王五 现在是成员');
    expect(server.callsTo('PATCH /api/admin/users/:userId').map(c => [c.path, c.body])).toEqual([['/api/admin/users/3', { siteRole: 'member' }]]);
    expect(within(screen.getByTestId('admin-user-3')).getAllByRole('cell')[3]!.textContent).toBe('成员');
    expect(useSession.getState().users.get(3)?.siteRole).toBe('member');
  });

  test('停用 asks first; confirming disables', async () => {
    const server = serve();
    renderWithApp(<AdminUsers />);
    fireEvent.click(within(await openMenu('张三')).getByRole('menuitem', { name: '停用' }));
    const dialog = await screen.findByRole('dialog', { name: '停用 张三？' });
    expect(server.callsTo('PATCH /api/admin/users/:userId')).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: '停用' }));
    await findToast('已停用 张三');
    expect(server.callsTo('PATCH /api/admin/users/:userId')[0]!.body).toEqual({ disabled: true });
    expect(within(screen.getByTestId('admin-user-2')).getByText('已停用')).toBeTruthy();
  });

  test('重置密码: confirm, then the temporary password once with [复制]', async () => {
    const server = serve();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    renderWithApp(<AdminUsers />);
    fireEvent.click(within(await openMenu('张三')).getByRole('menuitem', { name: '重置密码' }));
    const dialog = await screen.findByRole('dialog', { name: '重置 张三 的密码？' });
    fireEvent.click(within(dialog).getByRole('button', { name: '重置密码' }));
    expect((await screen.findByTestId('admin-temp-password')).textContent).toBe('Ab3dEf7hJk9mNp2q');
    expect(screen.getByRole('dialog', { name: '临时密码' })).toBeTruthy();
    expect(screen.getByText(/把它私下发给对方/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Ab3dEf7hJk9mNp2q'));
    expect(server.callsTo('POST /api/admin/users/:userId/reset-password').map(c => c.path)).toEqual(['/api/admin/users/2/reset-password']);
  });

  test('a refusal from the server (the last admin) is a toast', async () => {
    const server = serve();
    users[1] = { ...users[1]!, siteRole: 'admin' };
    server.on('PATCH /api/admin/users/:userId', apiError(409, 'conflict', '至少要保留一位管理员'));
    renderWithApp(<AdminUsers />);
    fireEvent.click(within(await openMenu('张三')).getByRole('menuitem', { name: '改为成员' }));
    await findToast('至少要保留一位管理员');
  });
});
