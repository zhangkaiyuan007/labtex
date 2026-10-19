// /invite/:token (DESIGN §2.1 邀请接受): every state of the table — valid & signed in, valid & new user (with the
// guest notice), signed in as someone else, already a member, expired / revoked / used up (inviter only),
// unknown — plus registration (optional colour, field errors, redirect) and acceptance.

import type { InviteLookup } from '@labtex/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { forgetQueryCache, queryClient } from '../../app/query.ts';
import { useSession } from '../../app/stores/session.ts';
import { me, publicSettings } from '../../app/testing/fixtures.ts';
import { T } from '../../app/testids.ts';
import { InvitePage } from './InvitePage.tsx';
import { apiError, fakeServer, renderWithApp, teardown } from './test-support.tsx';

const TOKEN = 'Xk3fQ2b9yYt7m6n5r4s3w2v1u0zAaBbCcDdEeFfGgHh';
const NOW = new Date(2026, 9, 15, 18, 0).getTime();

const lookup = (over: Partial<InviteLookup> = {}): InviteLookup => ({
  valid: true, kind: 'project', targetName: '主稿 v3', channelName: 'acl-2027', memberCount: 5, role: 'editor', inviterId: 4,
  inviterName: '张老师', expiresAt: NOW + 7 * 86_400_000 - 3_600_000 * 0, maxUses: 5, useCount: 2, loggedIn: false, myCurrentRole: null,
  targetId: 12, suggestedColorIndex: 3, ...over,
});

function serve(answer: InviteLookup, opts: { signedIn?: boolean } = {}) {
  let signedIn = opts.signedIn ?? false;
  return fakeServer({
    'GET /api/public/info': { groupName: '张老师课题组', version: '0.1.0' },
    'GET /api/auth/me': () => (signedIn ? { user: me(1, 'Alice'), settings: publicSettings(), epoch: 1 } : apiError(401, 'unauthenticated', '请先登录')),
    'GET /api/users': { users: [] },
    'GET /api/invites/lookup/:token': () => ({ ...answer, loggedIn: signedIn }),
    'POST /api/auth/register': () => {
      signedIn = true;
      return { user: me(1, 'Alice'), redirect: '/p/12' };
    },
    'POST /api/invites/accept/:token': { redirect: '/p/12' },
    'POST /api/auth/logout': () => {
      signedIn = false;
      return { ok: true };
    },
  });
}

const fill = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  teardown();
});

describe('InvitePage — what the card shows', () => {
  test('a paper invite for a new user: inviter, target card, role, its meaning, expiry and uses, the register form', async () => {
    serve(lookup());
    renderWithApp(<InvitePage token={TOKEN} />, { path: `/invite/${TOKEN}` });
    await screen.findByRole('heading', { name: '张老师 邀请你加入' });
    expect(screen.getByText('主稿 v3')).toBeTruthy();
    expect(screen.getByText('# acl-2027 · 5 位成员')).toBeTruthy();
    expect(screen.getByText('编辑者')).toBeTruthy();
    expect(screen.getByText('可以修改正文和文件、编译、解决批注、恢复历史版本。')).toBeTruthy();
    expect(screen.getByText('7 天后过期（10 月 22 日 18:00） · 还能用 3 次')).toBeTruthy();
    expect(screen.getByText('你将以访客身份加入：只能看到受邀的这篇论文，不能自己加入其他频道。')).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: '你的颜色' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '登录后再接受' }).getAttribute('href')).toBe(`/login?next=${encodeURIComponent(`/invite/${TOKEN}`)}`);
  });

  test('a site invite: no guest notice, the group as target, unlimited uses not mentioned', async () => {
    serve(lookup({ kind: 'site', targetName: null, channelName: null, memberCount: 12, role: 'member', maxUses: null, targetId: null }));
    renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByText('张老师课题组');
    expect(screen.getByText('12 位成员')).toBeTruthy();
    expect(screen.getByText('7 天后过期（10 月 22 日 18:00）')).toBeTruthy();
    expect(screen.queryByText(/访客身份/)).toBeNull();
    expect(screen.getByText('成员')).toBeTruthy();
  });

  test('a channel invite says so in the guest notice', async () => {
    serve(lookup({ kind: 'channel', targetName: 'acl-2027', channelName: null, role: 'member', targetId: 3 }));
    renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByText('# acl-2027');
    expect(screen.getByText('你将以访客身份加入：只能看到受邀的这个频道，不能自己加入其他频道。')).toBeTruthy();
  });

  test.each([
    ['expired', '这个邀请链接已经过期了。'],
    ['revoked', '这个邀请链接已经失效了。'],
    ['used_up', '这个邀请链接的使用次数已经用完了。'],
  ] as const)('%s: one sentence and who to ask, nothing about the target', async (reason, text) => {
    serve({ ...lookup(), valid: false, reason, targetName: null, channelName: null, memberCount: null, role: '', inviterId: 0, targetId: null });
    renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByText(text);
    expect(screen.getByText('请联系 张老师')).toBeTruthy();
    expect(screen.queryByText('主稿 v3')).toBeNull();
    expect(screen.queryByTestId(T.inviteAccept)).toBeNull();
  });

  test('unknown token: "邀请链接无效"', async () => {
    serve({ ...lookup(), valid: false, reason: 'unknown', inviterName: '', targetName: null });
    renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByText('邀请链接无效');
    expect(screen.queryByText(/请联系/)).toBeNull();
  });
});

describe('InvitePage — the session check alongside the lookup', () => {
  afterEach(() => {
    queryClient.clear();
  });

  // The app's real QueryClient, as main.tsx uses it: loadSession()'s 401 path runs forgetQueryCache(), which
  // clears that client and silently cancels a query in flight (it then stays pending for good).
  test.each([0, 30])('a signed-out visitor gets the register form (lookup answering after %i ms), one request each', async delay => {
    const server = serve(lookup());
    const answer = lookup();
    server.on('GET /api/invites/lookup/:token', async () => {
      await new Promise(resolve => setTimeout(resolve, delay));
      return answer;
    });
    renderWithApp(<InvitePage token={TOKEN} />, { path: `/invite/${TOKEN}`, client: queryClient });
    await screen.findByTestId(T.invitePassword);
    expect(screen.getByText('· v0.1.0')).toBeTruthy();
    expect(useSession.getState().status).toBe('anonymous');
    // Sent together with GET /api/auth/me and adopted once it answered: no second round trip.
    expect(server.callsTo('GET /api/invites/lookup/:token')).toHaveLength(1);
    expect(server.callsTo('GET /api/public/info')).toHaveLength(1);
  });

  test('an already confirmed session (a navigation inside the app) starts the lookup at once', async () => {
    useSession.getState().setAuthenticated(me(1, 'Alice'), publicSettings(), 1);
    const server = serve(lookup(), { signedIn: true });
    renderWithApp(<InvitePage token={TOKEN} />, { client: queryClient });
    await screen.findByText(/你当前以/);
    expect(server.callsTo('GET /api/auth/me')).toEqual([]);
    expect(server.callsTo('GET /api/invites/lookup/:token')).toHaveLength(1);
  });

  test('offline: the lookup’s network error is shown with [重试]', async () => {
    const server = serve(lookup());
    server.on('GET /api/auth/me', () => Promise.reject(new TypeError('Failed to fetch')));
    server.on('GET /api/invites/lookup/:token', () => Promise.reject(new TypeError('Failed to fetch')));
    // A private client without retries: the app's retries transient errors twice, with backoff.
    renderWithApp(<InvitePage token={TOKEN} />);
    expect(await screen.findByRole('button', { name: '重试' })).toBeTruthy();
    server.on('GET /api/invites/lookup/:token', () => ({ ...lookup(), loggedIn: false }));
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByTestId(T.invitePassword);
  });

  test('clearing the app’s query cache (a 401 elsewhere) while the lookup is in flight does not strand it', async () => {
    useSession.getState().setAuthenticated(me(1, 'Alice'), publicSettings(), 1);
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const server = serve(lookup(), { signedIn: true });
    server.on('GET /api/invites/lookup/:token', async () => {
      await gate;
      return { ...lookup(), loggedIn: true };
    });
    renderWithApp(<InvitePage token={TOKEN} />, { client: queryClient });
    await waitFor(() => expect(server.callsTo('GET /api/invites/lookup/:token')).toHaveLength(1));
    act(() => forgetQueryCache());
    release();
    await screen.findByRole('heading', { name: '张老师 邀请你加入' });
  });
});

describe('InvitePage — signed in', () => {
  beforeEach(() => {
    useSession.getState().setAuthenticated(me(1, 'Alice'), publicSettings(), 1);
  });

  test('accept / decline, with who is signed in on top', async () => {
    const server = serve(lookup(), { signedIn: true });
    const { loc } = renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByText(/你当前以/);
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByRole('button', { name: '切换账号' })).toBeTruthy();
    expect(screen.queryByTestId(T.invitePassword)).toBeNull();
    fireEvent.click(screen.getByTestId(T.inviteAccept));
    await waitFor(() => expect(loc.history.at(-1)).toBe('/p/12'));
    expect(server.callsTo('POST /api/invites/accept/:token').map(c => c.path)).toEqual([`/api/invites/accept/${TOKEN}`]);
  });

  test('[拒绝] only goes home', async () => {
    const server = serve(lookup(), { signedIn: true });
    const { loc } = renderWithApp(<InvitePage token={TOKEN} />);
    fireEvent.click(await screen.findByRole('button', { name: '拒绝' }));
    expect(loc.history.at(-1)).toBe('/');
    expect(server.callsTo('POST /api/invites/accept/:token')).toEqual([]);
  });

  test('already a member: the current role and [打开论文]', async () => {
    serve(lookup({ myCurrentRole: 'editor' }), { signedIn: true });
    const { loc } = renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByText('你已经是这篇论文的编辑者');
    fireEvent.click(screen.getByRole('button', { name: '打开论文' }));
    expect(loc.history.at(-1)).toBe('/p/12');
  });

  test('a lower current role can still accept: the invite raises it (只升不降)', async () => {
    serve(lookup({ myCurrentRole: 'viewer', role: 'editor' }), { signedIn: true });
    renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByText('你现在是这篇论文的查看者，接受后成为编辑者。');
    expect(screen.getByTestId(T.inviteAccept).textContent).toBe('接受邀请');
    expect(screen.queryByText(/你已经是/)).toBeNull();
  });

  test.each([
    ['site', 'member', 'admin', '你现在是课题组的成员，接受后成为管理员。'],
    ['channel', 'member', 'admin', '你现在是这个频道的成员，接受后成为管理员。'],
    ['project', 'commenter', 'editor', '你现在是这篇论文的评论者，接受后成为编辑者。'],
  ] as const)('%s invite above the current %s role offers [接受邀请]', async (kind, current, role, text) => {
    serve(lookup({ kind, myCurrentRole: current, role, targetId: kind === 'site' ? null : 3 }), { signedIn: true });
    renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByText(text);
    expect(screen.getByTestId(T.inviteAccept)).toBeTruthy();
  });

  test.each([
    ['project', 'owner', 'editor', '你已经是这篇论文的所有者', '打开论文'],
    ['site', 'admin', 'member', '你已经是课题组的管理员', '进入'],
    ['channel', 'admin', 'member', '你已经是这个频道的管理员', '打开频道'],
  ] as const)('%s invite at or below the current %s role: already a member', async (kind, current, role, text, button) => {
    serve(lookup({ kind, myCurrentRole: current, role, targetId: kind === 'site' ? null : 3 }), { signedIn: true });
    renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByText(text);
    expect(screen.getByRole('button', { name: button })).toBeTruthy();
    expect(screen.queryByTestId(T.inviteAccept)).toBeNull();
  });

  test('切换账号 signs out and shows the register form for the same link', async () => {
    const server = serve(lookup(), { signedIn: true });
    renderWithApp(<InvitePage token={TOKEN} />);
    fireEvent.click(await screen.findByRole('button', { name: '切换账号' }));
    await screen.findByTestId(T.invitePassword);
    expect(server.callsTo('POST /api/auth/logout')).toHaveLength(1);
  });

  test('a link that died meanwhile: the 410 refreshes the card', async () => {
    const server = serve(lookup(), { signedIn: true });
    server.on('POST /api/invites/accept/:token', apiError(410, 'gone', '邀请链接已过期', { reason: 'expired' }));
    renderWithApp(<InvitePage token={TOKEN} />);
    fireEvent.click(await screen.findByTestId(T.inviteAccept));
    server.on('GET /api/invites/lookup/:token', { ...lookup(), valid: false, reason: 'expired', targetName: null, loggedIn: true });
    await screen.findByText('这个邀请链接已经过期了。');
  });
});

describe('InvitePage — registering', () => {
  test('checks fields locally, then registers with the preselected colour and lands on the redirect', async () => {
    const server = serve(lookup());
    const { loc } = renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByTestId(T.inviteDisplayName);
    fireEvent.click(screen.getByTestId(T.inviteAccept));
    expect(screen.getByText('请输入显示名')).toBeTruthy();
    expect(screen.getByText('用户名要 2–32 个字符')).toBeTruthy();
    expect(screen.getByText('密码至少 10 个字符')).toBeTruthy();
    expect(server.callsTo('POST /api/auth/register')).toEqual([]);

    fill(T.inviteDisplayName, ' 王五 ');
    fill(T.inviteUsername, 'WangWu');
    fill(T.invitePassword, 'a long enough secret');
    expect((screen.getByTestId(T.inviteUsername) as HTMLInputElement).value).toBe('wangwu');
    fireEvent.click(screen.getByTestId(T.inviteAccept));
    await waitFor(() => expect(loc.history.at(-1)).toBe('/p/12'));
    expect(server.callsTo('POST /api/auth/register')[0]!.body).toEqual({
      inviteToken: TOKEN, username: 'wangwu', displayName: '王五', password: 'a long enough secret', colorIndex: 3,
    });
    expect(useSession.getState().status).toBe('authenticated');
  });

  test('the colour the group uses least is preselected (DESIGN §2.1); without a suggestion the server picks', async () => {
    serve(lookup({ suggestedColorIndex: 6 }));
    const first = renderWithApp(<InvitePage token={TOKEN} />);
    const group = await screen.findByRole('radiogroup', { name: '你的颜色' });
    expect(within(group).getAllByRole('radio').filter(r => r.getAttribute('aria-checked') === 'true').map(r => r.getAttribute('aria-label'))).toEqual(['紫']);
    expect(screen.queryByText('不选的话，自动分配组里用得最少的颜色。')).toBeNull();
    first.unmount();
    teardown();

    const server = serve(lookup({ suggestedColorIndex: null }));
    renderWithApp(<InvitePage token={TOKEN} />);
    const none = await screen.findByRole('radiogroup', { name: '你的颜色' });
    expect(within(none).getAllByRole('radio').some(r => r.getAttribute('aria-checked') === 'true')).toBe(false);
    expect(screen.getByText('不选的话，自动分配组里用得最少的颜色。')).toBeTruthy();
    fill(T.inviteDisplayName, '王五');
    fill(T.inviteUsername, 'wangwu');
    fill(T.invitePassword, 'a long enough secret');
    fireEvent.click(screen.getByTestId(T.inviteAccept));
    await waitFor(() => expect(server.callsTo('POST /api/auth/register')).toHaveLength(1));
    expect(server.callsTo('POST /api/auth/register')[0]!.body).not.toHaveProperty('colorIndex');
  });

  test('a chosen colour is sent; the preview uses it', async () => {
    const server = serve(lookup());
    renderWithApp(<InvitePage token={TOKEN} />);
    const group = await screen.findByRole('radiogroup', { name: '你的颜色' });
    fireEvent.click(within(group).getByRole('radio', { name: '蓝' }));
    expect(within(group).getByRole('radio', { name: '蓝' }).getAttribute('aria-checked')).toBe('true');
    fill(T.inviteDisplayName, '王五');
    fill(T.inviteUsername, 'wangwu');
    fill(T.invitePassword, 'a long enough secret');
    fireEvent.click(screen.getByTestId(T.inviteAccept));
    await waitFor(() => expect(server.callsTo('POST /api/auth/register')).toHaveLength(1));
    expect(server.callsTo('POST /api/auth/register')[0]!.body).toMatchObject({ colorIndex: 5 });
  });

  test('a taken username comes back on its field', async () => {
    const server = serve(lookup());
    server.on('POST /api/auth/register', apiError(409, 'conflict', '用户名已被占用', [{ path: ['username'], message: '用户名已被占用' }]));
    renderWithApp(<InvitePage token={TOKEN} />);
    await screen.findByTestId(T.inviteDisplayName);
    fill(T.inviteDisplayName, '王五');
    fill(T.inviteUsername, 'alice');
    fill(T.invitePassword, 'a long enough secret');
    fireEvent.click(screen.getByTestId(T.inviteAccept));
    expect((await screen.findByText('用户名已被占用')).className).toBe('lt-field-error');
  });
});
