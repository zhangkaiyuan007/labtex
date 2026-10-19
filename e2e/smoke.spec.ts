// Smoke tests (ARCH §9.6). scripts/ci.sh runs this file under the fake and the worker runner.
//
// "harness" — what the e2e harness itself promises, runnable from day one: the web build is served with SPA
// fallback, /login boots the React app, the users global setup created with `labtex user:create` exist with the
// right roles, and their sessions are accepted by core.
//
// "@integration" — core reports its compile worker as up (WP4; under the worker runners that is the real Rust
// process), and the cross-module path through the real UI (login → channel → paper → typing → auto-compiled
// PDF → the paper is live in the channel), which needs WP1, WP2, WP3, WP4, WP7 and WP9. Both run from
// integration on.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { Channel, ProjectDetail } from '@labtex/shared';
import { openDb } from '../packages/server/src/db/db.ts';
import { T } from '../packages/web/src/app/testids.ts';
import { api, seedProject } from './harness/data.ts';
import { BASE_URL, E2E_PATHS, e2eRunner, SEED_PASSWORD, SEED_USERS, seededUsers, storageStatePath, type SeedName } from './harness/env.ts';
import { freshServer } from './harness/fresh.ts';

/**
 * Opens /api/events in the page and returns the HTTP status and, when authenticated, the first `hello` frame
 * (§5.6). Reads only until that frame and then aborts: the stream itself never ends.
 */
async function openEventStream(page: Page): Promise<{ status: number; hello: { userId: number } | null }> {
  return page.evaluate(async () => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 10_000);
    try {
      const res = await fetch('/api/events', { signal: abort.signal, headers: { accept: 'text/event-stream' } });
      if (!res.ok || !res.body) return { status: res.status, hello: null };
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return { status: res.status, hello: null };
        buffered += decoder.decode(value, { stream: true });
        // Frames are `id: …\nevent: …\ndata: …\n\n`; comments (`: ping`) and other frames are skipped.
        for (const frame of buffered.split('\n\n').slice(0, -1)) {
          const lines = frame.split('\n');
          if (!lines.includes('event: hello')) continue;
          const data = lines.find((l) => l.startsWith('data: '));
          return { status: res.status, hello: data ? JSON.parse(data.slice('data: '.length)) : null };
        }
      }
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  });
}

test.describe('harness', () => {
  test('core is healthy and /login boots the app', async ({ page }) => {
    const uncaught: string[] = [];
    page.on('pageerror', (err) => uncaught.push(err.message));

    expect((await page.request.get('/healthz')).status()).toBe(200);

    const res = await page.goto('/login');
    expect(res?.status()).toBe(200);
    expect(res?.headers()['content-type']).toContain('text/html');
    // The SPA mounted something into its root element.
    await expect(page.locator('#root')).not.toBeEmpty();
    expect(uncaught).toEqual([]);
  });

  test('an anonymous event stream is rejected', async ({ page }) => {
    await page.goto('/healthz');
    expect((await openEventStream(page)).status).toBe(401);
  });

  test('the seed users were created by the CLI with their roles and colours', () => {
    const db = openDb(join(E2E_PATHS.data, 'labtex.db'));
    try {
      const rows = db.all<{ id: number; username: string; site_role: string; color_index: number; action: string | null }>(
        `SELECT u.id, u.username, u.site_role, u.color_index,
                (SELECT a.action FROM audit_log a WHERE a.target = 'user:' || u.id AND json_extract(a.data, '$.via') = 'cli') AS action
         FROM users u ORDER BY u.id`);
      const seeded = seededUsers();
      for (const name of Object.keys(SEED_USERS) as SeedName[]) {
        const spec = SEED_USERS[name];
        expect(rows).toContainEqual({
          id: seeded[name].id, username: spec.username, site_role: spec.siteRole, color_index: spec.colorIndex, action: 'user.create',
        });
      }
    } finally {
      db.close();
    }
  });

  test('freshServer() starts a second core with an empty database and removes it on close', async ({ page }) => {
    const fresh = await freshServer();
    try {
      expect(fresh.url).not.toBe(BASE_URL);
      const res = await page.goto(`${fresh.url}/login`);
      expect(res?.status()).toBe(200);
      const db = openDb(join(fresh.dataDir, 'labtex.db'));
      try {
        expect(db.get<{ n: number }>('SELECT count(*) AS n FROM users')!.n).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      await fresh.close();
    }
    expect(existsSync(fresh.dataDir)).toBe(false);
  });

  for (const name of Object.keys(SEED_USERS) as SeedName[]) {
    test(`seeded session for ${name} is accepted`, async ({ browser }) => {
      const context = await browser.newContext({ storageState: storageStatePath(name) });
      try {
        const page = await context.newPage();
        await page.goto('/healthz');
        const { status, hello } = await openEventStream(page);
        expect(status).toBe(200);
        expect(hello?.userId).toBe(seededUsers()[name].id);
      } finally {
        await context.close();
      }
    });
  }
});

test('core reaches its compile worker: /healthz says worker "up" @integration', async ({ request }) => {
  // The worker runners start a real labtex-worker (server.mjs); the fake runner has core's in-process FakeWorker.
  // Either way it is WP4's compile service that reports the state, so this runs from integration on.
  await expect.poll(async () => ((await (await request.get('/healthz')).json()) as { worker: string }).worker,
    { timeout: 15_000, message: `runner ${e2eRunner()}` }).toBe('up');
});

test('login → channel → paper → typing → auto-compiled PDF → live in the channel @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const wide = { viewport: { width: 1920, height: 1080 } };   // the PDF pane is open by default at this width (DESIGN §2.4)
  const ctx = await browser.newContext(wide);
  const viewer = await browser.newContext({ ...wide, storageState: storageStatePath('bob') });
  try {
    // Log in through the form (WP1).
    const page = await ctx.newPage();
    await page.goto('/login');
    await page.getByTestId(T.loginUser).fill(SEED_USERS.alice.username);
    await page.getByTestId(T.loginPassword).fill(SEED_PASSWORD);
    await page.getByTestId(T.loginSubmit).click();
    await expect(page).not.toHaveURL(/\/login/);

    // A public channel (WP2). DESIGN gives the "+" next to 频道 no test id, so the channel is created through
    // the API with the session the form just set; the channel page then has to show it.
    const slug = `smoke-${Date.now().toString(36)}`;
    const { channel } = await api<{ channel: Channel }>(page.request, 'POST', '/api/channels', { name: slug, slug, visibility: 'public' });
    await page.goto(`/c/${channel.id}`);
    await expect(page.getByTestId(T.channel(channel.id))).toBeVisible();

    // A paper through the new-paper dialog (WP3). The channel is picked explicitly: which one the dialog
    // preselects (DESIGN §2.11 "我最近访问的频道") is WP3's own spec, and other specs leave channels behind.
    await page.goto('/projects');
    await page.getByTestId(T.projectNew).click();
    const dialog = page.getByRole('dialog');
    await page.getByTestId(T.projectName).fill('Smoke paper');
    await dialog.getByLabel('所属频道').selectOption(String(channel.id));
    await dialog.getByRole('button', { name: '创建' }).click();
    await page.waitForURL(/\/p\/\d+/);
    const projectId = Number(/\/p\/(\d+)/.exec(page.url())![1]);
    const { project } = await api<{ project: ProjectDetail }>(page.request, 'GET', `/api/projects/${projectId}`);
    expect(project.channelId).toBe(channel.id);

    // Typing (WP7) makes the paper dirty; with the PDF pane open, auto-compile runs (WP4) and the PDF shows (WP9).
    const content = page.getByTestId(T.editor).locator('.cm-content');
    await content.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('\nSmoke test, typed by Alice.');
    await expect(page.getByTestId(T.pdfViewer).locator('canvas').first()).toBeVisible({ timeout: 30_000 });

    // Bob opens the channel and sees the paper in "正在编辑" while Alice is active in it (WP2, WP3 presence).
    const bob = await viewer.newPage();
    await bob.goto(`/c/${channel.id}`);
    await page.keyboard.type(' More.');
    await expect(bob.getByTestId(T.livePaper(projectId))).toBeVisible({ timeout: 15_000 });
  } finally {
    await ctx.close();
    await viewer.close();
  }
});

test('a warm reload paints the page without holding it behind the page spinner (React\'s 300 ms fallback throttle) @integration', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: storageStatePath('alice'), viewport: { width: 1440, height: 900 } });
  try {
    const page = await ctx.newPage();
    // How long the page fallback (PageFallback: "正在加载页面") is on screen during each load.
    await ctx.addInitScript(() => {
      const w = window as unknown as { __fallbackMs: number; __fallbackSince: number | null };
      w.__fallbackMs = 0;
      w.__fallbackSince = null;
      const check = () => {
        // The page fallback, a workspace panel's inline one, and the PDF viewer's (all readyLazy now).
        const shown = document.querySelector('.lt-page-center[aria-busy="true"] [aria-label="正在加载页面"], .lt-fill-center[aria-busy="true"] [aria-label="正在加载页面"], .lt-pdf-empty [aria-label="正在加载 PDF 查看器"]') !== null;
        if (shown && w.__fallbackSince === null) w.__fallbackSince = performance.now();
        if (!shown && w.__fallbackSince !== null) {
          w.__fallbackMs += performance.now() - w.__fallbackSince;
          w.__fallbackSince = null;
        }
      };
      new MutationObserver(check).observe(document, { childList: true, subtree: true, attributes: true });
    });
    const { channel } = await api<{ channel: Channel }>(page.request, 'POST', '/api/channels', {
      name: '热加载', slug: `warm-${Date.now().toString(36)}`, visibility: 'private',
    });
    const project = await seedProject({ owner: 'alice', name: '热加载论文', files: { 'main.tex': '\\documentclass{article}\n\\begin{document}\nWarm.\n\\end{document}\n' } });
    const pages = [
      { url: `/c/${channel.id}-${channel.slug}/t/${channel.generalTopicId}`, ready: page.getByTestId(T.composer) },
      { url: `/p/${project.id}`, ready: page.getByTestId(T.editor) },
    ];
    for (const { url, ready } of pages) {
      await page.goto(url);
      await expect(ready).toBeVisible({ timeout: 15_000 });
      // Warm: the Service Worker controls the page and holds the chunks; the query cache is in IndexedDB.
      await page.evaluate(() => navigator.serviceWorker?.ready);
      await page.reload();
      await expect(ready).toBeVisible();
      const samples: number[] = [];
      for (let i = 0; i < 3; i++) {
        await page.reload();
        await expect(ready).toBeVisible();
        samples.push(await page.evaluate(() => {
          const w = window as unknown as { __fallbackMs: number; __fallbackSince: number | null };
          return w.__fallbackMs + (w.__fallbackSince === null ? 0 : performance.now() - w.__fallbackSince);
        }));
      }
      // React.lazy pages kept the spinner up for >= 300 ms on every warm load; a ready page needs none of that.
      expect(Math.max(...samples), `${url}: page fallback on screen per warm load: ${samples.map(Math.round).join(', ')} ms`).toBeLessThan(150);
    }
  } finally {
    await ctx.close();
  }
});
