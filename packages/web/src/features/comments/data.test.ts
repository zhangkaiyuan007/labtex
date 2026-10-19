import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { qk } from '../../app/query.ts';
import { stubJsonFetch } from '../../app/testing/fixtures.ts';
import {
  createThread, deleteThread, liveMessages, openThreadsOfFile, patchThreads, promoteThread, rememberMessage, rememberThread, resolvedThreads,
  setThreadResolved, withMessage, withoutThread, withThread,
} from './data.ts';
import { FILE, message, OTHER_FILE, PROJECT, thread } from './test-fixtures.ts';

const info = (id: number, over = {}) => {
  const { messages: _m, ...rest } = thread(id, over);
  return rest;
};

describe('list patches', () => {
  test('withThread inserts in id order; the event shape keeps the known messages', () => {
    const list = [thread(1), thread(3)];
    const added = withThread(list, thread(2));
    expect(added.map(t => t.id)).toEqual([1, 2, 3]);
    const updated = withThread(added, info(3, { resolvedAt: 5 }));
    expect(updated[2]!.resolvedAt).toBe(5);
    expect(updated[2]!.messages).toEqual(list[1]!.messages);
    expect(withoutThread(updated, 2).map(t => t.id)).toEqual([1, 3]);
  });

  test('withMessage adds or replaces a message in its thread; null when the thread is unknown', () => {
    const list = [thread(1)];
    const reply = message(150, 1, { authorId: 2 });
    const once = withMessage(list, reply)!;
    expect(once[0]!.messages.map(m => m.id)).toEqual([100, 150]);
    // The same message twice (response and SSE echo) is one message.
    const twice = withMessage(once, { ...reply, body: 'edited' })!;
    expect(twice[0]!.messages.map(m => m.body)).toEqual(['comment 100', 'edited']);
    expect(withMessage(list, message(200, 9))).toBeNull();
  });

  test('derived views: open threads of a file, resolved newest first, deleted messages hidden', () => {
    const list = [
      thread(1), thread(2, { fileId: OTHER_FILE }), thread(3, { resolvedAt: 10 }), thread(4, { resolvedAt: 30 }), thread(5, { resolvedAt: 20 }),
    ];
    expect(openThreadsOfFile(list, FILE).map(t => t.id)).toEqual([1]);
    expect(resolvedThreads(list).map(t => t.id)).toEqual([4, 5, 3]);
    const t = thread(6, { messages: [message(1, 6), message(2, 6, { deleted: true })] });
    expect(liveMessages(t).map(m => m.id)).toEqual([1]);
  });
});

describe('cache helpers', () => {
  test('patches apply to a loaded list only; an unknown thread refetches', () => {
    const qc = new QueryClient();
    rememberThread(qc, thread(1));
    expect(qc.getQueryData(qk.threads(PROJECT))).toBeUndefined();   // never loaded: nothing to patch

    qc.setQueryData(qk.threads(PROJECT), [thread(1)]);
    rememberMessage(qc, message(101, 1));
    expect(qc.getQueryData<ReturnType<typeof thread>[]>(qk.threads(PROJECT))![0]!.messages).toHaveLength(2);

    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    rememberMessage(qc, message(900, 42));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.threads(PROJECT) });

    patchThreads(qc, PROJECT, list => withoutThread(list, 1));
    expect(qc.getQueryData(qk.threads(PROJECT))).toEqual([]);
  });
});

describe('requests', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('create, resolve, promote and delete update the cached list from the responses', async () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.threads(PROJECT), [thread(1)]);
    const created = thread(2);
    const { calls } = stubJsonFetch({
      [`POST /api/projects/${PROJECT}/threads`]: { thread: created },
      'PATCH /api/threads/2': { thread: { ...created, resolvedAt: 99, resolvedBy: 1 } },
      'POST /api/threads/1/promote': { message: message(500, 1, { container: { kind: 'topic', topicId: 3 }, kind: 'quote' }) },
      'DELETE /api/threads/1': { ok: true },
    });
    await createThread(qc, PROJECT, { fileId: FILE, from: 'AA==', to: 'AA==', quotedText: 'q', lineHint: 1, body: 'b', clientNonce: 'n' });
    let list = qc.getQueryData<ReturnType<typeof thread>[]>(qk.threads(PROJECT))!;
    expect(list.map(t => t.id)).toEqual([1, 2]);

    await setThreadResolved(qc, 2, true);
    list = qc.getQueryData(qk.threads(PROJECT))!;
    expect(list[1]!.resolvedAt).toBe(99);

    await promoteThread(qc, PROJECT, 1, { note: 'look' });
    list = qc.getQueryData(qk.threads(PROJECT))!;
    expect(list[0]!.promotedMessageId).toBe(500);

    await deleteThread(qc, PROJECT, 1);
    list = qc.getQueryData(qk.threads(PROJECT))!;
    expect(list.map(t => t.id)).toEqual([2]);
    expect(calls).toEqual([`POST /api/projects/${PROJECT}/threads`, 'PATCH /api/threads/2', 'POST /api/threads/1/promote', 'DELETE /api/threads/1']);
  });

  test('a settle promise holds the cache update back (the collapse animation plays first)', async () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.threads(PROJECT), [thread(1)]);
    stubJsonFetch({ 'PATCH /api/threads/1': { thread: { ...thread(1), resolvedAt: 5 } } });
    let release!: () => void;
    const settle = new Promise<void>(r => (release = r));
    const done = setThreadResolved(qc, 1, true, settle);
    await new Promise(r => setTimeout(r, 10));
    expect(qc.getQueryData<ReturnType<typeof thread>[]>(qk.threads(PROJECT))![0]!.resolvedAt).toBeNull();
    release();
    await done;
    expect(qc.getQueryData<ReturnType<typeof thread>[]>(qk.threads(PROJECT))![0]!.resolvedAt).toBe(5);
  });
});
