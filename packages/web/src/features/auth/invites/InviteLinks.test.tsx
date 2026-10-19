// The invite links block (DESIGN §2.8) inside InviteDialog (site / channel) and InviteLinkSection (paper):
// generating shows the URL once and copies it; active links have no [复制], only [重新生成] (create, then revoke
// the old one) and [撤销]; roles never above one's own; the collaborator limit blocks new links; who sees the block.

import type { CreateInvite, InviteView, ProjectDetail } from '@labtex/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { channel, publicSettings } from '../../../app/testing/fixtures.ts';
import { InviteDialog, InviteLinkSection } from '../InviteDialog.tsx';
import { apiError, fakeServer, findToast, renderWithApp, signIn, teardown } from '../test-support.tsx';

const NOW = new Date(2026, 9, 15, 12, 0).getTime();
const HOUR = 3_600_000;

let invites: InviteView[];
let nextId: number;

function serve(extra: Record<string, unknown> = {}) {
  return fakeServer({
    'GET /api/invites': () => ({ invites: invites.filter(i => !i.revoked) }),
    'POST /api/invites': ({ body }) => {
      const b = body as CreateInvite;
      const view: InviteView = {
        id: nextId++, kind: b.kind, targetId: b.targetId ?? null, targetName: null, role: b.role, expiresAt: NOW + b.expiresInHours * HOUR,
        maxUses: b.maxUses, useCount: 0, createdBy: 1, createdAt: NOW, revoked: false, note: b.note ?? null,
      };
      invites = [view, ...invites];
      return { invite: view, url: `http://lab.example.org/invite/token-${view.id}` };
    },
    'DELETE /api/invites/:inviteId': ({ params }) => {
      invites = invites.map(i => (i.id === Number(params.inviteId) ? { ...i, revoked: true } : i));
      return { ok: true };
    },
    ...extra,
  });
}

const view = (id: number, over: Partial<InviteView> = {}): InviteView => ({
  id, kind: 'site', targetId: null, targetName: null, role: 'member', expiresAt: NOW + 6 * 24 * HOUR, maxUses: null, useCount: 1,
  createdBy: 2, createdAt: NOW - HOUR, revoked: false, note: '给王五的', ...over,
});

let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  invites = [];
  nextId = 100;
  writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
});
afterEach(() => {
  vi.useRealTimers();
  teardown();
});

describe('InviteDialog (site)', () => {
  test('generate: the URL appears once, is copied, and the active list grows without a copy button', async () => {
    const server = serve();
    signIn({ siteRole: 'admin' });
    renderWithApp(<InviteDialog kind="site" targetId={null} onClose={() => {}} />);
    const dialog = screen.getByRole('dialog', { name: '邀请加入张老师课题组' });
    await within(dialog).findByText('没有有效的邀请链接。');
    fireEvent.change(within(dialog).getByLabelText('备注'), { target: { value: '给王五的' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '生成链接' }));
    const url = (await within(dialog).findByLabelText('邀请链接')) as HTMLInputElement;
    expect(url.value).toBe('http://lab.example.org/invite/token-100');
    await findToast('已复制邀请链接');
    expect(writeText).toHaveBeenCalledWith('http://lab.example.org/invite/token-100');
    expect(within(dialog).getByText('这个链接只显示这一次，关掉对话框后就看不到了。')).toBeTruthy();
    expect(server.callsTo('POST /api/invites')[0]!.body).toEqual({
      kind: 'site', role: 'member', expiresInHours: 168, maxUses: null, note: '给王五的',
    });
    await within(dialog).findByText('成员 · 剩 7 天 · 已用 0 次 · 给王五的');
    expect(within(dialog).getByText('有效链接（1）')).toBeTruthy();
    const item = within(dialog).getByText('成员 · 剩 7 天 · 已用 0 次 · 给王五的').closest('li')!;
    expect(within(item).queryByRole('button', { name: '复制' })).toBeNull();
    expect(within(item).getByRole('button', { name: '重新生成' })).toBeTruthy();
  });

  test('role menu offers 管理员 / 成员 with descriptions; uses and lifetime choices are sent', async () => {
    const server = serve();
    signIn({ siteRole: 'admin' });
    renderWithApp(<InviteDialog kind="site" targetId={null} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '角色：成员' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitemcheckbox').map(i => i.textContent)).toEqual([
      '管理员可以修改运行参数、管理成员和邀请。', '成员可以加入频道、新建论文。',
    ]);
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: /管理员/ }));
    fireEvent.change(screen.getByLabelText('有效期'), { target: { value: '1d' } });
    fireEvent.change(screen.getByLabelText('可用次数'), { target: { value: 'custom' } });
    fireEvent.change(screen.getAllByLabelText('可用次数')[1]!, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: '生成链接' }));
    await waitFor(() => expect(server.callsTo('POST /api/invites')).toHaveLength(1));
    expect(server.callsTo('POST /api/invites')[0]!.body).toEqual({ kind: 'site', role: 'admin', expiresInHours: 24, maxUses: 3 });
  });

  test('[重新生成] creates with the same role, note and remaining lifetime and uses, then revokes; [撤销] revokes', async () => {
    invites = [view(7, { maxUses: 5, useCount: 2 }), view(8, { role: 'admin', note: null })];
    const server = serve();
    signIn({ siteRole: 'admin' });
    renderWithApp(<InviteDialog kind="site" targetId={null} onClose={() => {}} />);
    const first = (await screen.findByText('成员 · 剩 6 天 · 已用 2/5 次 · 给王五的')).closest('li')!;
    fireEvent.click(within(first).getByRole('button', { name: '重新生成' }));
    await screen.findByDisplayValue('http://lab.example.org/invite/token-100');
    expect(server.calls.filter(c => c.method !== 'GET').map(c => [c.method, c.path, c.body])).toEqual([
      ['POST', '/api/invites', { kind: 'site', role: 'member', expiresInHours: 144, maxUses: 3, note: '给王五的' }],
      ['DELETE', '/api/invites/7', undefined],
    ]);

    const second = screen.getByText('管理员 · 剩 6 天 · 已用 1 次').closest('li')!;
    fireEvent.click(within(second).getByRole('button', { name: '撤销' }));
    await findToast('已撤销邀请链接');
    await waitFor(() => expect(screen.queryByText('管理员 · 剩 6 天 · 已用 1 次')).toBeNull());
  });

  test('[重新生成] that the server refuses keeps the old link; the lifetime is cut to a lowered maximum', async () => {
    // 6 days left, but the admin has lowered limits.inviteMaxHours to 2 days since.
    invites = [view(7)];
    const server = serve({ 'POST /api/invites': apiError(403, 'forbidden', '你不能再邀请别人加入') });
    signIn({ siteRole: 'admin' }, { ...publicSettings(), limits: { ...publicSettings().limits, inviteMaxHours: 48 } });
    renderWithApp(<InviteDialog kind="site" targetId={null} onClose={() => {}} />);
    const row = (await screen.findByText('成员 · 剩 6 天 · 已用 1 次 · 给王五的')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '重新生成' }));
    await findToast('你不能再邀请别人加入');
    expect(server.calls.filter(c => c.method !== 'GET').map(c => [c.method, c.body])).toEqual([
      ['POST', { kind: 'site', role: 'member', expiresInHours: 48, maxUses: null, note: '给王五的' }],
    ]);
    expect(screen.getByText('成员 · 剩 6 天 · 已用 1 次 · 给王五的')).toBeTruthy();
  });

  test('[重新生成] whose revoke fails still shows the new link and says the old one is still active', async () => {
    invites = [view(7)];
    serve({ 'DELETE /api/invites/:inviteId': apiError(403, 'forbidden', '没有权限') });
    signIn({ siteRole: 'admin' });
    renderWithApp(<InviteDialog kind="site" targetId={null} onClose={() => {}} />);
    const row = (await screen.findByText('成员 · 剩 6 天 · 已用 1 次 · 给王五的')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '重新生成' }));
    await screen.findByDisplayValue('http://lab.example.org/invite/token-100');
    await findToast('新链接已生成，但旧链接没能撤销：没有权限');
  });

  test('channel invites: only channel admins (or site admins) get the generator', async () => {
    serve({ 'GET /api/channels': { channels: [channel(3, 'acl-2027', { myRole: 'member' })] } });
    signIn({ siteRole: 'member' });
    renderWithApp(<InviteDialog kind="channel" targetId={3} onClose={() => {}} />);
    await screen.findByText('只有频道管理员能邀请新成员。');
    expect(screen.getByRole('dialog', { name: '邀请加入 # acl-2027' })).toBeTruthy();
  });

  test('channel admins invite to their channel', async () => {
    const server = serve({ 'GET /api/channels': { channels: [channel(3, 'acl-2027', { myRole: 'admin' })] } });
    signIn({ siteRole: 'member' });
    renderWithApp(<InviteDialog kind="channel" targetId={3} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: '生成链接' }));
    await waitFor(() => expect(server.callsTo('POST /api/invites')).toHaveLength(1));
    expect(server.callsTo('POST /api/invites')[0]!.body).toMatchObject({ kind: 'channel', targetId: 3, role: 'member' });
    expect(server.callsTo('GET /api/invites')[0]!.query.toString()).toBe('kind=channel&targetId=3');
  });

  test('[完成] closes', async () => {
    serve();
    signIn({ siteRole: 'admin' });
    const onClose = vi.fn();
    renderWithApp(<InviteDialog kind="site" targetId={null} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('InviteLinkSection (paper)', () => {
  const project = (myRole: ProjectDetail['myRole'], over: Partial<ProjectDetail> = {}): ProjectDetail => ({
    id: 12, name: '主稿 v3', channelId: 3, topicId: 30, myRole, ownerId: 1, createdAt: 0, lastActivityAt: 0, archived: false, deletedAt: null,
    settings: {} as ProjectDetail['settings'], files: [], members: [
      { userId: 1, role: 'owner', source: 'explicit' }, { userId: 2, role: 'editor', source: 'explicit' }, { userId: 5, role: 'editor', source: 'channel' },
    ], ...over,
  });

  test('editors invite at most editors; the owner manages everyone’s links, an editor only their own', async () => {
    invites = [view(7, { kind: 'project', targetId: 12, role: 'viewer', createdBy: 9, note: null })];
    serve({ 'GET /api/projects/:projectId': { project: project('editor') } });
    signIn({ id: 2, siteRole: 'member' });
    renderWithApp(<InviteLinkSection kind="project" targetId={12} />);
    fireEvent.click(await screen.findByRole('button', { name: '角色：编辑者' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitemcheckbox').map(i => i.textContent?.slice(0, 3))).toEqual(['编辑者', '评论者', '查看者']);
    const row = (await screen.findByText('查看者 · 剩 6 天 · 已用 1 次')).closest('li')!;
    expect(within(row).queryByRole('button', { name: '撤销' })).toBeNull();
  });

  test('viewers, commenters, editors while editorsCanInvite is off, and editors of archived papers: nothing', async () => {
    for (const [role, settings, archived] of [
      ['viewer', publicSettings(), false],
      ['commenter', publicSettings(), false],
      ['editor', publicSettings({ limits: { ...publicSettings().limits, editorsCanInvite: false } }), false],
      ['editor', publicSettings(), true],
    ] as const) {
      serve({ 'GET /api/projects/:projectId': { project: project(role, { archived }) } });
      signIn({ siteRole: 'member' }, settings);
      const { container, unmount } = renderWithApp(<InviteLinkSection kind="project" targetId={12} />);
      await waitFor(() => expect(container.querySelector('.lt-skeleton')).toBeNull());
      expect(container.querySelector('.lt-invites')).toBeNull();
      unmount();
    }
  });

  test('archived paper: the owner sees and revokes links, but cannot generate new ones', async () => {
    invites = [view(7, { kind: 'project', targetId: 12, role: 'editor', createdBy: 9, note: null })];
    serve({ 'GET /api/projects/:projectId': { project: project('owner', { archived: true }) } });
    signIn({ siteRole: 'member' });
    renderWithApp(<InviteLinkSection kind="project" targetId={12} />);
    await screen.findByText('论文已归档，不能生成新的邀请链接');
    expect((screen.getByRole('button', { name: '生成链接' }) as HTMLButtonElement).disabled).toBe(true);
    const row = (await screen.findByText('编辑者 · 剩 6 天 · 已用 1 次')).closest('li')!;
    expect((within(row).getByRole('button', { name: '撤销' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(row).getByRole('button', { name: '重新生成' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('at the collaborator limit (explicit members, owner excluded) no new links', async () => {
    const server = serve({ 'GET /api/projects/:projectId': { project: project('owner') } });
    signIn({ siteRole: 'member' }, publicSettings({ limits: { ...publicSettings().limits, maxCollaboratorsPerProject: 1 } }));
    renderWithApp(<InviteLinkSection kind="project" targetId={12} />);
    await screen.findByText('已达管理员设定的上限（1 位）');
    expect((screen.getByRole('button', { name: '生成链接' }) as HTMLButtonElement).disabled).toBe(true);
    expect(server.callsTo('POST /api/invites')).toEqual([]);
  });
});
