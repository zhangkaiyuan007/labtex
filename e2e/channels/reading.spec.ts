// Reading a channel (final review fixes, DESIGN §1.3, §2.3, §4.6.3, §4.8.3): the "全部消息" segment header and
// the date chip stick at the top while their messages scroll under them; coming back to a timeline the reader
// had scrolled up in opens where they left it; offline, a channel that cannot load says so instead of
// spinning forever, and a message sent then shows with its clock; someone who joined after the page loaded is
// named, not "已删除的用户" / "某人", and can be @mentioned.
//
// @integration: the channel pages (WP2) behind the session gate (WP0/WP1), on a running core (§11.0).

import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Channel, InviteView } from '@labtex/shared';
import { T } from '../../packages/web/src/app/testids.ts';
import { api } from '../harness/data.ts';
import { bubble, makeChannel, makeTopic, open, openTopic, post, say, uniqueSlug } from './helpers.ts';

const channelUrl = (c: Pick<Channel, 'id' | 'slug'>) => `/c/${c.id}-${c.slug}`;

/** Lifts the per-user message rate limit while a spec seeds long topics; returns the function that restores it. */
async function withoutMessageLimit(request: APIRequestContext): Promise<() => Promise<unknown>> {
  const { settings } = await api<{ settings: { limits: { messagesPer10s: number } } }>(request, 'GET', '/api/admin/settings');
  const before = settings.limits.messagesPer10s;
  await api(request, 'PATCH', '/api/admin/settings', { limits: { messagesPer10s: 0 } });
  return () => api(request, 'PATCH', '/api/admin/settings', { limits: { messagesPer10s: before } });
}

/** Where an element is relative to the timeline's top edge (px): `selector`, or the segment header titled `header`. */
async function topOf(page: Page, target: string | { header: string }): Promise<number | null> {
  return page.evaluate(t => {
    const tl = document.querySelector('.lt-timeline');
    const el = typeof t === 'string'
      ? document.querySelector(t)
      : [...document.querySelectorAll('.lt-seg > .lt-topic-segment')].find(h => h.querySelector('.lt-topic-segment-name')?.textContent === t.header);
    if (!tl || !el) return null;
    return el.getBoundingClientRect().top - tl.getBoundingClientRect().top;
  }, target);
}

test('"全部消息": the segment header and the date chip stick while their topic scrolls under them @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  const restore = await withoutMessageLimit(alice.page.request);
  try {
    const channel = await makeChannel(alice.page.request, { name: '吸顶' });
    const a = await makeTopic(alice.page.request, channel.id, '审稿意见回复', 'A-0');
    for (let i = 1; i <= 30; i++) await post(alice.page.request, a.id, `A-${i}`);
    const b = await makeTopic(alice.page.request, channel.id, '本周分工', 'B-0');
    for (let i = 1; i <= 20; i++) await post(alice.page.request, b.id, `B-${i}`);

    await alice.page.goto(channelUrl(channel));
    await expect(bubble(alice.page, 'B-20')).toBeVisible();
    // Into the middle of 审稿意见回复's messages.
    await alice.page.evaluate(() => {
      const tl = document.querySelector<HTMLElement>('.lt-timeline')!;
      const a12 = [...document.querySelectorAll<HTMLElement>('[data-testid^="msg-"]')].find(n => /^A-12/.test(n.textContent ?? ''))!;
      tl.scrollTop += a12.getBoundingClientRect().top - tl.getBoundingClientRect().top - 100;
    });
    const header = { header: '审稿意见回复' };
    await expect.poll(() => topOf(alice.page, header)).toBeCloseTo(0, 0);
    await expect(alice.page.locator('.lt-topic-segment[data-stuck]')).toHaveText(/审稿意见回复/);
    // The date chip sticks below the header (top 40 in the "全部" view).
    await expect.poll(() => topOf(alice.page, '.lt-date-row[data-stuck]')).toBeCloseTo(40, 0);
    // …and fades out a second after scrolling stops.
    await expect(alice.page.locator('.lt-date-row[data-stuck]')).toHaveAttribute('data-faded', '', { timeout: 3000 });

    // Further down, 本周分工's header pushes the first one out and sticks in its place.
    await alice.page.evaluate(() => {
      const tl = document.querySelector<HTMLElement>('.lt-timeline')!;
      const b2 = [...document.querySelectorAll<HTMLElement>('[data-testid^="msg-"]')].find(n => /^B-2/.test(n.textContent ?? ''))!;
      tl.scrollTop += b2.getBoundingClientRect().top - tl.getBoundingClientRect().top - 60;
    });
    await expect.poll(() => topOf(alice.page, { header: '本周分工' })).toBeCloseTo(0, 0);
    expect(await topOf(alice.page, header)).toBeLessThan(-20);
    // The day is still on screen: this segment started mid-day and carries its own chip, shown while stuck.
    await expect.poll(() => topOf(alice.page, '.lt-date-row[data-stuck][data-cont]')).toBeCloseTo(40, 0);
    await expect(alice.page.locator('.lt-date-row[data-stuck][data-cont] .lt-date-chip')).toHaveCSS('opacity', '1');
  } finally {
    await restore();
    await alice.ctx.close();
  }
});

test('back in a topic scrolled up in: it opens where the reader left it, not at the bottom @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  const restore = await withoutMessageLimit(alice.page.request);
  try {
    const channel = await makeChannel(alice.page.request, { name: '回到原处' });
    // More than one page (50), so the place is on a page a plain reopen would not have.
    const a = await makeTopic(alice.page.request, channel.id, '长话题', 'A-msg-0');
    for (let i = 1; i <= 60; i++) await post(alice.page.request, a.id, `A-msg-${i}`);
    const other = await makeTopic(alice.page.request, channel.id, '另一个话题', 'B-msg-0');

    await openTopic(alice.page, channel, a.id);
    await expect(bubble(alice.page, 'A-msg-60')).toBeVisible();
    const tl = alice.page.locator('.lt-timeline');
    await tl.hover();
    for (let i = 0; i < 8; i++) await alice.page.mouse.wheel(0, -400);
    await expect(alice.page.locator('.lt-timeline-wrap')).toHaveAttribute('data-paused', 'true');
    await alice.page.waitForTimeout(300);
    const firstVisible = () => alice.page.evaluate(() => {
      const box = document.querySelector('.lt-timeline')!.getBoundingClientRect();
      for (const n of document.querySelectorAll<HTMLElement>('.lt-timeline [data-mid]')) {
        const r = n.getBoundingClientRect();
        if (r.bottom > box.top) return { id: n.dataset.mid, offset: Math.round(r.top - box.top) };
      }
      return null;
    });
    const before = await firstVisible();
    expect(before).not.toBeNull();

    // Another topic, then the browser's back button.
    await alice.page.locator('.lt-left').getByTestId(T.topic(other.id)).click();
    await expect(bubble(alice.page, 'B-msg-0')).toBeVisible();
    await alice.page.goBack();
    await expect(alice.page).toHaveURL(new RegExp(`/t/${a.id}$`));
    await expect.poll(firstVisible).toEqual(before);
    await expect(alice.page.locator('.lt-timeline-wrap')).toHaveAttribute('data-paused', 'true');

    // Left at the bottom, it opens at the bottom again.
    await alice.page.locator('.lt-to-bottom').click();
    await expect(alice.page.locator('.lt-timeline-wrap')).not.toHaveAttribute('data-paused');
    await alice.page.locator('.lt-left').getByTestId(T.topic(other.id)).click();
    await expect(bubble(alice.page, 'B-msg-0')).toBeVisible();
    await alice.page.goBack();
    await expect(bubble(alice.page, 'A-msg-60')).toBeInViewport();
  } finally {
    await restore();
    await alice.ctx.close();
  }
});

test('offline, a channel that cannot load says so; a message sent then shows with its clock and goes out once @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const first = await makeChannel(alice.page.request, { name: '离线一' });
    const second = await makeChannel(alice.page.request, { name: '离线二' });
    await openTopic(alice.page, first, first.generalTopicId);
    await alice.ctx.setOffline(true);
    // A channel this page never loaded.
    await alice.page.getByTestId(T.channel(second.id)).first().click();
    await expect(alice.page.getByText('离线 · 联网后自动加载').first()).toBeVisible({ timeout: 6000 });
    await expect(alice.page.locator('.lt-timeline-loading')).toHaveCount(0);

    await say(alice.page, '离线时发的消息');
    const pending = alice.page.locator('[data-pending]', { hasText: '离线时发的消息' });
    await expect(pending).toBeVisible();
    await expect(pending.getByLabel('发送中')).toBeVisible();

    await alice.ctx.setOffline(false);
    await expect(alice.page.locator('[data-testid^="msg-"]:not([data-pending])', { hasText: '离线时发的消息' })).toBeVisible({ timeout: 15_000 });
    const { messages } = await api<{ messages: Array<{ body: string }> }>(alice.page.request, 'GET', `/api/topics/${second.generalTopicId}/messages?limit=50`);
    expect(messages.filter(m => m.body === '离线时发的消息')).toHaveLength(1);
  } finally {
    await alice.ctx.close();
  }
});

test('someone who joins after the page loaded is named in an open tab and can be @mentioned @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  const bob = await open(browser, 'bob');
  const newcomer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const channel = await makeChannel(alice.page.request, { name: '新成员', members: ['bob'], visibility: 'public' });
    await openTopic(bob.page, channel, channel.generalTopicId);

    // A member invite, used by someone new while Bob's tab stays open.
    const { url } = await api<{ invite: InviteView; url: string }>(alice.page.request, 'POST', '/api/invites', {
      kind: 'site', role: 'member', expiresInHours: 24, maxUses: 1,
    });
    const token = new URL(url, 'http://x').pathname.split('/').pop()!;
    const username = uniqueSlug('zl').replace(/-/g, '_').slice(0, 24);
    const page = await newcomer.newPage();
    await page.goto('/login');
    await api(page.request, 'POST', '/api/auth/register', { inviteToken: token, username, displayName: '赵磊', password: 'a-long-enough-password' });
    // Into the app (the event stream announces them), then into the channel, then a first message.
    await page.goto('/');
    await expect(page.locator('.lt-left')).toBeVisible();
    await api(page.request, 'POST', `/api/channels/${channel.id}/join`, {});
    await post(page.request, channel.generalTopicId, '大家好，我是新来的赵磊');

    const msg = bubble(bob.page, '大家好，我是新来的赵磊');
    await expect(msg).toBeVisible();
    await expect(msg).toContainText('赵磊');
    await expect(msg).not.toContainText('已删除的用户');
    await expect(bob.page.locator('.lt-sys-chip', { hasText: '加入了频道' }).last()).toContainText('赵磊');
    await expect(bob.page.locator('.lt-sys-chip', { hasText: '加入了频道' }).last()).not.toContainText('某人');

    // The composer suggests the new member.
    const input = bob.page.getByTestId(T.composer);
    await input.click();
    await input.pressSequentially(`@${username}`, { delay: 10 });
    await expect(bob.page.getByRole('option', { name: new RegExp(`赵磊 @${username}`) })).toBeVisible();
    await say(bob.page, '欢迎');
  } finally {
    await newcomer.close();
    await alice.ctx.close();
    await bob.ctx.close();
  }
});
