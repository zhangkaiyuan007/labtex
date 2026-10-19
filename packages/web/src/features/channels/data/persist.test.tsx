// Query-cache persistence of the channels feature (ARCH §8.3, §11 WP2 acceptance): the registered keys
// are in the snapshot, a topic's messages only with their newest page; after a reload restoreQueryCache()
// says 'restored', the channel list paints before its first request answers, and the first `hello` marks
// the restored entries for refetching.

import type { Channel, Message, Topic } from '@labtex/shared';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { memoryKeyValueStore } from '../../../app/kv.ts';
import {
  createQueryClient, noteServerHello, qk, queryCacheStorageKey, resetQueryPersistenceForTests, restoreQueryCache, snapshotQueries,
  startQueryPersistence, type QueryCacheSnapshot,
} from '../../../app/query.ts';
import { resetSessionForTests, useSession } from '../../../app/stores/session.ts';
import { channel, me } from '../../../app/testing/fixtures.ts';
import type { MessagePage, MessagesData, RecentTopic } from '../local-types.ts';
import { ChannelList } from '../shell/ChannelList.tsx';
import { PERSISTED_RECENT_TOPICS, recentTopicIds, startChannelPersistence, trimTopicMessages } from './persist.ts';

function topic(id: number, over: Partial<Topic> = {}): Topic {
  return {
    id, channelId: 1, kind: 'discussion', title: `话题 ${id}`, projectId: null, pinned: false, closed: false, resolved: false,
    pinnedMessageId: null, participantCount: 1, createdBy: 1, createdAt: 1000, lastMessageAt: 1000 + id, lastMessage: null,
    messageCount: 3, unread: 0, compileStatus: null, ...over,
  };
}

function recent(id: number, lastMessageAt: number): RecentTopic {
  return { ...topic(id, { lastMessageAt }), participantIds: [1], participated: true };
}

function message(id: number, topicId: number): Message {
  return {
    id, container: { kind: 'topic', topicId }, authorId: 1, kind: 'text', body: `m${id}`, anchor: null, anchorState: null, system: null,
    replyToId: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null, promotedThread: null, createdAt: id,
    editedAt: null, deleted: false, clientNonce: null,
  };
}

function pages(topicId: number, n: number): MessagesData {
  const list: MessagePage[] = [];
  for (let p = 0; p < n; p++) {
    list.push({ messages: [message(topicId * 100 + p * 2, topicId), message(topicId * 100 + p * 2 + 1, topicId)], hasMoreBefore: p > 0, hasMoreAfter: p < n - 1 });
  }
  return { pages: list, pageParams: list.map((_, p) => (p === 0 ? null : { before: topicId * 100 + p })) };
}

const keysOf = (qc: QueryClient) => snapshotQueries(qc).queries.map(q => JSON.stringify(q.queryKey)).sort();

describe('what is persisted', () => {
  let qc: QueryClient;
  let stop: () => void;

  beforeEach(() => {
    resetQueryPersistenceForTests();
    qc = createQueryClient();
    stop = startChannelPersistence(qc);
  });

  afterEach(() => {
    stop();
    resetQueryPersistenceForTests();
  });

  test('channels, topic lists, the recent table and the 5 most recent topics\' messages; not live, not others', () => {
    qc.setQueryData<Channel[]>(qk.channels(), [channel(1, 'acl-2027')]);
    qc.setQueryData<Topic[]>(qk.topics(1), [topic(11), topic(12)]);
    // Six topics, 16 the newest … 11 the oldest: 11's messages are not kept.
    qc.setQueryData<RecentTopic[]>(qk.recentTopics(), [11, 12, 13, 14, 15, 16].map(id => recent(id, 5000 + id)));
    for (const id of [11, 12, 13, 14, 15, 16]) qc.setQueryData(qk.messages(id), pages(id, 1));
    qc.setQueryData(qk.live(), []);
    qc.setQueryData(qk.channelMembers(1), []);

    expect(recentTopicIds(qc)).toEqual([16, 15, 14, 13, 12]);
    expect(PERSISTED_RECENT_TOPICS).toBe(5);
    expect(keysOf(qc)).toEqual([
      '["channels"]', '["messages",12]', '["messages",13]', '["messages",14]', '["messages",15]', '["messages",16]',
      '["recentTopics"]', '["topics",1]',
    ]);
  });

  test('the set follows the recent table as it changes', () => {
    qc.setQueryData<RecentTopic[]>(qk.recentTopics(), [1, 2, 3, 4, 5].map(id => recent(id, 100 + id)));
    for (const id of [1, 2, 3, 4, 5, 6]) qc.setQueryData(qk.messages(id), pages(id, 1));
    expect(keysOf(qc)).not.toContain('["messages",6]');
    // Topic 6 becomes the most recent; topic 1 drops out.
    qc.setQueryData<RecentTopic[]>(qk.recentTopics(), [1, 2, 3, 4, 5, 6].map(id => recent(id, 100 + id)));
    expect(keysOf(qc)).toContain('["messages",6]');
    expect(keysOf(qc)).not.toContain('["messages",1]');
  });

  test('leaving a topic keeps only its newest page (and drops its jump windows)', () => {
    qc.setQueryData<RecentTopic[]>(qk.recentTopics(), [recent(7, 100)]);
    qc.setQueryData(qk.messages(7), pages(7, 3));
    qc.setQueryData([...qk.messages(7), 'around', 700], pages(7, 1));
    trimTopicMessages(qc, 7);
    const snap = snapshotQueries(qc).queries.find(q => JSON.stringify(q.queryKey) === '["messages",7]')!;
    const data = snap.state.data as MessagesData;
    expect(data.pages).toHaveLength(1);
    expect(data.pages[0]!.messages.map(m => m.id)).toEqual([704, 705]);
    expect(data.pages[0]!.hasMoreBefore).toBe(true);
    expect(data.pageParams).toEqual([null]);
    expect(qc.getQueryData([...qk.messages(7), 'around', 700])).toBeUndefined();
  });
});

describe('after a reload', () => {
  beforeEach(() => {
    resetQueryPersistenceForTests();
    resetSessionForTests();
    useSession.setState({ status: 'authenticated', me: me(1) });
  });

  afterEach(() => {
    resetQueryPersistenceForTests();
    vi.unstubAllGlobals();
  });

  test('restored, painted before the first answer, refetched after hello', async () => {
    const storage = memoryKeyValueStore();

    // The previous page: data, persisted through WP0's writer.
    const before = createQueryClient();
    const stopRegistry = startChannelPersistence(before);
    const stopWriter = startQueryPersistence(before, { userId: 1, getEpoch: () => 42, storage, throttleMs: 0, window: null, document: null });
    before.setQueryData<Channel[]>(qk.channels(), [channel(1, 'acl-2027', { unread: 2 }), channel(2, 'reading-group')]);
    before.setQueryData<RecentTopic[]>(qk.recentTopics(), [recent(9, 100)]);
    before.setQueryData(qk.messages(9), pages(9, 2));
    trimTopicMessages(before, 9);
    await vi.waitFor(() => {
      const snap = storage.data.get(queryCacheStorageKey(1)) as QueryCacheSnapshot | undefined;
      expect(snap?.state.queries.map(q => q.queryKey[0]).sort()).toEqual(['channels', 'messages', 'recentTopics']);
    });
    stopWriter();
    stopRegistry();
    const snap = storage.data.get(queryCacheStorageKey(1)) as QueryCacheSnapshot;
    expect((snap.state.queries.find(q => q.queryKey[0] === 'messages')!.state.data as MessagesData).pages).toHaveLength(1);

    // The reload: a fresh registry and cache, a server that has not answered yet.
    resetQueryPersistenceForTests();
    const qc = createQueryClient();
    let requests = 0;
    vi.stubGlobal('fetch', vi.fn(() => {
      requests++;
      return new Promise<Response>(() => {});
    }));
    expect(await restoreQueryCache(qc, { userId: 1, storage })).toBe('restored');

    render(
      <QueryClientProvider client={qc}>
        <ChannelList channelId={null} mobile={false} onOpen={() => {}} />
      </QueryClientProvider>,
    );
    expect(screen.getByText('acl-2027')).toBeTruthy();
    expect(screen.getByText('reading-group')).toBeTruthy();
    expect(requests).toBeGreaterThan(0);              // the refetch is under way; the list did not wait for it

    act(() => noteServerHello(42, qc));
    expect(qc.getQueryState(qk.channels())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(qk.recentTopics())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(qk.messages(9))?.isInvalidated).toBe(true);
  });
});
