// Helpers shared by the channel specs (ARCH §9.6 channels/*, WP2): channels and topics made through the API as
// their creator would (so the channel module writes its own rows and events), browser contexts per seeded user,
// and the composer as a person uses it.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type APIRequestContext, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import type { Channel, Message, Topic } from '@labtex/shared';
import { T } from '../../packages/web/src/app/testids.ts';
import { api } from '../harness/data.ts';
import { seededUsers, storageStatePath, WEB_DIST, type SeedName } from '../harness/env.ts';

export const WIDE = { viewport: { width: 1440, height: 900 } } as const;
export const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true } as const;

let seq = 0;
/** A slug no other spec (or an earlier run on the same database) has used. */
export function uniqueSlug(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${++seq}`;
}

export async function open(browser: Browser, who: SeedName, opts: { viewport: { width: number; height: number }; hasTouch?: boolean } = WIDE):
  Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ ...opts, storageState: storageStatePath(who) });
  return { ctx, page: await ctx.newPage() };
}

/** A channel made by `owner`, with `members` added as plain members (#26, #31). */
export async function makeChannel(request: APIRequestContext, p: {
  name: string; members?: SeedName[]; visibility?: Channel['visibility'];
}): Promise<Channel> {
  const { channel } = await api<{ channel: Channel }>(request, 'POST', '/api/channels', {
    name: p.name, slug: uniqueSlug('e2e'), visibility: p.visibility ?? 'private',
  });
  const users = seededUsers();
  for (const m of p.members ?? []) {
    await api(request, 'PUT', `/api/channels/${channel.id}/members/${users[m].id}`, { role: 'member' });
  }
  return channel;
}

/** A discussion topic with its first message (#35). */
export async function makeTopic(request: APIRequestContext, channelId: number, title: string, firstMessage: string): Promise<Topic> {
  const { topic } = await api<{ topic: Topic }>(request, 'POST', `/api/channels/${channelId}/topics`, {
    title, firstMessage: { body: firstMessage, clientNonce: crypto.randomUUID() },
  });
  return topic;
}

/** A message posted through the API (#38), e.g. by the other person of a scene. */
export async function post(request: APIRequestContext, topicId: number, body: string): Promise<Message> {
  const { message } = await api<{ message: Message }>(request, 'POST', `/api/topics/${topicId}/messages`, {
    body, clientNonce: crypto.randomUUID(),
  });
  return message;
}

/** The newest page of a topic as the server has it (#37). */
export async function messagesOf(request: APIRequestContext, topicId: number): Promise<Message[]> {
  const { messages } = await api<{ messages: Message[] }>(request, 'GET', `/api/topics/${topicId}/messages?limit=100`);
  return messages;
}

export function topicUrl(channel: Pick<Channel, 'id' | 'slug'>, topicId: number): string {
  return `/c/${channel.id}-${channel.slug}/t/${topicId}`;
}

/** The message bubble showing `text` (its testid is msg-<id>, §8.10). */
export function bubble(page: Page, text: string | RegExp): Locator {
  return page.locator('[data-testid^="msg-"]', { hasText: text });
}

/** Opens a topic and waits for its composer. */
export async function openTopic(page: Page, channel: Pick<Channel, 'id' | 'slug'>, topicId: number): Promise<void> {
  await page.goto(topicUrl(channel, topicId));
  await expect(page.getByTestId(T.composer)).toBeVisible({ timeout: 15_000 });
}

/** Types into the composer and sends with Enter (DESIGN §4.9: Enter sends, Shift+Enter is a new line). */
export async function say(page: Page, text: string): Promise<void> {
  const input = page.getByTestId(T.composer);
  await input.click();
  await input.fill(text);
  await input.press('Enter');
  await expect(input).toHaveValue('');
}

/**
 * The built file of a source module, from the Vite manifest of the web build the harness serves
 * (e.g. 'src/features/pdf/index.ts' → 'assets/pdf-1a2b3c.js'), to recognise its download in the network log.
 */
export function builtFile(source: string): string {
  const manifest = JSON.parse(readFileSync(join(WEB_DIST, '.vite', 'manifest.json'), 'utf8')) as Record<string, { file: string }>;
  const entry = manifest[source];
  if (!entry) throw new Error(`${source} is not in the web build's manifest`);
  return entry.file;
}
