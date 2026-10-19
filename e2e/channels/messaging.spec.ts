// Channel e2e (ARCH §9.6 channels/*, WP2): a message reaches the other person live, with the unread count and
// "正在输入"; `$x^2$` is typeset by KaTeX, which a page of plain messages never downloads (§8.8, §11 WP2);
// searching a Chinese substring through the trigram index and through LIKE; the "全部消息" timeline puts a
// topic segment header at every topic change.
//
// @integration: the channel pages are WP2's, but the session gate and the login state come from WP0/WP1 and the
// live parts need the real SSE stream of a running core, so these run from integration on (§11.0).

import { expect, test } from '@playwright/test';
import { T } from '../../packages/web/src/app/testids.ts';
import { bubble, makeChannel, makeTopic, messagesOf, open, openTopic, post, say, topicUrl } from './helpers.ts';

test('a message arrives live for the other person, with the unread count and "正在输入" @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  const bob = await open(browser, 'bob');
  try {
    const channel = await makeChannel(alice.page.request, { name: '实时消息', members: ['bob'] });
    const general = channel.generalTopicId;

    // Bob is on the home page: the channel's row in the left column counts what Alice writes.
    await bob.page.goto('/');
    const row = bob.page.getByTestId(T.channel(channel.id));
    await expect(row).toBeVisible();
    await expect(row).not.toHaveAttribute('aria-label', /条未读/);

    await openTopic(alice.page, channel, general);
    await say(alice.page, '周五组会改到 3 点');
    await expect(bubble(alice.page, '周五组会改到 3 点')).toBeVisible();
    await expect(row).toHaveAttribute('aria-label', /1 条未读/);

    // Bob opens the topic: the message is there and the count is gone (the read mark moves, #39).
    await row.click();
    await expect(bob.page).toHaveURL(new RegExp(`/c/${channel.id}[^/]*$`));
    await bob.page.locator('.lt-left').getByTestId(T.topic(general)).click();
    await expect(bubble(bob.page, '周五组会改到 3 点')).toBeVisible();
    await expect(bob.page.getByTestId(T.channel(channel.id))).not.toHaveAttribute('aria-label', /条未读/);

    // Alice types without sending: Bob's header subtitle says so (typing, #92), then her message arrives live.
    const input = alice.page.getByTestId(T.composer);
    await input.click();
    await input.pressSequentially('我晚点到', { delay: 30 });
    const typing = bob.page.locator('.lt-th-sub', { hasText: 'Alice 正在输入…' });
    await expect(typing).toBeVisible({ timeout: 5_000 });
    await input.press('Enter');
    await expect(bubble(bob.page, '我晚点到')).toBeVisible();
    // Nobody types any more: the indicator lapses (TYPING_TTL_MS = 5 s).
    await expect(typing).toBeHidden({ timeout: 8_000 });

    // Bob was looking at the topic, so nothing is unread for him; the server agrees.
    const onServer = await messagesOf(bob.page.request, general);
    expect(onServer.filter(m => m.body === '我晚点到')).toHaveLength(1);
  } finally {
    await alice.ctx.close();
    await bob.ctx.close();
  }
});

test('$x^2$ is typeset by KaTeX; plain messages never download it @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const channel = await makeChannel(alice.page.request, { name: '公式' });
    const katexLoads: string[] = [];
    alice.page.on('request', r => {
      if (/\/assets\/katex-[\w-]+\.(js|css)$/.test(r.url())) katexLoads.push(r.url());
    });

    await openTopic(alice.page, channel, channel.generalTopicId);
    await say(alice.page, '没有公式的一句话，价格 5 元');
    await expect(bubble(alice.page, '没有公式的一句话')).toBeVisible();
    // The '$' check runs when the bubble renders; give a lazy import every chance to show up before asserting it
    // did not (no networkidle: the event stream keeps a request open for good).
    await alice.page.waitForTimeout(1_000);
    expect(katexLoads).toEqual([]);

    await say(alice.page, '面积是 $x^2$');
    const formula = bubble(alice.page, '面积是').locator('.katex');
    await expect(formula).toBeVisible();
    await expect(formula.locator('.katex-mathml annotation')).toHaveText('x^2');
    expect(katexLoads.some(u => u.endsWith('.js'))).toBe(true);

    // A reload of a timeline with a formula in it typesets again (the source shows until KaTeX arrives).
    await alice.page.reload();
    await expect(bubble(alice.page, '面积是').locator('.katex')).toBeVisible();
  } finally {
    await alice.ctx.close();
  }
});

test('search finds a Chinese substring: three characters (trigram) and two (LIKE) @integration', async ({ browser }) => {
  const bob = await open(browser, 'bob');
  try {
    const alice = await open(browser, 'alice');
    let channel;
    try {
      channel = await makeChannel(alice.page.request, { name: '搜索', members: ['bob'] });
      await post(alice.page.request, channel.generalTopicId, '我们把编译优化放到下周再做');
      await post(alice.page.request, channel.generalTopicId, '别的事情');
    } finally {
      await alice.ctx.close();
    }

    await openTopic(bob.page, channel, channel.generalTopicId);
    await bob.page.locator('.lt-th-actions').getByRole('button', { name: '搜索' }).click();
    const box = bob.page.getByRole('textbox', { name: '搜索消息' });
    await box.fill('编译优');
    const hit = bob.page.locator('.lt-search-hit');
    await expect(hit).toHaveCount(1);
    await expect(hit.locator('mark')).toHaveText('编译优');

    await box.fill('编译');
    await expect(hit).toHaveCount(1);
    await expect(hit).toContainText('编译优化放到下周');

    // A hit opens the message: /c/…/t/…/m/<id>, the bubble highlighted.
    await hit.click();
    await expect(bob.page).toHaveURL(new RegExp(`/c/${channel.id}[^/]*/t/${channel.generalTopicId}/m/\\d+$`));
    await expect(bubble(bob.page, '编译优化放到下周')).toBeVisible();
  } finally {
    await bob.ctx.close();
  }
});

test('"全部消息" puts a segment header at every topic change @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const channel = await makeChannel(alice.page.request, { name: '全部消息' });
    const review = await makeTopic(alice.page.request, channel.id, '审稿意见回复', 'R2 的第三条要补实验吗？');
    const plan = await makeTopic(alice.page.request, channel.id, '本周分工', '张三 §3，李四 §4');
    await post(alice.page.request, review.id, '要补，我来跑');

    await alice.page.goto(topicUrl(channel, channel.generalTopicId).replace(/\/t\/\d+$/, ''));
    await expect(alice.page.getByTestId(T.topicAll)).toHaveAttribute('data-selected', '');
    const headers = alice.page.locator('.lt-topic-segment .lt-topic-segment-name');
    // Three runs of messages: 审稿意见回复, 本周分工, 审稿意见回复 again (headers follow the id order, §8.8).
    await expect(headers).toHaveText(['审稿意见回复', '本周分工', '审稿意见回复']);
    await expect(bubble(alice.page, 'R2 的第三条要补实验吗？')).toBeVisible();
    await expect(bubble(alice.page, '要补，我来跑')).toBeVisible();

    // The composer of the "全部" view asks where to send ("发到 › …").
    await expect(alice.page.locator('.lt-composer-area')).toContainText('发到');

    // A header leads into its topic.
    await alice.page.locator('.lt-topic-segment', { hasText: '本周分工' }).locator('.lt-topic-segment-title').click();
    await expect(alice.page).toHaveURL(new RegExp(`/c/${channel.id}[^/]*/t/${plan.id}$`));
  } finally {
    await alice.ctx.close();
  }
});
