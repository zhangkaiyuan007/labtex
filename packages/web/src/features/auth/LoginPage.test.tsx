// /login (DESIGN §2.1): group name, field checks, wrong credentials on top of the card, the redirect to a
// same-origin `next`, the forced password change after an admin reset (and the users map the server's
// password gate withheld until then), and no redirect on an unverified session snapshot (ARCH §8.3).

import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Route, Switch } from 'wouter';
import { useSession } from '../../app/stores/session.ts';
import { me, publicSettings, userSummary } from '../../app/testing/fixtures.ts';
import { T } from '../../app/testids.ts';
import { LoginPage } from './LoginPage.tsx';
import { apiError, fakeServer, renderWithApp, teardown } from './test-support.tsx';

const INFO = { groupName: '张老师课题组', version: '0.1.0' };
const anonymous = apiError(401, 'unauthenticated', '请先登录');

/** A server where `alice` / `correct horse battery` signs in; `me` answers 401 until then. */
function serve(user = me(1, 'Alice')) {
  let signedIn = false;
  const server = fakeServer({
    'GET /api/public/info': INFO,
    'GET /api/auth/me': () => (signedIn ? { user, settings: publicSettings(), epoch: 1 } : anonymous),
    'GET /api/users': { users: [] },
    'POST /api/auth/login': ({ body }) => {
      const b = body as { username: string; password: string };
      if (b.username !== 'alice' || b.password !== 'correct horse battery') return apiError(401, 'unauthenticated', '用户名或密码不对');
      signedIn = true;
      return { user };
    },
    'POST /api/me/password': { ok: true },
  });
  return server;
}

const fill = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

afterEach(() => {
  teardown();
  vi.restoreAllMocks();
});

describe('LoginPage', () => {
  test('shows the group name and version, focuses the username', async () => {
    serve();
    renderWithApp(<LoginPage />, { path: '/login' });
    expect(screen.getByRole('heading', { name: 'labtex' })).toBeTruthy();
    await screen.findByText('张老师课题组');
    expect(screen.getByText('· v0.1.0')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId(T.loginUser));
    expect(screen.getByText('没有账号？请向管理员索取邀请链接')).toBeTruthy();
  });

  test('empty fields are field errors; nothing is sent', async () => {
    const server = serve();
    renderWithApp(<LoginPage />, { path: '/login' });
    fireEvent.click(screen.getByTestId(T.loginSubmit));
    expect(screen.getByText('请输入用户名')).toBeTruthy();
    expect(screen.getByText('请输入密码')).toBeTruthy();
    expect(server.callsTo('POST /api/auth/login')).toEqual([]);
  });

  test('wrong credentials: one message at the top of the card', async () => {
    serve();
    renderWithApp(<LoginPage />, { path: '/login' });
    fill(T.loginUser, 'alice');
    fill(T.loginPassword, 'nope nope nope');
    fireEvent.click(screen.getByTestId(T.loginSubmit));
    expect((await screen.findByText('用户名或密码不对')).className).toBe('lt-auth-alert');
  });

  test('signing in reloads the session and goes to `next` (same-origin only)', async () => {
    const server = serve();
    const { loc } = renderWithApp(<LoginPage />, { path: '/login?next=%2Fp%2F3%3Fthread%3D2' });
    fill(T.loginUser, ' alice ');
    fill(T.loginPassword, 'correct horse battery');
    fireEvent.submit(screen.getByTestId(T.loginSubmit).closest('form')!);
    await waitFor(() => expect(loc.history.at(-1)).toBe('/p/3?thread=2'));
    expect(server.callsTo('POST /api/auth/login')[0]!.body).toEqual({ username: 'alice', password: 'correct horse battery' });
    expect(useSession.getState()).toMatchObject({ status: 'authenticated', verified: true });
  });

  test('a foreign `next` falls back to /', async () => {
    serve();
    const { loc } = renderWithApp(<LoginPage />, { path: '/login?next=https%3A%2F%2Fevil.example%2F' });
    fill(T.loginUser, 'alice');
    fill(T.loginPassword, 'correct horse battery');
    fireEvent.click(screen.getByTestId(T.loginSubmit));
    await waitFor(() => expect(loc.history.at(-1)).toBe('/'));
  });

  test('a temporary password leads to the forced change first', async () => {
    const server = serve(me(1, 'Alice', { mustChangePassword: true }));
    const { loc } = renderWithApp(<LoginPage />, { path: '/login?next=%2Fsettings' });
    fill(T.loginUser, 'alice');
    fill(T.loginPassword, 'correct horse battery');
    fireEvent.click(screen.getByTestId(T.loginSubmit));
    await screen.findByRole('heading', { name: '设置新密码' });
    expect(screen.queryByLabelText('当前密码')).toBeNull();
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'a brand new secret' } });
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'a brand new secret' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并继续' }));
    await waitFor(() => expect(loc.history.at(-1)).toBe('/settings'));
    expect(server.callsTo('POST /api/me/password')[0]!.body).toEqual({ oldPassword: 'correct horse battery', newPassword: 'a brand new secret' });
    expect(useSession.getState().me?.mustChangePassword).toBe(false);
  });

  test('after the forced change the users map is loaded again before leaving /login', async () => {
    // The server's password gate (auth/password-gate.ts) answers 403 to GET /api/users until the change, so the
    // map loadSession() asked for at sign-in holds only Alice; without a reload everyone else would read
    // "已删除的用户" until a full page reload.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const server = serve(me(1, 'Alice', { mustChangePassword: true }));
    let changed = false;
    let answerUsers: (() => void) | null = null;
    const everyone = { users: [userSummary(1, 'Alice'), userSummary(2, '张老师')] };
    server.on('GET /api/users', () => changed
      ? new Promise(resolve => { answerUsers = () => resolve(everyone); })
      : apiError(403, 'forbidden', '请先设置新密码', { reason: 'must_change_password' }));
    server.on('POST /api/me/password', () => {
      changed = true;
      return { ok: true };
    });
    const { loc } = renderWithApp(<LoginPage />, { path: '/login?next=%2Fc%2F1' });
    fill(T.loginUser, 'alice');
    fill(T.loginPassword, 'correct horse battery');
    fireEvent.click(screen.getByTestId(T.loginSubmit));
    await screen.findByRole('heading', { name: '设置新密码' });
    await waitFor(() => expect(server.callsTo('GET /api/users')).toHaveLength(1));
    expect([...useSession.getState().users.keys()]).toEqual([1]);

    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'a brand new secret' } });
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'a brand new secret' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并继续' }));
    await waitFor(() => expect(server.callsTo('GET /api/users')).toHaveLength(2));
    // Still on /login, button spinning, until the map is in.
    expect(loc.history.at(-1)).toBe('/login?next=%2Fc%2F1');
    expect(screen.getByRole('button', { name: '保存并继续' }).getAttribute('aria-busy')).toBe('true');
    answerUsers!();
    await waitFor(() => expect(loc.history.at(-1)).toBe('/c/1'));
    expect(useSession.getState().users.get(2)?.displayName).toBe('张老师');
    expect(useSession.getState().me?.mustChangePassword).toBe(false);
  });

  test('a confirmed session redirects at once; an unverified snapshot waits for the server', async () => {
    serve();
    // Snapshot from the last visit, not yet checked: stay on the form until GET /api/auth/me answers (401 here).
    useSession.setState({ status: 'authenticated', verified: false, me: me(1, 'Alice') });
    const { loc } = renderWithApp(<LoginPage />, { path: '/login' });
    expect(screen.getByTestId(T.loginUser)).toBeTruthy();
    await waitFor(() => expect(useSession.getState().status).toBe('anonymous'));
    expect(loc.history).toEqual(['/login']);
  });

  test('already signed in (confirmed): straight to next', async () => {
    serve();
    useSession.getState().setAuthenticated(me(1, 'Alice'), publicSettings(), 1);
    const { loc } = renderWithApp(<LoginPage />, { path: '/login?next=%2Fprojects' });
    await waitFor(() => expect(loc.history.at(-1)).toBe('/projects'));
  });

  test('signed in but the password change is still due: the form asks for the temporary password, then next', async () => {
    // The path a session gate takes for mustChangePassword (contract-changes "WP1 · RequireAuth"): the user
    // signed in earlier and left before changing it, so the temporary password is not known here.
    const user = me(1, 'Alice', { mustChangePassword: true });
    const server = fakeServer({
      'GET /api/public/info': INFO,
      'GET /api/auth/me': { user, settings: publicSettings(), epoch: 1 },
      'GET /api/users': { users: [] },
      'POST /api/me/password': { ok: true },
    });
    useSession.getState().setAuthenticated(user, publicSettings(), 1);
    // Inside a route as in app/router.tsx: leaving /login unmounts the page.
    const { loc } = renderWithApp(<Switch><Route path="/login"><LoginPage /></Route></Switch>, { path: '/login?next=%2Fprojects' });
    await screen.findByRole('heading', { name: '设置新密码' });
    expect(loc.history).toEqual(['/login?next=%2Fprojects']);
    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'TempPass1234abcd' } });
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'a brand new secret' } });
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'a brand new secret' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并继续' }));
    await waitFor(() => expect(loc.history.at(-1)).toBe('/projects'));
    expect(server.callsTo('POST /api/me/password')[0]!.body).toEqual({ oldPassword: 'TempPass1234abcd', newPassword: 'a brand new secret' });
    expect(useSession.getState().me?.mustChangePassword).toBe(false);
    // The boot-time GET /api/users hit the password gate too; the change reloads it.
    expect(server.callsTo('GET /api/users')).toHaveLength(1);
  });
});
