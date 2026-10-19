import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { qk } from '../../app/query.ts';
import { dispatchServerEvent } from '../../app/sse.ts';
import { installCommentEvents } from './events.ts';
import { message, PROJECT, thread } from './test-fixtures.ts';

let off: () => void;
beforeEach(() => {
  off = installCommentEvents();
});
afterEach(() => off());

test('thread.upsert, thread.removed and thread messages keep qk.threads current; topic messages are ignored', () => {
  const qc = new QueryClient();
  qc.setQueryData(qk.threads(PROJECT), [thread(1)]);
  const { messages: _m, ...t2 } = thread(2);
  dispatchServerEvent({ type: 'thread.upsert', thread: t2 }, qc);
  dispatchServerEvent({ type: 'message.created', message: message(200, 2), channelId: null }, qc);
  dispatchServerEvent({ type: 'message.updated', message: message(200, 2, { body: 'edited' }), channelId: null }, qc);
  dispatchServerEvent({ type: 'message.created', message: message(300, 0, { container: { kind: 'topic', topicId: 5 } }), channelId: 9 }, qc);
  let list = qc.getQueryData<ReturnType<typeof thread>[]>(qk.threads(PROJECT))!;
  expect(list.map(t => [t.id, t.messages.map(m => m.body)])).toEqual([[1, ['comment 100']], [2, ['edited']]]);

  dispatchServerEvent({ type: 'thread.removed', projectId: PROJECT, threadId: 1 }, qc);
  list = qc.getQueryData(qk.threads(PROJECT))!;
  expect(list.map(t => t.id)).toEqual([2]);
});
