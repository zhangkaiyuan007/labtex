// The outbox across tabs and versions (ARCH §8.8, §11 WP2 acceptance "断网发送 → 刷新 → 联网 → 只发一条"), on the
// real IndexedDB: every tab of a user runs its own outbox over the one database `lt:<userId>:outbox`, so two tabs
// queueing while offline must not overwrite each other's messages; and a queue the first outbox version left
// behind (one array under `items` in a `kv` store) is moved to the one-record-per-message layout and sent.
//
// @integration: needs the session gate (WP0/WP1) and a running core (§11.0).

import { expect, test, type Page } from '@playwright/test';
import { seededUsers } from '../harness/env.ts';
import { bubble, makeChannel, messagesOf, open, openTopic, say } from './helpers.ts';

const outboxDb = () => `lt:${seededUsers().alice.id}:outbox`;

/** The bodies of the messages stored in the outbox database (read from the page, which shares the origin). */
function storedBodies(page: Page): Promise<string[]> {
  return page.evaluate(name => new Promise<string[]>((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('items')) {
        db.close();
        resolve([]);
        return;
      }
      const all = db.transaction('items').objectStore('items').getAll();
      all.onsuccess = () => {
        db.close();
        resolve((all.result as Array<{ body: string }>).map(i => i.body).sort());
      };
      all.onerror = () => reject(all.error);
    };
    req.onerror = () => reject(req.error);
  }), outboxDb());
}

test('two tabs queueing while offline both keep their messages; each goes out once @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const channel = await makeChannel(alice.page.request, { name: '两个标签页' });
    const topicId = channel.generalTopicId;
    let reachable = false;
    await alice.ctx.route(`**/api/topics/${topicId}/messages`, route => {
      if (route.request().method() !== 'POST') return route.continue();
      return reachable ? route.continue() : route.abort('internetdisconnected');
    });
    const first = alice.page;
    const second = await alice.ctx.newPage();
    await openTopic(first, channel, topicId);
    await openTopic(second, channel, topicId);

    await alice.ctx.setOffline(true);
    const texts = ['第一个标签页写的', '第二个标签页写的', '第一个标签页又写了一条'];
    await say(first, texts[0]!);
    await say(second, texts[1]!);
    await say(first, texts[2]!);
    // All three are in the database, whichever tab wrote last.
    await expect.poll(() => storedBodies(second)).toEqual([...texts].sort());

    // Both tabs close while offline; the next page, once online, sends all three.
    await first.close();
    await second.close();
    await alice.ctx.setOffline(false);
    reachable = true;
    const page = await alice.ctx.newPage();
    await openTopic(page, channel, topicId);
    for (const text of texts) await expect(bubble(page, text)).toBeVisible({ timeout: 20_000 });
    const onServer = await messagesOf(page.request, topicId);
    for (const text of texts) expect(onServer.filter(m => m.body === text)).toHaveLength(1);
    await expect.poll(() => storedBodies(page)).toEqual([]);
  } finally {
    await alice.ctx.close();
  }
});

test('a queue left by the first outbox version is moved over and delivered once @integration', async ({ browser }) => {
  const alice = await open(browser, 'alice');
  try {
    const channel = await makeChannel(alice.page.request, { name: '旧发件箱' });
    const topicId = channel.generalTopicId;
    const text = '旧版本发件箱里的一条';
    const nonce = crypto.randomUUID();
    // Before any page script: the version-1 database as the old outbox wrote it (app/kv.ts layout). Later
    // documents find version 2 and the open fails harmlessly.
    await alice.ctx.addInitScript(({ name, item }) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('kv').put([item], 'items');
      };
      req.onsuccess = () => req.result.close();
      req.onerror = () => {};
    }, {
      name: outboxDb(),
      item: {
        nonce, topicId, body: text, replyToId: null, quote: null, files: [], createdAt: Date.now(), attempts: 1,
        nextAt: Date.now() + 3_600_000, failed: null,
      },
    });
    await openTopic(alice.page, channel, topicId);
    await expect(bubble(alice.page, text)).toBeVisible({ timeout: 20_000 });
    const onServer = (await messagesOf(alice.page.request, topicId)).filter(m => m.body === text);
    expect(onServer.map(m => m.clientNonce)).toEqual([nonce]);
    await expect.poll(() => storedBodies(alice.page)).toEqual([]);
  } finally {
    await alice.ctx.close();
  }
});
