// The admin page shell (DESIGN §2.9): only site admins get in; the navigation follows ADMIN_SECTIONS; each
// section renders its content (the compile queue is WP9's panel, mocked here).

import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ADMIN_SECTIONS } from '../../app/contracts.ts';
import { AdminPage } from './AdminPage.tsx';
import { fakeServer, renderWithApp, signIn, teardown } from './test-support.tsx';

vi.mock('../pdf/index.ts', () => ({ AdminCompilePanel: () => <p data-testid="wp9-compile-panel">compile queue</p> }));

afterEach(() => {
  teardown();
});

describe('AdminPage', () => {
  test('members and guests see a refusal, and nothing is fetched', () => {
    const server = fakeServer();
    signIn({ siteRole: 'member' });
    renderWithApp(<AdminPage section="net" />, { path: '/admin/net' });
    expect(screen.getByText('只有管理员能进入管理页。')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: '管理' })).toBeNull();
    expect(server.calls).toEqual([]);
  });

  test('navigation: the six sections in DESIGN order, the current one marked, the settings groups as anchors', () => {
    fakeServer({ 'GET /api/admin/users': { users: [] } });
    signIn({ siteRole: 'admin' });
    renderWithApp(<AdminPage section="users" />, { path: '/admin/users' });
    const nav = screen.getByRole('navigation', { name: '管理' });
    const links = within(nav).getAllByRole('link');
    expect(links.map(l => l.textContent)).toEqual(['运行参数', '编译', '配额', '历史与事件', '站点', '成员', '邀请', '编译队列', '网络', '审计']);
    expect(ADMIN_SECTIONS.map(s => screen.getByTestId(`admin-nav-${s}`).getAttribute('href')))
      .toEqual(['/admin', '/admin/users', '/admin/invites', '/admin/compile', '/admin/net', '/admin/audit']);
    expect(screen.getByTestId('admin-nav-users').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('admin-nav-settings').getAttribute('aria-current')).toBeNull();
    expect(within(nav).getByRole('link', { name: '配额' }).getAttribute('href')).toBe('/admin#limits');
  });

  test('a group anchor from another section opens the settings page with the hash', () => {
    fakeServer({ 'GET /api/admin/users': { users: [] } });
    signIn({ siteRole: 'admin' });
    const { loc } = renderWithApp(<AdminPage section="users" />, { path: '/admin/users' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '管理' })).getByRole('link', { name: '历史与事件' }));
    expect(loc.history.at(-1)).toBe('/admin#history');
  });

  test('the compile section embeds WP9’s AdminCompilePanel', async () => {
    fakeServer();
    signIn({ siteRole: 'admin' });
    renderWithApp(<AdminPage section="compile" />, { path: '/admin/compile' });
    await waitFor(() => expect(screen.getByTestId('wp9-compile-panel')).toBeTruthy());
  });

  test('the net section is the network table', async () => {
    fakeServer({ 'GET /api/admin/net': { windowMs: 86_400_000, users: [] } });
    signIn({ siteRole: 'admin' });
    renderWithApp(<AdminPage section="net" />, { path: '/admin/net' });
    await screen.findByTestId('admin-net-empty');
    expect(document.title).toBe('网络 · 管理');
  });
});
