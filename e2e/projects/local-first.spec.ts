// WP3 browser e2e (ARCH §5.5 local-first, §11 WP3 acceptance, REQUIREMENTS 部署与校外使用 2): with real
// IndexedDB in Chrome —
//   1. a file opened once shows its local copy after a reload while offline;
//   2. edits made offline survive closing the tab and reach the server when the paper is opened online;
//   3. an explicit logout deletes the user's lt:<userId>:* databases; an expired session (401) keeps them.
//
// @integration: needs WP7's editor, the shell's Service Worker and session snapshot (WP0.5) and WP2's channel
// page (the logout menu), so it runs from the integration phase on (§11.0). Production build, as e2e always is.

import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { T } from '../../packages/web/src/app/testids.ts';
import { seedProject } from '../harness/data.ts';
import { SEED_PASSWORD, SEED_USERS, seededUsers, storageStatePath } from '../harness/env.ts';

const WIDE = { viewport: { width: 1440, height: 900 } };
const ORIGINAL = 'Offline original sentence.';
const MAIN = `\\documentclass{article}\n\\begin{document}\n${ORIGINAL}\n\\end{document}\n`;

function editorText(page: Page): Promise<string> {
  return page.getByTestId(T.editor).locator('.cm-content').evaluate(el => [...el.querySelectorAll('.cm-line')].map(l => l.textContent ?? '').join('\n'));
}

/** Names of this origin's IndexedDB databases. */
function databases(page: Page): Promise<string[]> {
  return page.evaluate(async () => (await indexedDB.databases()).map(d => d.name ?? ''));
}

/** Opens the paper online and waits until it can come back offline: shell cached and controlled, local copy written. */
async function openOnceOnline(page: Page, projectId: number, fileDb: string): Promise<void> {
  await page.goto(`/p/${projectId}`);
  await expect(page.getByTestId(T.editor).locator('.cm-line', { hasText: ORIGINAL })).toBeVisible({ timeout: 20_000 });
  await page.evaluate(async () => {
    await navigator.serviceWorker?.ready;
  });
  await expect.poll(() => databases(page), { timeout: 10_000 }).toContain(fileDb);
  // A reload while online: the Service Worker now controls the page, and pagehide wrote the query snapshot.
  await page.reload();
  await expect(page.getByTestId(T.editor).locator('.cm-line', { hasText: ORIGINAL })).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker?.controller !== null)).toBe(true);
}

async function newContext(browser: import('@playwright/test').Browser, who: 'alice' | 'bob'): Promise<BrowserContext> {
  return browser.newContext({ ...WIDE, storageState: storageStatePath(who) });
}

test('offline reload shows the local copy; an offline edit reaches the server after the tab was closed @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const project = await seedProject({ owner: 'alice', name: 'Local-first e2e', files: { 'main.tex': MAIN } });
  const fileId = project.files.find(f => f.path === 'main.tex')!.id;
  const fileDb = `lt:${seededUsers().alice.id}:file:${fileId}`;
  const ctx = await newContext(browser, 'alice');
  try {
    const page = await ctx.newPage();
    await openOnceOnline(page, project.id, fileDb);

    // 1. Offline reload: the editor shows the local copy straight away.
    await ctx.setOffline(true);
    await page.reload();
    await expect(page.getByTestId(T.editor).locator('.cm-line', { hasText: ORIGINAL })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('img', { name: '离线' })).toBeVisible();
    await expect(page.getByTestId(T.offlineBanner)).toContainText('连接已断开', { timeout: 10_000 });

    // 2. Type offline; the banner counts the file (not one "处" per keystroke); close the tab (no
    //    beforeunload prompt in automation).
    await page.getByTestId(T.editor).locator('.cm-line', { hasText: ORIGINAL }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Typed offline.');
    await expect(page.getByTestId(T.offlineBanner)).toContainText('1 个文件有未同步的修改', { timeout: 5000 });
    await page.waitForTimeout(500);   // y-indexeddb writes on the update; give it a moment
    // Still offline after a reload, the edit is still pending — and the banner still says so (the local copy
    // holds edits beyond what the server last acknowledged).
    await page.reload();
    await expect(page.getByTestId(T.editor).locator('.cm-line', { hasText: 'Typed offline.' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(T.offlineBanner)).toContainText('1 个文件有未同步的修改', { timeout: 10_000 });
    await page.close();

    // Back online, a new tab: the edit kept in IndexedDB goes to the server.
    await ctx.setOffline(false);
    const again = await ctx.newPage();
    await again.goto(`/p/${project.id}`);
    await expect.poll(async () => (await again.request.get(`/api/files/${fileId}/raw`)).text(), { timeout: 15_000 })
      .toContain(`${ORIGINAL} Typed offline.`);
    expect(await editorText(again)).toContain('Typed offline.');
  } finally {
    await ctx.close();
  }
});

test('logout deletes the lt:<userId>:* databases, an expired session keeps them @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const project = await seedProject({ owner: 'bob', name: 'Logout e2e', files: { 'main.tex': MAIN } });
  const fileId = project.files.find(f => f.path === 'main.tex')!.id;
  const bobId = seededUsers().bob.id;
  const fileDb = `lt:${bobId}:file:${fileId}`;

  // Sessions of their own (signing in through the form), so the seeded storageState stays valid for other specs.
  const signIn = async (ctx: BrowserContext): Promise<Page> => {
    const page = await ctx.newPage();
    await page.goto('/login');
    await page.getByTestId(T.loginUser).fill(SEED_USERS.bob.username);
    await page.getByTestId(T.loginPassword).fill(SEED_PASSWORD);
    await page.getByTestId(T.loginSubmit).click();
    await page.waitForURL(url => !url.pathname.startsWith('/login'));
    return page;
  };

  // An expired session: the server forgets it behind the app's back; the next request is a 401.
  const ctx1 = await browser.newContext(WIDE);
  try {
    const page = await signIn(ctx1);
    await openOnceOnline(page, project.id, fileDb);
    await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST', headers: { 'X-Labtex-Csrf': '1' } }));
    await page.reload();
    await page.waitForURL(/\/login/, { timeout: 15_000 });
    expect(await databases(page)).toContain(fileDb);
  } finally {
    await ctx1.close();
  }

  // An explicit logout (the group menu on the channel page): every lt:<bobId>:* database goes.
  const ctx2 = await browser.newContext(WIDE);
  try {
    const page = await signIn(ctx2);
    await openOnceOnline(page, project.id, fileDb);
    await page.goto('/');
    await page.locator('.lt-group-btn').click();
    await page.getByRole('menuitem', { name: '退出登录' }).click();
    await page.waitForURL(/\/login/, { timeout: 15_000 });
    await expect.poll(async () => (await databases(page)).filter(n => n.startsWith(`lt:${bobId}:`)), { timeout: 10_000 }).toEqual([]);
  } finally {
    await ctx2.close();
  }
});
