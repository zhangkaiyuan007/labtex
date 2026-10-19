// Live updates of the channel data (ARCH §5.6, §8.3): SSE events patched into the query cache, and the
// pure patches underneath them.

import type { Channel, Message, ProjectPresence, ServerEvent, Topic } from '@labtex/shared';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { watchContainer } from '../../../app/notify.ts';
import { qk } from '../../../app/query.ts';
import { resetSessionForTests, useSession } from '../../../app/stores/session.ts';
import { channel, me } from '../../../app/testing/fixtures.ts';
import type { MessagesData, RecentTopic } from '../local-types.ts';
import { useChannelsStore } from '../store.ts';
import { countIncoming, lastOwn, sortChannels, trimToLatestPage, upsertChannel, upsertMessage, upsertTopicInList } from './cache.ts';
import {
  onChannelMember, onChannelRemoved, onCompileBuild, onMessageCreated, onMessageUpdated, onPresenceProject, onReadUpdated, onTopicUpsert,
} from './events.ts';

type Ev<K extends ServerEvent['type']> = Extract<ServerEvent, { type: K }>;

function msg(id: number, topicId: number, over: Partial<Message> = {}): Message {
  return {
    id, container: { kind: 'topic', topicId }, authorId: 2, kind: 'text', body: `m${id}`, anchor: null, anchorState: null, system: null,
    replyToId: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null, promotedThread: null, createdAt: 1000 + id,
    editedAt: null, deleted: false, clientNonce: null, ...over,
  };
}

function topic(id: number, over: Partial<Topic> = {}): Topic {
  return {
    id, channelId: 1, kind: 'discussion', title: `话题 ${id}`, projectId: null, pinned: false, closed: false, resolved: false,
    pinnedMessageId: null, participantCount: 1, createdBy: 1, createdAt: 1, lastMessageAt: 10, lastMessage: null, messageCount: 1,
    unread: 0, compileStatus: null, ...over,
  };
}

const page = (messages: Message[], more: Partial<{ before: boolean; after: boolean }> = {}): MessagesData =>
  ({ pages: [{ messages, hasMoreBefore: more.before ?? false, hasMoreAfter: more.after ?? false }], pageParams: [null] });

const ids = (d: MessagesData | undefined) => d?.pages.flatMap(p => p.messages.map(m => m.id));

describe('cache patches', () => {
  test('upsertMessage replaces in place, appends at the live end only, keeps id order', () => {
    const d = page([msg(1, 3), msg(3, 3)]);
    expect(ids(upsertMessage(d, msg(5, 3)))).toEqual([1, 3, 5]);
    expect(ids(upsertMessage(d, msg(2, 3)))).toEqual([1, 2, 3]);
    expect(upsertMessage(d, msg(3, 3, { body: 'edited' }))!.pages[0]!.messages[1]!.body).toBe('edited');
    const past = page([msg(1, 3)], { after: true });
    expect(upsertMessage(past, msg(9, 3))).toBe(past);
  });

  test('trimToLatestPage keeps the newest page, marked as having older ones', () => {
    const d: MessagesData = {
      pages: [{ messages: [msg(1, 3)], hasMoreBefore: false, hasMoreAfter: true }, { messages: [msg(2, 3)], hasMoreBefore: true, hasMoreAfter: false }],
      pageParams: [{ before: 2 }, null],
    };
    expect(trimToLatestPage(d)).toEqual({ pages: [{ messages: [msg(2, 3)], hasMoreBefore: true, hasMoreAfter: false }], pageParams: [null] });
    const one = page([msg(1, 3)]);
    expect(trimToLatestPage(one)).toBe(one);
  });

  test('upsertTopicInList keeps my unread, drops a topic that moved away, adds a new one', () => {
    const list = [topic(1, { unread: 4 })];
    expect(upsertTopicInList(list, 1, { ...topic(1, { title: 'x' }) })![0]).toMatchObject({ title: 'x', unread: 4 });
    expect(upsertTopicInList(list, 1, { ...topic(1, { channelId: 2 }) })).toEqual([]);
    expect(upsertTopicInList(list, 1, { ...topic(2) })!.map(t => t.id)).toEqual([1, 2]);
  });

  test('upsertChannel keeps the reader\'s role, notify and counts, and re-sorts by position then activity', () => {
    const list = [channel(1, 'a', { position: 0, unread: 3, mentions: 1, myRole: 'admin', notify: 'all' }), channel(2, 'b', { position: 0, lastMessageAt: 5 })];
    const { myRole: _r, notify: _n, unread: _u, mentions: _m, ...base } = channel(1, 'a2', { position: 0, lastMessageAt: 50 });
    const next = upsertChannel(list, base)!;
    expect(next.map(c => c.id)).toEqual([1, 2]);
    expect(next[0]).toMatchObject({ name: 'a2', myRole: 'admin', notify: 'all', unread: 3, mentions: 1 });
    expect(sortChannels([channel(3, 'c', { position: 1 }), channel(4, 'd', { position: 0 })]).map(c => c.id)).toEqual([4, 3]);
  });

  test('countIncoming: only members count, never my own or system lines or what is on screen', () => {
    const list = [channel(1, 'a', { myRole: 'member' }), channel(2, 'b', { myRole: null })];
    const t = { id: 5, title: '话题' };
    const counted = countIncoming(list, 1, t, msg(9, 5), { mine: false, mentionsMe: true, seen: false })!;
    expect(counted[0]).toMatchObject({ unread: 1, mentions: 1, recentTopics: [{ id: 5, title: '话题', unread: 1 }] });
    expect(countIncoming(list, 1, t, msg(9, 5), { mine: true, mentionsMe: false, seen: false })![0]!.unread).toBe(0);
    expect(countIncoming(list, 1, t, msg(9, 5, { kind: 'system', authorId: null }), { mine: false, mentionsMe: false, seen: false })![0]!.unread).toBe(0);
    expect(countIncoming(list, 1, t, msg(9, 5), { mine: false, mentionsMe: false, seen: true })![0]!.unread).toBe(0);
    expect(countIncoming(list, 2, t, msg(9, 5), { mine: false, mentionsMe: false, seen: false })![1]!.unread).toBe(0);
  });

  test('lastOwn: my newest message that is still there', () => {
    const list = [msg(1, 3, { authorId: 1 }), msg(2, 3, { authorId: 1, deleted: true }), msg(3, 3, { authorId: 2 })];
    expect(lastOwn(list, 1)?.id).toBe(1);
    expect(lastOwn(list, null)).toBeNull();
  });
});

describe('SSE handlers', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient();
    resetSessionForTests();
    useSession.setState({ me: me(1) });
  });
  afterEach(() => vi.useRealTimers());

  test('message.created: into the topic timeline and the channel\'s "全部消息", counted unread', () => {
    qc.setQueryData(qk.messages(5), page([msg(1, 5)]));
    qc.setQueryData(qk.channelMessages(1), page([msg(1, 5)]));
    qc.setQueryData<Channel[]>(qk.channels(), [channel(1, 'acl', { myRole: 'member' })]);
    qc.setQueryData<Topic[]>(qk.topics(1), [topic(5)]);
    useChannelsStore.getState().addTyping(5, 2);
    onMessageCreated({ type: 'message.created', message: msg(2, 5, { mentions: [1] }), channelId: 1 }, qc);
    expect(ids(qc.getQueryData(qk.messages(5)))).toEqual([1, 2]);
    expect(ids(qc.getQueryData(qk.channelMessages(1)))).toEqual([1, 2]);
    expect(qc.getQueryData<Channel[]>(qk.channels())![0]).toMatchObject({ unread: 1, mentions: 1 });
    expect(qc.getQueryData<Topic[]>(qk.topics(1))![0]!.unread).toBe(1);
    expect(useChannelsStore.getState().typing[5]?.[2]).toBeUndefined();     // they sent it: no longer typing
  });

  test('message.created in a topic on screen (tab visible) is not counted', () => {
    qc.setQueryData<Channel[]>(qk.channels(), [channel(1, 'acl', { myRole: 'member' })]);
    const off = watchContainer({ kind: 'topic', topicId: 5 });
    onMessageCreated({ type: 'message.created', message: msg(2, 5), channelId: 1 }, qc);
    off();
    expect(qc.getQueryData<Channel[]>(qk.channels())![0]!.unread).toBe(0);
  });

  test('a quote message updates the paper\'s quote lists (editor margin); moving into a thread removes it everywhere', () => {
    const anchor = {
      projectId: 7, fileId: 70, pathHint: 'main.tex', lineHint: 3, lineEnd: 3, from: 'AQID', to: 'BAUG', quotedText: 'x', section: null, sha: null,
    };
    qc.setQueryData(qk.quotes(7, 70), []);
    qc.setQueryData(qk.quotes(7, null), []);
    qc.setQueryData(qk.messages(5), page([]));
    const q = msg(3, 5, { kind: 'quote', anchor, anchorState: 'ok' });
    onMessageCreated({ type: 'message.created', message: q, channelId: 1 }, qc);
    expect(qc.getQueryData<Message[]>(qk.quotes(7, 70))!.map(m => m.id)).toEqual([3]);
    expect(qc.getQueryData<Message[]>(qk.quotes(7, null))!.map(m => m.id)).toEqual([3]);
    onMessageUpdated({ type: 'message.updated', message: { ...q, container: { kind: 'thread', threadId: 4, projectId: 7 } }, channelId: null }, qc);
    expect(ids(qc.getQueryData(qk.messages(5)))).toEqual([]);
    expect(qc.getQueryData<Message[]>(qk.quotes(7, 70))).toEqual([]);
  });

  test('message.updated replaces the message wherever it is loaded, including lookups', () => {
    qc.setQueryData(qk.messages(5), page([msg(1, 5)]));
    qc.setQueryData(['message', 1], { message: msg(1, 5), channelId: 1, topicId: 5, threadId: null });
    onMessageUpdated({ type: 'message.updated', message: msg(1, 5, { deleted: true, body: '' }), channelId: 1 }, qc);
    expect(qc.getQueryData<MessagesData>(qk.messages(5))!.pages[0]!.messages[0]!.deleted).toBe(true);
    expect(qc.getQueryData<{ message: Message }>(['message', 1])!.message.deleted).toBe(true);
  });

  test('topic.upsert refreshes topic lists and the recent table (keeping my unread); a new topic refetches the table', () => {
    qc.setQueryData<Topic[]>(qk.topics(1), [topic(5, { unread: 2 })]);
    qc.setQueryData<RecentTopic[]>(qk.recentTopics(), [{ ...topic(5, { unread: 2 }), participantIds: [], participated: false }]);
    const { unread: _u, ...base } = topic(5, { lastMessageAt: 99, messageCount: 7 });
    onTopicUpsert({ type: 'topic.upsert', topic: base }, qc);
    expect(qc.getQueryData<Topic[]>(qk.topics(1))![0]).toMatchObject({ messageCount: 7, unread: 2 });
    expect(qc.getQueryData<RecentTopic[]>(qk.recentTopics())![0]).toMatchObject({ messageCount: 7, unread: 2 });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { unread: _v, ...fresh } = topic(6);
    onTopicUpsert({ type: 'topic.upsert', topic: fresh }, qc);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: qk.recentTopics() }));
  });

  test('channel.removed (access revoked) drops the channel and its cached data; archived only flags it', () => {
    qc.setQueryData<Channel[]>(qk.channels(), [channel(1, 'a'), channel(2, 'b')]);
    qc.setQueryData(qk.topics(1), []);
    onChannelRemoved({ type: 'channel.removed', channelId: 2, reason: 'archived' }, qc);
    expect(qc.getQueryData<Channel[]>(qk.channels())![1]!.archived).toBe(true);
    onChannelRemoved({ type: 'channel.removed', channelId: 1, reason: 'access_revoked' }, qc);
    expect(qc.getQueryData<Channel[]>(qk.channels())!.map(c => c.id)).toEqual([2]);
    expect(qc.getQueryData(qk.topics(1))).toBeUndefined();
  });

  test('channel.member about me updates my role and counts', () => {
    qc.setQueryData<Channel[]>(qk.channels(), [channel(1, 'a', { myRole: null, notify: null })]);
    onChannelMember({ type: 'channel.member', channelId: 1, userId: 1, role: 'member' }, qc);
    expect(qc.getQueryData<Channel[]>(qk.channels())![0]).toMatchObject({ myRole: 'member', notify: 'mentions' });
    onChannelMember({ type: 'channel.member', channelId: 1, userId: 1, role: null }, qc);
    expect(qc.getQueryData<Channel[]>(qk.channels())![0]).toMatchObject({ myRole: null, unread: 0 });
  });

  test('read.updated without the messages to count from refetches the lists that hold the topic, once, debounced', () => {
    vi.useFakeTimers();
    qc.setQueryData<Topic[]>(qk.topics(1), [topic(5, { unread: 2 })]);
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const ev: Ev<'read.updated'> = { type: 'read.updated', topicId: 5, lastReadMessageId: 9 };
    onReadUpdated(ev, qc);
    onReadUpdated(ev, qc);
    vi.advanceTimersByTime(300);
    expect(spy.mock.calls.map(c => (c[0] as { queryKey: unknown }).queryKey)).toEqual([qk.channels(), qk.topics(1), qk.recentTopics()]);
  });

  test('read.updated with the topic\'s messages cached: counts patched locally, no request (one message seen at the bottom)', () => {
    vi.useFakeTimers();
    qc.setQueryData<Channel[]>(qk.channels(), [channel(1, 'a', { unread: 3, mentions: 0, recentTopics: [{ id: 5, title: '话题 5', unread: 2 }] })]);
    qc.setQueryData<Topic[]>(qk.topics(1), [topic(5, { unread: 2 }), topic(6, { unread: 1 })]);
    qc.setQueryData(qk.messages(5), page([msg(7, 5), msg(8, 5), msg(9, 5, { authorId: 1 }), msg(10, 5)], { before: true }));
    const spy = vi.spyOn(qc, 'invalidateQueries');
    // Read up to 8: 10 is still unread (9 is mine).
    onReadUpdated({ type: 'read.updated', topicId: 5, lastReadMessageId: 8 }, qc);
    expect(qc.getQueryData<Topic[]>(qk.topics(1))!.map(t => t.unread)).toEqual([1, 1]);
    expect(qc.getQueryData<Channel[]>(qk.channels())![0]).toMatchObject({ unread: 2, recentTopics: [{ id: 5, unread: 1 }] });
    // Read to the end: nothing left in the topic.
    onReadUpdated({ type: 'read.updated', topicId: 5, lastReadMessageId: 10 }, qc);
    expect(qc.getQueryData<Topic[]>(qk.topics(1))![0]!.unread).toBe(0);
    expect(qc.getQueryData<Channel[]>(qk.channels())![0]!.unread).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(spy).not.toHaveBeenCalled();
    // A mark before the oldest loaded message cannot be counted here.
    onReadUpdated({ type: 'read.updated', topicId: 5, lastReadMessageId: 3 }, qc);
    vi.advanceTimersByTime(300);
    expect(spy).toHaveBeenCalled();
  });

  test('a new paper topic, or a renamed one, refreshes the channel\'s paper list; its messages do not', () => {
    qc.setQueryData(qk.channelProjects(1), [{ project: { id: 7, name: '主稿' } }]);
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const paper = { ...topic(70, { kind: 'paper', projectId: 7, title: '主稿' }) } as Ev<'topic.upsert'>['topic'];
    onTopicUpsert({ type: 'topic.upsert', topic: paper }, qc);
    expect(spy).not.toHaveBeenCalledWith({ queryKey: qk.channelProjects(1) });
    onTopicUpsert({ type: 'topic.upsert', topic: { ...paper, id: 80, projectId: 8, title: '毕业论文' } }, qc);
    expect(spy).toHaveBeenCalledWith({ queryKey: qk.channelProjects(1) });
  });

  test('presence.project keeps the live list (a paper with nobody left disappears)', () => {
    qc.setQueryData<ProjectPresence[]>(qk.live(), []);
    const p = { projectId: 7, channelId: 1, topicId: 70, projectName: '主稿', userCount: 1, users: null };
    onPresenceProject({ type: 'presence.project', ...p }, qc);
    expect(qc.getQueryData<ProjectPresence[]>(qk.live())).toEqual([p]);
    onPresenceProject({ type: 'presence.project', ...p, userCount: 0 }, qc);
    expect(qc.getQueryData<ProjectPresence[]>(qk.live())).toEqual([]);
  });

  test('compile.build: a full build sets the paper topic\'s compile status; a fast one does not', () => {
    qc.setQueryData<Topic[]>(qk.topics(1), [topic(70, { kind: 'paper', projectId: 7, compileStatus: 'ok' })]);
    const build = { stage: 'fast', outcome: 'errors' } as Ev<'compile.build'>['build'];
    onCompileBuild({ type: 'compile.build', projectId: 7, build }, qc);
    expect(qc.getQueryData<Topic[]>(qk.topics(1))![0]!.compileStatus).toBe('ok');
    onCompileBuild({ type: 'compile.build', projectId: 7, build: { ...build, stage: 'full', outcome: 'failed' } }, qc);
    expect(qc.getQueryData<Topic[]>(qk.topics(1))![0]!.compileStatus).toBe('failed');
  });
});
