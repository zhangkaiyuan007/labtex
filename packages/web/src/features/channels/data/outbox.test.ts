// The message outbox (ARCH §8.8, §11 WP2 acceptance): offline send → reload → back online → delivered,
// the server holding one message because every attempt carries the same clientNonce; exponential backoff;
// attachments uploaded once; refusals that will not pass wait for a manual retry; several tabs of one
// user over the one store (two Outbox instances sharing a memoryOutboxStore).

import { HttpError, type Attachment, type Message } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { qk, queryClient } from '../../../app/query.ts';
import { resetSessionForTests, useSession } from '../../../app/stores/session.ts';
import { me } from '../../../app/testing/fixtures.ts';
import type { MessagesData, OutboxFile, OutboxItem } from '../local-types.ts';
import { isPermanentFailure, Outbox, retryDelay, type OutboxLock, type OutboxTimers } from './outbox.ts';
import { memoryOutboxStore } from './outbox-store.ts';
import { sendMessage, setOutboxForTests, startOutbox, useOutboxStore } from './sending.ts';

function message(id: number, item: OutboxItem): Message {
  return {
    id, container: { kind: 'topic', topicId: item.topicId }, authorId: 1, kind: 'text', body: item.body, anchor: null, anchorState: null,
    system: null, replyToId: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null, promotedThread: null,
    createdAt: id, editedAt: null, deleted: false, clientNonce: item.nonce,
  };
}

/**
 * The server side of POST /api/topics/:id/messages as far as the outbox can tell: (author, nonce) is
 * stored once (§3.3 messages_nonce), a repeat returns the first message. `online` false = no connection;
 * `loseAnswers` > 0 = the request arrives but the answer is lost on the way back.
 */
class FakeServer {
  online = true;
  loseAnswers = 0;
  readonly byNonce = new Map<string, Message>();
  readonly requests: Array<{ nonce: string; attachmentIds: number[] }> = [];
  uploads = 0;
  #id = 0;

  readonly post = async (item: OutboxItem, attachmentIds: number[]): Promise<Message> => {
    if (!this.online) throw new HttpError('unavailable', '无法连接到服务器', { network: true });
    this.requests.push({ nonce: item.nonce, attachmentIds });
    const m = this.byNonce.get(item.nonce) ?? message(++this.#id, item);
    this.byNonce.set(item.nonce, m);
    if (this.loseAnswers > 0) {
      this.loseAnswers--;
      throw new HttpError('unavailable', '无法连接到服务器', { network: true });
    }
    return m;
  };

  readonly upload = async (f: OutboxFile): Promise<Attachment> => {
    if (!this.online) throw new HttpError('unavailable', '无法连接到服务器', { network: true });
    this.uploads++;
    return { id: 900 + this.uploads, filename: f.name, mime: f.blob.type, size: f.blob.size, width: null, height: null, url: `/a/${this.uploads}` };
  };
}

/** Timers driven by the test: run() fires whatever is due at `now`. */
class ManualTimers implements OutboxTimers {
  now = 0;
  #next = 1;
  readonly #due = new Map<number, { at: number; fn: () => void }>();
  set(fn: () => void, ms: number): unknown {
    const h = this.#next++;
    this.#due.set(h, { at: this.now + ms, fn });
    return h;
  }
  clear(h: unknown): void {
    this.#due.delete(h as number);
  }
  /** Moves time forward and fires the timers that came due. */
  advance(ms: number): void {
    this.now += ms;
    for (const [h, t] of [...this.#due]) {
      if (t.at <= this.now) {
        this.#due.delete(h);
        t.fn();
      }
    }
  }
}

/** Web Locks as the browser has them for one origin: shared by every "tab" of a test, ifAvailable only. */
function sharedLocks(): OutboxLock & { held: Set<string> } {
  const held = new Set<string>();
  const lock = async (name: string, fn: () => Promise<void>) => {
    if (held.has(name)) return false;
    held.add(name);
    try {
      await fn();
    } finally {
      held.delete(name);
    }
    return true;
  };
  return Object.assign(lock, { held });
}

function newOutbox(server: FakeServer, storage = memoryOutboxStore(), timers = new ManualTimers(), lock: OutboxLock = sharedLocks()) {
  const sent: Message[] = [];
  const outbox = new Outbox({
    storage, timers, lock, now: () => timers.now, isOnline: () => server.online,
    upload: (f, onProgress) => {
      onProgress(0.5);
      return server.upload(f);
    },
    post: (i, ids) => server.post(i, ids),
    onSent: (_i, m) => sent.push(m),
  });
  return { outbox, storage, timers, sent };
}

const item = (nonce: string, topicId = 3, files: OutboxFile[] = []) => ({ nonce, topicId, body: `hello ${nonce}`, replyToId: null, quote: null, files });

describe('Outbox', () => {
  test('offline send → reload → online: delivered once, with the same clientNonce', async () => {
    const server = new FakeServer();
    server.online = false;
    const page1 = newOutbox(server);
    await page1.outbox.enqueue(item('n-1'));
    await page1.outbox.idle();
    expect(server.byNonce.size).toBe(0);
    expect(page1.outbox.items().map(i => i.nonce)).toEqual(['n-1']);
    page1.outbox.dispose();                                    // the tab is closed / reloaded

    const page2 = newOutbox(server, page1.storage);
    await page2.outbox.load();
    await page2.outbox.idle();
    expect(page2.outbox.items().map(i => i.nonce)).toEqual(['n-1']);   // still waiting, still offline
    expect(server.requests).toEqual([]);

    server.online = true;
    page2.outbox.kick();                                       // what the 'online' event does
    await page2.outbox.idle();
    expect(server.requests.map(r => r.nonce)).toEqual(['n-1']);
    expect(server.byNonce.size).toBe(1);
    expect(page2.sent.map(m => m.clientNonce)).toEqual(['n-1']);
    expect(page2.outbox.items()).toEqual([]);
    expect(await page2.storage.all()).toEqual([]);
  });

  test('an answer lost on the way back: the retry carries the same nonce and the server keeps one message', async () => {
    const server = new FakeServer();
    server.loseAnswers = 1;
    const { outbox, timers, sent } = newOutbox(server);
    await outbox.enqueue(item('n-2'));
    await outbox.idle();
    expect(server.requests).toHaveLength(1);
    expect(outbox.items()[0]!.attempts).toBe(1);
    expect(outbox.items()[0]!.nextAt).toBe(retryDelay(1));

    timers.advance(retryDelay(1));
    await outbox.idle();
    expect(server.requests.map(r => r.nonce)).toEqual(['n-2', 'n-2']);
    expect(server.byNonce.size).toBe(1);
    expect(sent).toHaveLength(1);
    expect(outbox.items()).toEqual([]);
  });

  test('exponential backoff 1 s, 2 s, 4 s … capped at 60 s; Retry-After of a 429 wins', async () => {
    expect([1, 2, 3, 4, 7, 20].map(retryDelay)).toEqual([1000, 2000, 4000, 8000, 60_000, 60_000]);
    const server = new FakeServer();
    const { outbox, timers } = newOutbox(server);
    const busy = vi.spyOn(server, 'post').mockRejectedValueOnce(new HttpError('rate_limited', '发得太快了', { retryAfterMs: 7000 }));
    await outbox.enqueue(item('n-3'));
    await outbox.idle();
    expect(outbox.items()[0]!.nextAt).toBe(7000);
    timers.advance(6999);
    await outbox.idle();
    expect(busy).toHaveBeenCalledTimes(1);
    timers.advance(1);
    await outbox.idle();
    expect(busy).toHaveBeenCalledTimes(2);
    expect(outbox.items()).toEqual([]);
  });

  test('attachments are uploaded once and their ids reused by every retry', async () => {
    const server = new FakeServer();
    server.loseAnswers = 1;
    const { outbox, timers } = newOutbox(server);
    const files: OutboxFile[] = [{ key: 'a', name: 'shot.webp', blob: new Blob(['x'], { type: 'image/webp' }), attachmentId: null }];
    await outbox.enqueue(item('n-4', 3, files));
    await outbox.idle();
    expect(server.uploads).toBe(1);
    expect(outbox.items()[0]!.files[0]!.attachmentId).toBe(901);
    timers.advance(retryDelay(1));
    await outbox.idle();
    expect(server.uploads).toBe(1);
    expect(server.requests.map(r => r.attachmentIds)).toEqual([[901], [901]]);
  });

  test('upload progress: 0 as soon as an upload starts, then over the uploads still to go, gone once sent', async () => {
    const timers = new ManualTimers();
    const seen: Array<number | null> = [];
    const releases: Array<() => void> = [];
    let report: (f: number) => void = () => {};
    let n = 0;
    const outbox = new Outbox({
      storage: memoryOutboxStore(), timers, now: () => timers.now, isOnline: () => true,
      upload: (f, onProgress) => {
        report = onProgress;
        return new Promise<Attachment>(resolve => releases.push(() => resolve({
          id: 700 + ++n, filename: f.name, mime: f.blob.type, size: 1, width: null, height: null, url: '/a',
        })));
      },
      post: async (i, ids) => ({ ...message(1, i), attachments: ids.map(id => ({ id, filename: 'x', mime: 'image/webp', size: 1, width: null, height: null, url: '/a' })) }),
    });
    outbox.subscribe(() => seen.push(outbox.progress('n-p')));
    const blob = new Blob(['x'], { type: 'image/webp' });
    await outbox.enqueue(item('n-p', 3, [
      { key: 'a', name: 'a.webp', blob, attachmentId: null },
      { key: 'b', name: 'b.webp', blob, attachmentId: null },
    ]));
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    expect(outbox.progress('n-p')).toBe(0);              // nothing reported yet: the bar is already there
    report(0.5);
    expect(outbox.progress('n-p')).toBe(0.25);           // half of the first of two files
    releases[0]!();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(outbox.progress('n-p')).toBe(0);              // a fraction of what is left to upload: only the second file
    releases[1]!();
    await outbox.idle();
    expect(outbox.items()).toEqual([]);
    expect(outbox.progress('n-p')).toBeNull();
    expect(seen).toContain(0);
  });

  test('a refusal that will not pass waits for 重试; removal drops it', async () => {
    const server = new FakeServer();
    const { outbox, timers } = newOutbox(server);
    vi.spyOn(server, 'post').mockRejectedValueOnce(new HttpError('conflict', '这个话题已关闭'));
    await outbox.enqueue(item('n-5'));
    await outbox.idle();
    expect(outbox.items()[0]!.failed).toBe('这个话题已关闭');
    timers.advance(120_000);
    await outbox.idle();
    expect(server.requests).toHaveLength(0);
    outbox.retry('n-5');
    await outbox.idle();
    expect(server.requests.map(r => r.nonce)).toEqual(['n-5']);

    vi.spyOn(server, 'post').mockRejectedValueOnce(new HttpError('forbidden', '你没有权限'));
    await outbox.enqueue(item('n-6'));
    await outbox.idle();
    outbox.discard('n-6');
    await outbox.idle();
    expect(outbox.items()).toEqual([]);
  });

  test('a topic\'s messages keep their order: a later one waits behind an earlier one backing off', async () => {
    const server = new FakeServer();
    const { outbox, timers } = newOutbox(server);
    vi.spyOn(server, 'post').mockRejectedValueOnce(new HttpError('internal', 'boom'));
    await outbox.enqueue(item('first', 3));
    await outbox.enqueue(item('second', 3));
    await outbox.enqueue(item('elsewhere', 4));
    await outbox.idle();
    expect(server.requests.map(r => r.nonce)).toEqual(['elsewhere']);
    timers.advance(retryDelay(1));
    await outbox.idle();
    expect(server.requests.map(r => r.nonce)).toEqual(['elsewhere', 'first', 'second']);
  });

  test('a later message waiting behind one that backs off does not spin the timer', async () => {
    const server = new FakeServer();
    const timers = new ManualTimers();
    const set = vi.spyOn(timers, 'set');
    const { outbox } = newOutbox(server, memoryOutboxStore(), timers);
    vi.spyOn(server, 'post').mockRejectedValueOnce(new HttpError('internal', 'boom'));
    await outbox.enqueue(item('first', 3));
    await outbox.enqueue(item('second', 3));
    await outbox.idle();
    // The timer is armed for when "first" may go again, not at once for "second" (which waits behind it).
    expect(set.mock.calls.at(-1)![1]).toBe(retryDelay(1));
  });

  test('which failures are final', () => {
    expect(isPermanentFailure(new HttpError('forbidden', 'x'))).toBe(true);
    expect(isPermanentFailure(new HttpError('rate_limited', 'x'))).toBe(false);
    expect(isPermanentFailure(new HttpError('unavailable', 'x'))).toBe(false);
    expect(isPermanentFailure(new Error('x'))).toBe(false);
  });
});

describe('sendMessage', () => {
  beforeEach(() => {
    resetSessionForTests();
    queryClient.clear();
  });

  afterEach(() => {
    setOutboxForTests(null);
    vi.unstubAllGlobals();
  });

  test('queues with a fresh nonce, posts it, and puts the stored message into the cached timeline', async () => {
    const storage = memoryOutboxStore();
    setOutboxForTests({ storage: () => storage });
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { body: string; clientNonce: string };
      bodies.push({ url, body });
      const m: Message = {
        id: 77, container: { kind: 'topic', topicId: 3 }, authorId: 1, kind: 'text', body: body.body, anchor: null, anchorState: null,
        system: null, replyToId: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null, promotedThread: null,
        createdAt: 1, editedAt: null, deleted: false, clientNonce: body.clientNonce,
      };
      return new Response(JSON.stringify({ message: m }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    queryClient.setQueryData<MessagesData>(qk.messages(3), { pages: [{ messages: [], hasMoreBefore: false, hasMoreAfter: false }], pageParams: [null] });
    useSession.setState({ me: me(1) });
    const stop = startOutbox();
    const nonce = await sendMessage({ topicId: 3, body: '你好' });
    await vi.waitFor(() => expect(useOutboxStore.getState().items).toEqual([]));
    expect(bodies).toEqual([{ url: '/api/topics/3/messages', body: { body: '你好', clientNonce: nonce } }]);
    expect(queryClient.getQueryData<MessagesData>(qk.messages(3))!.pages[0]!.messages.map(m => m.id)).toEqual([77]);
    stop();
  });

  test('the outbox follows the signed-in user and is empty when signed out', async () => {
    const stores = new Map<number, ReturnType<typeof memoryOutboxStore>>();
    setOutboxForTests({ storage: id => stores.get(id) ?? stores.set(id, memoryOutboxStore()).get(id)! });
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    useSession.setState({ me: me(1) });
    const stop = startOutbox();
    await sendMessage({ topicId: 3, body: 'mine' });
    expect(useOutboxStore.getState().items.map(i => i.body)).toEqual(['mine']);
    useSession.setState({ me: me(2, 'Bob') });
    await vi.waitFor(() => expect(useOutboxStore.getState().items).toEqual([]));
    useSession.setState({ me: null });
    await expect(sendMessage({ topicId: 3, body: 'x' })).rejects.toThrow();
    stop();
  });
});

describe('Outbox across tabs (one store, one Outbox per tab)', () => {
  test('two tabs queueing offline both keep their messages in the store, and both get delivered once', async () => {
    const server = new FakeServer();
    server.online = false;
    const store = memoryOutboxStore();
    const locks = sharedLocks();
    const a = newOutbox(server, store, new ManualTimers(), locks);
    const b = newOutbox(server, store, new ManualTimers(), locks);
    await Promise.all([a.outbox.load(), b.outbox.load()]);
    await a.outbox.enqueue(item('A1'));
    await b.outbox.enqueue(item('B1'));
    await a.outbox.enqueue(item('A2'));
    await Promise.all([a.outbox.idle(), b.outbox.idle()]);
    expect((await store.all()).map(i => i.nonce).sort()).toEqual(['A1', 'A2', 'B1']);

    // Both tabs close while offline; the next page sends everything, once.
    a.outbox.dispose();
    b.outbox.dispose();
    server.online = true;
    const next = newOutbox(server, store, new ManualTimers(), locks);
    await next.outbox.load();
    await next.outbox.idle();
    expect(server.requests.map(r => r.nonce).sort()).toEqual(['A1', 'A2', 'B1']);
    expect(server.byNonce.size).toBe(3);
    expect(await store.all()).toEqual([]);
  });

  test('a tab still open adopts what a closed tab left unsent when it next runs', async () => {
    const server = new FakeServer();
    server.online = false;
    const store = memoryOutboxStore();
    const locks = sharedLocks();
    const stays = newOutbox(server, store, new ManualTimers(), locks);
    await stays.outbox.load();
    const closes = newOutbox(server, store, new ManualTimers(), locks);
    await closes.outbox.load();
    await closes.outbox.enqueue(item('left-behind'));
    await closes.outbox.idle();
    closes.outbox.dispose();

    server.online = true;
    stays.outbox.kick();                                       // the 'online' event
    await stays.outbox.idle();
    expect(server.requests.map(r => r.nonce)).toEqual(['left-behind']);
    expect(stays.sent.map(m => m.clientNonce)).toEqual(['left-behind']);
    expect(await store.all()).toEqual([]);
  });

  test('what one tab sent or discarded is forgotten by the other, and never written back', async () => {
    const server = new FakeServer();
    server.online = false;
    const store = memoryOutboxStore();
    const locks = sharedLocks();
    const a = newOutbox(server, store, new ManualTimers(), locks);
    const b = newOutbox(server, store, new ManualTimers(), locks);
    await a.outbox.enqueue(item('x'));
    await a.outbox.enqueue(item('y', 4));
    await b.outbox.load();                                     // b adopts x and y
    await b.outbox.idle();
    expect(b.outbox.items().map(i => i.nonce)).toEqual(['x', 'y']);

    a.outbox.discard('y');
    server.online = true;
    a.outbox.kick();
    await a.outbox.idle();
    expect(server.requests.map(r => r.nonce)).toEqual(['x']);

    // b's next run finds both gone: nothing is posted again, nothing comes back into the store.
    b.outbox.kick();
    await b.outbox.idle();
    expect(b.outbox.items()).toEqual([]);
    expect(server.requests.map(r => r.nonce)).toEqual(['x']);
    expect(await store.all()).toEqual([]);
  });

  test('a backoff written by a tab that missed the other tab\'s discard does not bring the item back', async () => {
    const server = new FakeServer();
    const store = memoryOutboxStore();
    const locks = sharedLocks();
    const a = newOutbox(server, store, new ManualTimers(), locks);
    const b = newOutbox(server, store, new ManualTimers(), locks);
    await b.outbox.load();
    let fail!: (e: unknown) => void;
    vi.spyOn(server, 'post').mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    await a.outbox.enqueue(item('z'));
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'));
    // While a's request hangs, b adopts z (a holds its lock) and discards it ("删除" in the other tab).
    b.outbox.kick();
    await b.outbox.idle();
    expect(b.outbox.items().map(i => i.nonce)).toEqual(['z']);
    b.outbox.discard('z');
    await b.outbox.idle();
    fail(new HttpError('unavailable', '无法连接到服务器', { network: true }));
    await a.outbox.idle();
    expect(await store.all()).toEqual([]);
    expect(a.outbox.items()).toEqual([]);
  });

  test('two live tabs never send the same item at once: the second steps aside and drops it once it is sent', async () => {
    const server = new FakeServer();
    const store = memoryOutboxStore();
    const locks = sharedLocks();
    const timersB = new ManualTimers();
    const a = newOutbox(server, store, new ManualTimers(), locks);
    const b = newOutbox(server, store, timersB, locks);
    await b.outbox.load();
    let answer!: () => void;
    const realPost = server.post;
    const post = vi.spyOn(server, 'post').mockImplementationOnce(async (i, ids) => {
      await new Promise<void>(r => (answer = r));
      return realPost(i, ids);
    });
    const files: OutboxFile[] = [{ key: 'a', name: 'shot.webp', blob: new Blob(['x'], { type: 'image/webp' }), attachmentId: null }];
    await a.outbox.enqueue(item('w', 3, files));
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    expect(locks.held).toEqual(new Set(['lt-outbox:w']));

    b.outbox.kick();                                           // b adopts w, finds it locked
    await b.outbox.idle();
    expect(b.outbox.items().map(i => i.nonce)).toEqual(['w']);
    answer();
    await a.outbox.idle();
    timersB.advance(1000);                                     // b looks again a second later
    await b.outbox.idle();
    expect(b.outbox.items()).toEqual([]);
    expect(post).toHaveBeenCalledTimes(1);                     // a's attempt only
    expect(server.requests.map(r => r.nonce)).toEqual(['w']);
    expect(server.uploads).toBe(1);
  });

  test('a tab picks up the attachment another tab uploaded instead of uploading it again', async () => {
    const server = new FakeServer();
    const store = memoryOutboxStore();
    const locks = sharedLocks();
    const a = newOutbox(server, store, new ManualTimers(), locks);
    vi.spyOn(server, 'post').mockRejectedValueOnce(new HttpError('internal', 'boom'));
    const files: OutboxFile[] = [{ key: 'a', name: 'shot.webp', blob: new Blob(['x'], { type: 'image/webp' }), attachmentId: null }];
    await a.outbox.enqueue(item('v', 3, files));
    await a.outbox.idle();
    expect(server.uploads).toBe(1);
    a.outbox.dispose();                                        // closed while backing off

    const b = newOutbox(server, store, new ManualTimers(), locks);
    await b.outbox.load();
    await b.outbox.idle();
    expect(server.uploads).toBe(1);
    expect(server.requests.map(r => r.attachmentIds)).toEqual([[901]]);
    expect(b.sent).toHaveLength(1);
  });
});
