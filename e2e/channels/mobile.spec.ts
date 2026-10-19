// Phones (ARCH §9.6 channels/*, DESIGN §2.10): at 390 × 844 the channel pages are one full-screen layer per level,
// each pushed in from the right — channel list → topic list → timeline — and the browser's back walks them back.
//
// @integration: needs the session gate (WP0/WP1) and a running core, so it runs from integration on (§11.0).

import { expect, test } from '@playwright/test';
import { T } from '../../packages/web/src/app/testids.ts';
import { bubble, makeChannel, makeTopic, open, PHONE, say } from './helpers.ts';

test('390×844: channel list → topics → timeline, layer by layer; back goes back @integration', async ({ browser }) => {
  const bob = await open(browser, 'bob', PHONE);
  try {
    const alice = await open(browser, 'alice');
    let channel;
    let topic;
    try {
      channel = await makeChannel(alice.page.request, { name: '手机上看', members: ['bob'] });
      topic = await makeTopic(alice.page.request, channel.id, '周会纪要', '下周一 10 点');
    } finally {
      await alice.ctx.close();
    }
    const { page } = bob;
    const shell = page.locator('.lt-mobile');

    await page.goto('/');
    await expect(shell).toHaveAttribute('data-layer', 'channels');
    await page.getByTestId(T.channel(channel.id)).click();

    await expect(shell).toHaveAttribute('data-layer', 'topics');
    await expect(page.locator('.lt-mobile-layer[data-push]')).toBeVisible();
    await expect(page.getByTestId(T.topic(topic.id))).toBeVisible();
    await page.getByTestId(T.topic(topic.id)).click();

    await expect(shell).toHaveAttribute('data-layer', 'timeline');
    await expect(bubble(page, '下周一 10 点')).toBeVisible();
    await say(page, '收到');
    await expect(bubble(page, '收到')).toBeVisible();
    // The layer fills the screen: nothing scrolls sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    await page.goBack();
    await expect(shell).toHaveAttribute('data-layer', 'topics');
    await page.goBack();
    await expect(shell).toHaveAttribute('data-layer', 'channels');

    // "全部消息" is a layer of its own as well (#all keeps the history entry).
    await page.getByTestId(T.channel(channel.id)).click();
    await page.getByTestId(T.topicAll).click();
    await expect(shell).toHaveAttribute('data-layer', 'timeline');
    await expect(page.locator('.lt-topic-segment-name', { hasText: '周会纪要' }).first()).toBeVisible();
  } finally {
    await bob.ctx.close();
  }
});
