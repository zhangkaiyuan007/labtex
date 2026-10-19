// Chat attachments and the outbox (ARCH §8.8, §9.6 channels/*, §11 WP2 2026-10-14 acceptance): a pasted 3 MB
// screenshot is downscaled to a WebP with a long edge of at most 2560 (the original when "原图" is on), shown at
// once from a blob: URL with upload progress; a message sent while offline survives a reload and goes out once
// the browser is back online, and a request whose answer was lost is retried with the same clientNonce — either
// way the server ends up with exactly one message.
//
// @integration: needs the session gate (WP0/WP1) and a running core with its attachment store, so it runs from
// integration on (§11.0).

import { expect, test, type Page } from '@playwright/test';
import type { Message } from '@labtex/shared';
import { T } from '../../packages/web/src/app/testids.ts';
import { bubble, makeChannel, messagesOf, open, openTopic, say } from './helpers.ts';

/**
 * Pastes a PNG screenshot of `width` × `height` into the composer, as Ctrl+V of an image does: a ClipboardEvent
 * whose clipboardData holds the file. A 1000 × 1000 block of noise makes the PNG about 3 MB (noise does not
 * compress). Returns the PNG's size.
 */
async function pasteScreenshot(page: Page, width = 3200, height = 1800): Promise<number> {
  return page.getByTestId(T.composer).evaluate(async (el, size) => {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size.width, size.height);
    const noise = ctx.createImageData(1000, 1000);
    for (let i = 0; i < noise.data.length; i++) noise.data[i] = i % 4 === 3 ? 255 : Math.floor(Math.random() * 256);
    ctx.putImageData(noise, 100, 100);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('toBlob'))), 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'screenshot.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return blob.size;
  }, { width, height });
}

/** Waits until the server has the message with this body and returns it. */
async function serverMessage(page: Page, topicId: number, body: string): Promise<Message> {
  let found: Message | undefined;
  await expect.poll(async () => {
    found = (await messagesOf(page.request, topicId)).find(m => m.body === body);
    return found !== undefined;
  }, { timeout: 15_000 }).toBe(true);
  return found!;
}

test('a pasted 3 MB screenshot goes out as a WebP of at most 2560 px, previewed while it uploads @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const channel = await makeChannel(alice.page.request, { name: '截图' });
    await openTopic(alice.page, channel, channel.generalTopicId);

    const pngBytes = await pasteScreenshot(alice.page);
    expect(pngBytes).toBeGreaterThan(2 * 1024 * 1024);
    const thumb = alice.page.locator('.lt-composer-files .lt-cfile img');
    await expect(thumb).toHaveAttribute('src', /^blob:/);
    // The downscale runs right away; the spinner goes when the WebP is ready.
    await expect(alice.page.locator('.lt-cfile-busy')).toBeHidden({ timeout: 10_000 });

    // Hold the upload a moment so the optimistic row can be seen: blob: preview and a progress bar.
    let release: () => void = () => {};
    const held = new Promise<void>(r => (release = r));
    await alice.page.route('**/api/attachments', async route => {
      await held;
      await route.continue();
    });
    await say(alice.page, '新的结果图');
    const pending = alice.page.locator('.lt-att-image[data-pending] img');
    await expect(pending).toHaveAttribute('src', /^blob:/);
    await expect(alice.page.getByRole('progressbar', { name: /上传/ })).toBeVisible();
    release();   // the route stays: from now on it lets every upload through

    const message = await serverMessage(alice.page, channel.generalTopicId, '新的结果图');
    expect(message.attachments).toHaveLength(1);
    const [att] = message.attachments;
    expect(att!.mime).toBe('image/webp');
    expect(Math.max(att!.width ?? 0, att!.height ?? 0)).toBeLessThanOrEqual(2560);
    expect(att!.width).toBe(2560);
    expect(att!.size).toBeLessThan(pngBytes);
    await expect(bubble(alice.page, '新的结果图').locator('img')).toHaveAttribute('src', new RegExp(`/api/attachments/${att!.id}/`));
  } finally {
    await alice.ctx.close();
  }
});

test('"原图" sends the screenshot as it was pasted @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const channel = await makeChannel(alice.page.request, { name: '原图' });
    await openTopic(alice.page, channel, channel.generalTopicId);
    const pngBytes = await pasteScreenshot(alice.page);
    await alice.page.getByRole('switch', { name: '发送原图' }).click();
    await say(alice.page, '原图在这');

    const message = await serverMessage(alice.page, channel.generalTopicId, '原图在这');
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0]).toMatchObject({ mime: 'image/png', size: pngBytes, width: 3200, height: 1800 });
  } finally {
    await alice.ctx.close();
  }
});

test('sent while offline → reload → back online: delivered once (same clientNonce) @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const channel = await makeChannel(alice.page.request, { name: '断网' });
    const topicId = channel.generalTopicId;
    const text = '断网时写的这一条';
    // Posting a message fails until `reachable`, for every page of the context: a tab that is closing while the
    // network returns may still send (that is the outbox doing its job), and the reload must find the message
    // still unsent to show that the outbox resumes it.
    let reachable = false;
    const nonces: string[] = [];
    await alice.ctx.route(`**/api/topics/${topicId}/messages`, route => {
      if (route.request().method() !== 'POST') return route.continue();
      nonces.push((route.request().postDataJSON() as { clientNonce: string }).clientNonce);
      return reachable ? route.continue() : route.abort('internetdisconnected');
    });
    await openTopic(alice.page, channel, topicId);

    // Offline: the message waits in the outbox (IndexedDB), shown as sending.
    await alice.ctx.setOffline(true);
    await say(alice.page, text);
    await expect(alice.page.locator('[data-pending]', { hasText: text })).toBeVisible();

    // Reload (the tab goes away while offline; a new one opens once the browser is online again).
    await alice.page.close();
    await alice.ctx.setOffline(false);
    const page = await alice.ctx.newPage();
    await openTopic(page, channel, topicId);
    // The new page found the message in the outbox and keeps trying (backoff) while the server is unreachable.
    await expect(page.locator('[data-pending]', { hasText: text })).toBeVisible();
    await expect.poll(() => nonces.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect((await messagesOf(page.request, topicId)).filter(m => m.body === text)).toHaveLength(0);

    // Back online: the next attempt goes through and the pending row becomes the server's message.
    reachable = true;
    await expect(bubble(page, text)).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-pending]', { hasText: text })).toHaveCount(0);
    const onServer = (await messagesOf(page.request, topicId)).filter(m => m.body === text);
    expect(onServer).toHaveLength(1);
    // Every attempt, before and after the reload, carried the one nonce the server stored.
    expect(new Set(nonces)).toEqual(new Set([onServer[0]!.clientNonce]));
  } finally {
    await alice.ctx.close();
  }
});

test('an answer lost on the way back: the retry carries the same nonce and the server keeps one message @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const channel = await makeChannel(alice.page.request, { name: '丢了回应' });
    const topicId = channel.generalTopicId;
    await openTopic(alice.page, channel, topicId);

    // The first POST reaches the server, but the browser never sees the answer.
    const nonces: string[] = [];
    let dropped = false;
    await alice.page.route(`**/api/topics/${topicId}/messages`, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      nonces.push((route.request().postDataJSON() as { clientNonce: string }).clientNonce);
      if (dropped) return route.continue();
      dropped = true;
      await route.fetch();
      await route.abort('connectionreset');
    });
    await say(alice.page, '只该出现一次');

    // The server stored the first attempt, so its message.created already shows the bubble (the pending row
    // with that nonce steps aside); the outbox still owes an answer and retries after the 1 s backoff.
    await expect(bubble(alice.page, '只该出现一次')).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => nonces.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    expect(new Set(nonces).size).toBe(1);
    await expect(alice.page.locator('[data-pending]', { hasText: '只该出现一次' })).toHaveCount(0);
    // Nothing is left to send: after a reload no pending row comes back.
    await alice.page.reload();
    await expect(bubble(alice.page, '只该出现一次')).toBeVisible();
    await expect(alice.page.locator('[data-pending]')).toHaveCount(0);
    expect((await messagesOf(alice.page.request, topicId)).filter(m => m.body === '只该出现一次')).toHaveLength(1);
  } finally {
    await alice.ctx.close();
  }
});
