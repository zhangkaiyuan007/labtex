// What the channel pages do ahead of the click (ARCH §8.13, §8.3; §11 WP2 2026-10-14 acceptance):
//   - the idle prefetch of the editor chunk waits for the page's data, and a first visit leaves it to the
//     Service Worker's precache;
//   - resting 150 ms on a paper topic prefetches the paper's REST queries and downloads the editor and PDF chunks,
//     but never opens a WebSocket (no collab session, no openFile); sweeping past does nothing; the click then
//     connects as usual;
//   - after a reload the channel list is painted from the persisted query cache before /api/channels answers,
//     and refetched once the event stream says hello.
//
// @integration: the click into the paper needs WP3's page and CollabSession; the restore needs WP0's session
// snapshot and a running core, so these run from integration on (§11.0).

import { expect, test } from '@playwright/test';
import { T } from '../../packages/web/src/app/testids.ts';
import { seedProject } from '../harness/data.ts';
import { builtFile, makeChannel, open } from './helpers.ts';

/** features/channels/data/prefetch.ts IDLE_MIN_DELAY_MS (not imported: the module needs a browser). */
const IDLE_MIN_DELAY_MS = 3000;

test('hovering a paper topic prefetches REST and chunks, never a WebSocket; a sweep does nothing @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const project = await seedProject({ owner: 'alice', name: '悬停预取', files: { 'main.tex': '\\documentclass{article}\n\\begin{document}\nX\n\\end{document}\n' } });
    const { page } = alice;
    const requests: string[] = [];
    const sockets: string[] = [];
    page.on('request', r => requests.push(new URL(r.url()).pathname));
    page.on('websocket', ws => sockets.push(ws.url()));
    const pdfChunk = `/${builtFile('src/features/pdf/index.ts')}`;
    const editorChunk = `/${builtFile('src/features/editor/index.ts')}`;
    const projectApi = `/api/projects/${project.id}`;

    await page.goto(`/c/${project.channelId}`);
    const row = page.getByTestId(T.topic(project.topicId));
    await expect(row).toBeVisible();
    // First visit: the Service Worker installs and precaches every chunk, so the page does not import the
    // editor chunk on its own as well (on a cold load that competed with the topic's own requests).
    const swHas = (path: string) => page.evaluate(async p => {
      for (const k of await caches.keys()) if (await (await caches.open(k)).match(p)) return true;
      return false;
    }, path);
    await expect.poll(() => swHas(editorChunk), { timeout: 15_000 }).toBe(true);
    await page.waitForTimeout(IDLE_MIN_DELAY_MS + 1000);
    expect(requests).not.toContain(editorChunk);
    // Controlled by the Service Worker (a reload): once the page has its data, the idle prefetch imports the
    // editor chunk by itself, the PDF chunk not.
    await page.reload();
    await expect(row).toBeVisible();
    await expect.poll(() => requests.includes(editorChunk), { timeout: 15_000 }).toBe(true);
    expect(requests).not.toContain(pdfChunk);

    // A sweep across the row (well under 150 ms) asks for nothing.
    await row.hover();
    await page.mouse.move(1, 1);
    await page.waitForTimeout(400);
    expect(requests.filter(p => p.startsWith(projectApi))).toEqual([]);
    expect(requests).not.toContain(pdfChunk);

    // Resting on it: the two REST queries and the PDF chunk (the editor chunk is in already), and no socket of
    // any kind.
    await row.hover();
    await expect.poll(() => requests.filter(p => p === projectApi || p === `${projectApi}/compile`).sort())
      .toEqual([projectApi, `${projectApi}/compile`]);
    await expect.poll(() => requests.includes(pdfChunk)).toBe(true);
    await page.waitForTimeout(500);
    expect(sockets).toEqual([]);

    // Resting again does not fetch again (the answers are fresh).
    await page.mouse.move(1, 1);
    await row.hover();
    await page.waitForTimeout(400);
    expect(requests.filter(p => p === projectApi)).toHaveLength(1);

    // The click opens the paper, and only now does the collab connection start.
    await row.click();
    await expect(page).toHaveURL(new RegExp(`/c/${project.channelId}[^/]*/t/${project.topicId}$`));
    await page.locator('.lt-th-actions').getByRole('button', { name: '打开论文' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${project.id}$`));
    await expect.poll(() => sockets.some(u => u.includes('/collab')), { timeout: 15_000 }).toBe(true);
  } finally {
    await alice.ctx.close();
  }
});

test('after a reload the channel list is painted from the persisted cache, then refetched @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const channel = await makeChannel(alice.page.request, { name: '持久化缓存' });
    const { page } = alice;
    await page.goto('/');
    await expect(page.getByTestId(T.channel(channel.id))).toBeVisible();
    // The snapshot is written at most every 5 s (and on pagehide); wait out one period so it surely holds the list.
    await page.waitForTimeout(6_000);

    // Hold every /api/channels answer until the list has been seen.
    let release: () => void = () => {};
    const gate = new Promise<void>(r => (release = r));
    let asked = 0;
    await page.route('**/api/channels', async route => {
      asked++;
      await gate;
      await route.continue();
    });
    await page.reload();
    await expect(page.getByTestId(T.channel(channel.id))).toBeVisible({ timeout: 5_000 });
    // Painted while the request (the refetch after hello, or the first fetch) is still held.
    await expect.poll(() => asked).toBeGreaterThan(0);
    release();   // the route stays: from now on it lets every request through
    await expect(page.getByTestId(T.channel(channel.id))).toBeVisible();
  } finally {
    await alice.ctx.close();
  }
});
