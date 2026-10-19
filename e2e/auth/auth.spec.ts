// WP1 browser e2e (ARCH §11 WP1, §9.6). Every test is @integration: they go through other work packages' pages
// (the channel home after sign-in is WP2's, the paper and its share dialog are WP3's), so they run from the
// integration phase on (§11.0).
//
//   1. bootstrap invite → register the first admin → generate a paper invite → a second person registers through
//      it and lands on /p/:id (the acceptance path of §11 WP1), on a fresh core with an empty database;
//   2. the sign-in form with a seeded user, and its wrong-password message;
//   3. the admin "网络" page for the admin, and its refusal (page and endpoint) for a member;
//   4. a personal preference (theme) that sticks across a reload.

import { expect, test, type Browser, type Page } from '@playwright/test';
import type { Channel, NetStatsResponse, ProjectDetail } from '@labtex/shared';
import { T } from '../../packages/web/src/app/testids.ts';
import { api } from '../harness/data.ts';
import { SEED_PASSWORD, SEED_USERS, storageStatePath } from '../harness/env.ts';
import { freshServer } from '../harness/fresh.ts';

/** Fills and submits the register form of /invite/:token (DESIGN §2.1 (B)). */
async function register(page: Page, who: { displayName: string; username: string; password: string }) {
  await page.getByTestId(T.inviteDisplayName).fill(who.displayName);
  await page.getByTestId(T.inviteUsername).fill(who.username);
  await page.getByTestId(T.invitePassword).fill(who.password);
  await page.getByTestId(T.inviteAccept).click();
}

async function withContext<R>(browser: Browser, opts: Parameters<Browser['newContext']>[0], fn: (page: Page) => Promise<R>): Promise<R> {
  const ctx = await browser.newContext(opts);
  try {
    return await fn(await ctx.newPage());
  } finally {
    await ctx.close();
  }
}

test('bootstrap invite → register admin → paper invite → a second person registers and lands on the paper @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const fresh = await freshServer();
  try {
    const bootstrap = await fresh.bootstrapInvite();
    const ctx = await browser.newContext({ baseURL: fresh.url, viewport: { width: 1600, height: 1000 } });
    let inviteUrl: string;
    let projectId: number;
    try {
      const page = await ctx.newPage();

      // The bootstrap invite is an admin site invite; registering consumes it and signs the admin in.
      await page.goto(bootstrap);
      await expect(page.getByRole('heading', { name: /邀请你加入/ })).toBeVisible();
      await expect(page.getByText(/访客身份/)).toHaveCount(0);
      await register(page, { displayName: '张老师', username: 'zhang', password: 'first admin password' });
      await page.waitForURL(`${fresh.url}/`);
      const me = await api<{ user: { siteRole: string } }>(page.request, 'GET', `${fresh.url}/api/auth/me`);
      expect(me.user.siteRole).toBe('admin');

      // The link works only once.
      const reused = await page.request.get(`${fresh.url}/api/invites/lookup/${bootstrap.split('/').pop()}`);
      expect(((await reused.json()) as { valid: boolean }).valid).toBe(false);

      // A channel and a paper (WP2 / WP3 endpoints; their creation UI is tested by those packages).
      const { channel } = await api<{ channel: Channel }>(page.request, 'POST', `${fresh.url}/api/channels`,
        { name: 'acl-2027', slug: 'acl-2027', visibility: 'private' });
      const { project } = await api<{ project: ProjectDetail }>(page.request, 'POST', `${fresh.url}/api/projects`,
        { name: '主稿 v3', channelId: channel.id });
      projectId = project.id;

      // The paper's share dialog (WP3) embeds InviteLinkSection (WP1): generate an editor link, shown once.
      await page.goto(`/p/${projectId}`);
      await page.getByRole('button', { name: '共享' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: '生成链接' }).click();
      const urlBox = dialog.getByLabel('邀请链接', { exact: true });
      await expect(urlBox).toHaveValue(new RegExp(`^${fresh.url}/invite/[A-Za-z0-9_-]{43}$`));
      inviteUrl = await urlBox.inputValue();
      await expect(dialog.getByText('这个链接只显示这一次，关掉对话框后就看不到了。')).toBeVisible();
    } finally {
      await ctx.close();
    }

    // Someone from outside the group: registers as a guest editor and lands on the paper.
    await withContext(browser, { baseURL: fresh.url }, async page => {
      await page.goto(inviteUrl);
      await expect(page.getByRole('heading', { name: '张老师 邀请你加入' })).toBeVisible();
      await expect(page.getByText('主稿 v3')).toBeVisible();
      await expect(page.getByText('# acl-2027 · 1 位成员')).toBeVisible();
      await expect(page.getByText('你将以访客身份加入：只能看到受邀的这篇论文，不能自己加入其他频道。')).toBeVisible();
      await register(page, { displayName: '王五', username: 'wangwu', password: 'guest password 1' });
      await page.waitForURL(`${fresh.url}/p/${projectId}`);
      const me = await api<{ user: { siteRole: string } }>(page.request, 'GET', `${fresh.url}/api/auth/me`);
      expect(me.user.siteRole).toBe('guest');
      const { project } = await api<{ project: ProjectDetail }>(page.request, 'GET', `${fresh.url}/api/projects/${projectId}`);
      expect(project.myRole).toBe('editor');
      // Not added to the paper's (private) channel: guests only get the paper (§4.2).
      const { channels } = await api<{ channels: Channel[] }>(page.request, 'GET', `${fresh.url}/api/channels`);
      expect(channels).toEqual([]);
    });
  } finally {
    await fresh.close();
  }
});

test('the sign-in form: wrong password on top of the card, then the right one leaves /login @integration', async ({ page }) => {
  await page.goto('/login?next=%2Fsettings');
  await expect(page.getByTestId(T.loginUser)).toBeFocused();
  await page.getByTestId(T.loginUser).fill(SEED_USERS.carol.username);
  await page.getByTestId(T.loginPassword).fill('definitely not it');
  await page.getByTestId(T.loginSubmit).click();
  await expect(page.getByText('用户名或密码不对')).toBeVisible();
  await page.getByTestId(T.loginPassword).fill(SEED_PASSWORD);
  await page.keyboard.press('Enter');
  await page.waitForURL('**/settings');
  await expect(page.getByRole('heading', { name: '资料' })).toBeVisible();
});

test('admin "网络": the table or its empty state for the admin; a refusal for members @integration', async ({ browser }) => {
  await withContext(browser, { storageState: storageStatePath('alice') }, async page => {
    const answered = page.waitForResponse(r => r.url().includes('/api/admin/net?windowMs=86400000'));
    await page.goto('/admin/net');
    await expect(page.getByRole('heading', { name: '网络' })).toBeVisible();
    await expect(page.getByText('良好 < 100 ms · 一般 < 250 ms · 较差 ≥ 250 ms（和论文顶栏的信号格同一套标准）')).toBeVisible();
    const stats = (await (await answered).json()) as NetStatsResponse;
    if (stats.users.length === 0) await expect(page.getByTestId('admin-net-empty')).toBeVisible();
    else await expect(page.getByTestId('admin-net-table')).toBeVisible();

    const hour = page.waitForRequest(r => r.url().includes('/api/admin/net?windowMs=3600000'));
    await page.getByRole('radio', { name: '1 小时' }).click();
    await hour;
  });

  await withContext(browser, { storageState: storageStatePath('bob') }, async page => {
    await page.goto('/admin/net');
    await expect(page.getByText('只有管理员能进入管理页。')).toBeVisible();
    expect((await page.request.get('/api/admin/net')).status()).toBe(403);
  });
});

test('a personal preference applies at once and survives a reload @integration', async ({ browser }) => {
  await withContext(browser, { storageState: storageStatePath('carol') }, async page => {
    await page.goto('/settings');
    const theme = page.getByRole('radiogroup', { name: '主题' });
    await theme.getByRole('radio', { name: '暗' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.getByRole('radiogroup', { name: '主题' }).getByRole('radio', { name: '跟随系统' }).click();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', /./);
  });
});
