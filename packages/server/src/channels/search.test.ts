// Search (ARCH §4.4 #46; §11 WP2 acceptance: trigram ≥ 3 characters, LIKE below, thread messages never
// match, topicId filter, snippet = escape then <mark>).

import { HttpError } from '@labtex/shared';
import type * as T from '@labtex/shared';
import type { Api } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { insertTopic } from '../testing/factories.ts';
import type { TestServer, TestUser } from '../testing/server.ts';
import { likeSnippet, snippetHtml } from './search.ts';
import { n, say, startChannelServer } from './test-helpers.ts';

let s: TestServer;
let alice: TestUser;
let bob: TestUser;
let channel: T.Channel;
let topicA: number;
let topicB: number;

beforeAll(async () => {
  ({ s } = await startChannelServer());
  alice = await s.createUser();
  bob = await s.createUser();
  channel = await s.createChannel(alice);
  s.addChannelMember(channel.id, bob);
  topicA = insertTopic(s.deps.db, channel.id, alice.id, { title: '优化' });
  topicB = insertTopic(s.deps.db, channel.id, alice.id, { title: '其他' });
  await say(alice, topicA, '我们的编译优化很好');
  await say(alice, topicB, '编译优先级要调整');
  await say(alice, topicB, '<img src=x onerror=alert(1)> 编译优');
  await say(alice, topicA, '模型 v2 很稳');
});

afterAll(async () => {
  await s.close();
});

const search = (u: TestUser, q: Api['GET /api/search']['req']) => u.api('GET /api/search', {}, q);

describe('GET /api/search', () => {
  test('Chinese substring of three characters through the trigram index (§9.5 #14)', async () => {
    const { hits } = await search(bob, { q: '编译优' });
    expect(hits.map(h => h.message.body).sort()).toEqual(['<img src=x onerror=alert(1)> 编译优', '我们的编译优化很好', '编译优先级要调整'].sort());
    const hit = hits.find(h => h.topicId === topicA)!;
    expect(hit).toMatchObject({ channelId: channel.id, topicTitle: '优化' });
    expect(hit.snippet).toBe('我们的<mark>编译优</mark>化很好');
  });

  test('two characters fall back to LIKE', async () => {
    const { hits } = await search(bob, { q: '模型' });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.snippet).toBe('<mark>模型</mark> v2 很稳');
  });

  test('snippets are escaped before the marks are inserted', async () => {
    const { hits } = await search(bob, { q: '编译优', topicId: topicB });
    const xss = hits.find(h => h.message.body.startsWith('<img'))!;
    // FTS cuts the context to 16 tokens; whatever it keeps of the tag is text, not markup.
    expect(xss.snippet).toMatch(/alert\(1\)&gt; <mark>编译优<\/mark>$/);
    expect(xss.snippet).not.toMatch(/<(?!\/?mark>)/);
    expect(hits.every(h => h.topicId === topicB)).toBe(true);
  });

  test('comment-thread messages never appear (§9.2), nor messages of unreadable channels', async () => {
    const p = await s.createProject(alice, { channelId: channel.id, files: { 'main.tex': 'x' } });
    const threadId = s.deps.db.run(
      `INSERT INTO comment_threads(project_id, file_id, anchor_from, anchor_to, quoted_text, line_hint, path_hint, created_by, created_at, last_message_at)
       VALUES (?, ?, x'01', x'02', 'x', 1, 'main.tex', ?, 1, 1)`, p.id, p.files[0]!.id, alice.id).lastInsertRowid;
    s.deps.messages.insert({ container: { kind: 'thread', threadId, projectId: p.id }, authorId: alice.id, kind: 'text', body: '批注里的独特词汇', clientNonce: n() });
    expect((await search(alice, { q: '独特词汇' })).hits).toEqual([]);

    const priv = await s.createChannel(alice, { visibility: 'private' });
    await say(alice, priv.generalTopicId, '私有频道的秘密');
    expect((await search(bob, { q: '秘密' })).hits).toEqual([]);
    expect((await search(alice, { q: '秘密' })).hits).toHaveLength(1);
    const err = await search(bob, { q: '秘密', channelId: priv.id }).catch(e => e as HttpError);
    expect((err as HttpError).code).toBe('not_found');
  });

  test('the FTS query is a phrase: FTS syntax in user input is literal', async () => {
    await say(alice, topicA, 'a "quoted" OR NOT word');
    const { hits } = await search(bob, { q: '"quoted" OR' });
    expect(hits).toHaveLength(1);
    expect((await search(bob, { q: 'NEAR(' })).hits).toEqual([]);
  });

  test('deleted messages are not found', async () => {
    const m = await say(alice, topicA, '即将删除的内容');
    await alice.api('DELETE /api/messages/:messageId', { messageId: m.id });
    expect((await search(bob, { q: '即将删除' })).hits).toEqual([]);
  });
});

describe('snippet helpers', () => {
  test('snippetHtml escapes and maps char(1)/char(2)', () => {
    expect(snippetHtml('a<b>\u0001c&d\u0002"\'')).toBe('a&lt;b&gt;<mark>c&amp;d</mark>&quot;&#39;');
  });

  test('likeSnippet marks the first case-insensitive match with context', () => {
    expect(likeSnippet('Hello World', 'wo')).toBe('Hello <mark>Wo</mark>rld');
    const long = `${'前'.repeat(40)}目标${'后'.repeat(40)}`;
    const out = likeSnippet(long, '目标');
    expect(out.startsWith('…')).toBe(true);
    expect(out.endsWith('…')).toBe(true);
    expect(out).toContain('<mark>目标</mark>');
  });
});
