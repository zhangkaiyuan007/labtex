// Writes of the channels feature (ARCH §8.3 "写操作"): each calls the API, then puts the server's answer
// into the query cache right away instead of waiting for the SSE echo (which patches the same entries and
// is idempotent). Errors propagate; the callers show them (toast) where the user acted.

import { TYPING_MIN_INTERVAL_MS, type Channel, type Message, type NotifyLevel, type Topic } from '@labtex/shared';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../../app/api.ts';
import { qk, queryClient } from '../../../app/query.ts';
import type { MessagesData, RecentTopic } from '../local-types.ts';
import { patchChannel, removeMessage, setTopicUnread, sortChannels, upsertMessage, upsertTopicInList } from './cache.ts';
import { LOCAL_KEYS } from './queries.ts';

/** Puts a changed message into every cached timeline and lookup that holds it. */
export function applyMessage(m: Message, qc: QueryClient = queryClient): void {
  const leftTopic = m.container.kind !== 'topic';
  for (const prefix of [['messages'], ['channelMessages']]) {
    for (const [key, data] of qc.getQueriesData<MessagesData>({ queryKey: prefix })) {
      const next = leftTopic ? removeMessage(data, m.id) : upsertMessage(data, m);
      if (next !== data) qc.setQueryData(key, next);
    }
  }
  qc.setQueryData(LOCAL_KEYS.message(m.id), (old: { message: Message } | undefined) => (old ? { ...old, message: m } : old));
}

/** A topic the server returned: into its channel's list and the recent tables. */
export function applyTopic(t: Topic, qc: QueryClient = queryClient): void {
  for (const [key, list] of qc.getQueriesData<Topic[]>({ queryKey: ['topics'] })) {
    const next = upsertTopicInList(list, key[1] as number, t);
    if (next !== list) qc.setQueryData(key, next);
  }
  for (const [key, list] of qc.getQueriesData<RecentTopic[]>({ queryKey: qk.recentTopics() })) {
    if (!list?.some(x => x.id === t.id)) continue;
    qc.setQueryData(key, list.map(x => (x.id === t.id ? { ...x, ...t, unread: x.unread } : x)));
  }
}

// ---------------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------------

export async function toggleReaction(messageId: number, emoji: string): Promise<void> {
  applyMessage((await api('POST /api/messages/:messageId/reactions', { messageId }, { emoji })).message);
}

export async function editMessage(messageId: number, body: string): Promise<void> {
  applyMessage((await api('PATCH /api/messages/:messageId', { messageId }, { body })).message);
}

export async function deleteMessage(messageId: number): Promise<void> {
  applyMessage((await api('DELETE /api/messages/:messageId', { messageId })).message);
}

/** "转成批注" (#43): the message leaves the topic; returns the new thread for the "查看" link. */
export async function messageToComment(m: Message): Promise<{ projectId: number; threadId: number }> {
  const { thread } = await api('POST /api/messages/:messageId/to-comment', { messageId: m.id });
  applyMessage({ ...m, container: { kind: 'thread', threadId: thread.id, projectId: thread.projectId } });
  return { projectId: thread.projectId, threadId: thread.id };
}

const lastRead = new Map<number, number>();

/**
 * Moves my read mark of a topic forward (#39 is monotonic on the server too). The counts drop at once:
 * the topic's unread goes to 0, the channel loses what the topic had; read.updated corrects both later.
 */
export async function markTopicRead(topicId: number, channelId: number | null, lastMessageId: number, qc: QueryClient = queryClient): Promise<void> {
  if ((lastRead.get(topicId) ?? 0) >= lastMessageId) return;
  lastRead.set(topicId, lastMessageId);
  zeroUnread(topicId, channelId, qc);
  try {
    await api('POST /api/topics/:topicId/read', { topicId }, { lastReadMessageId: lastMessageId });
  } catch (e) {
    lastRead.delete(topicId);
    throw e;
  }
}

/**
 * "点未读数就标为已读" (DESIGN §2.2 home table): everything in the topic, without knowing its newest id —
 * the server caps the mark at the topic's newest message (#39). Not recorded in `lastRead`, so marks from
 * a timeline opened later still go out.
 */
export async function markTopicReadToEnd(topicId: number, channelId: number | null, qc: QueryClient = queryClient): Promise<void> {
  zeroUnread(topicId, channelId, qc);
  await api('POST /api/topics/:topicId/read', { topicId }, { lastReadMessageId: Number.MAX_SAFE_INTEGER });
}

/** The optimistic part of a read mark: the topic shows 0 at once, its channel loses what it had. */
function zeroUnread(topicId: number, channelId: number | null, qc: QueryClient): void {
  let had = 0;
  if (channelId !== null) {
    had = qc.getQueryData<Topic[]>(qk.topics(channelId))?.find(t => t.id === topicId)?.unread ?? 0;
    qc.setQueryData<Topic[]>(qk.topics(channelId), list => setTopicUnread(list, topicId, () => 0));
  }
  for (const [key, list] of qc.getQueriesData<RecentTopic[]>({ queryKey: qk.recentTopics() })) {
    const row = list?.find(t => t.id === topicId);
    if (row && channelId === null) had = Math.max(had, row.unread);
    const next = setTopicUnread(list, topicId, () => 0);
    if (next !== list) qc.setQueryData(key, next);
  }
  const cid = channelId ?? qc.getQueriesData<Topic[]>({ queryKey: ['topics'] })
    .flatMap(([, list]) => list ?? []).find(t => t.id === topicId)?.channelId ?? null;
  if (cid !== null) {
    qc.setQueryData<Channel[]>(qk.channels(), list => patchChannel(list, cid, c => ({
      ...c,
      unread: Math.max(0, c.unread - had),
      recentTopics: c.recentTopics.map(t => (t.id === topicId ? { ...t, unread: 0 } : t)),
    })));
  }
}

/** Test seam. */
export function resetReadMarksForTests(): void {
  lastRead.clear();
  for (const t of typing.values()) if (t.trailing !== null) clearTimeout(t.trailing);
  typing.clear();
}

// "正在输入" (#92): at most one ping per 3 s per topic, as the server allows. A throttle that only dropped the
// extra calls would hide a short burst of typing that starts within 3 s of the last ping (the first keystrokes
// after sending a message, say), so a call inside the window schedules one ping for the window's end instead;
// sending the message or emptying the box cancels it (stopTyping).

/** Past the window, so the deferred ping survives the server's own 3 s throttle despite network jitter. */
const TYPING_TRAILING_MARGIN_MS = 150;

const typing = new Map<number, { last: number; trailing: ReturnType<typeof setTimeout> | null }>();

function sendTyping(topicId: number): void {
  void api('POST /api/topics/:topicId/typing', { topicId }).catch(() => {});
}

/** Called on every edit of a non-empty composer. */
export function pingTyping(topicId: number, now = Date.now()): void {
  let t = typing.get(topicId);
  if (!t) typing.set(topicId, (t = { last: -Infinity, trailing: null }));
  const wait = t.last + TYPING_MIN_INTERVAL_MS - now;
  if (wait <= 0) {
    if (t.trailing !== null) clearTimeout(t.trailing);
    t.trailing = null;
    t.last = now;
    sendTyping(topicId);
    return;
  }
  if (t.trailing !== null) return;
  const state = t;
  state.trailing = setTimeout(() => {
    state.trailing = null;
    state.last = Date.now();
    sendTyping(topicId);
  }, wait + TYPING_TRAILING_MARGIN_MS);
}

/** The message went out or the box was emptied: no deferred ping any more. */
export function stopTyping(topicId: number): void {
  const t = typing.get(topicId);
  if (t?.trailing != null) {
    clearTimeout(t.trailing);
    t.trailing = null;
  }
}

// ---------------------------------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------------------------------

export async function patchTopic(topicId: number, patch: { title?: string; pinned?: boolean; closed?: boolean; resolved?: boolean }): Promise<Topic> {
  const { topic } = await api('PATCH /api/topics/:topicId', { topicId }, patch);
  applyTopic(topic);
  return topic;
}

export async function pinMessage(topicId: number, messageId: number | null): Promise<void> {
  applyTopic((await api('PUT /api/topics/:topicId/pin', { topicId }, { messageId })).topic);
}

export async function moveTopic(topicId: number, channelId: number): Promise<Topic> {
  const { topic } = await api('POST /api/topics/:topicId/move', { topicId }, { channelId });
  applyTopic(topic);
  return topic;
}

export async function createTopic(channelId: number, title: string): Promise<Topic> {
  const { topic } = await api('POST /api/channels/:channelId/topics', { channelId }, { title });
  applyTopic(topic);
  return topic;
}

// ---------------------------------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------------------------------

function putChannel(c: Channel, qc: QueryClient = queryClient): void {
  qc.setQueryData<Channel[]>(qk.channels(), list => {
    if (!list) return [c];
    const i = list.findIndex(x => x.id === c.id);
    if (i < 0) return sortChannels([...list, c]);
    const next = list.slice();
    next[i] = c;
    return sortChannels(next);
  });
}

export async function createChannel(input: { name: string; slug: string; description?: string; visibility: 'public' | 'private' }): Promise<Channel> {
  const { channel } = await api('POST /api/channels', {}, input);
  putChannel(channel);
  return channel;
}

export async function updateChannel(channelId: number, patch: { name?: string; description?: string; visibility?: 'public' | 'private'; archived?: boolean }): Promise<Channel> {
  const { channel } = await api('PATCH /api/channels/:channelId', { channelId }, patch);
  putChannel(channel);
  return channel;
}

export async function joinChannel(channelId: number): Promise<Channel> {
  const { channel } = await api('POST /api/channels/:channelId/join', { channelId });
  putChannel(channel);
  // Joining brings the papers' derived roles: what the reader may do there changed.
  void queryClient.invalidateQueries({ queryKey: qk.channelProjects(channelId) });
  void queryClient.invalidateQueries({ queryKey: qk.topics(channelId) });
  return channel;
}

export async function leaveChannel(channelId: number): Promise<void> {
  await api('POST /api/channels/:channelId/leave', { channelId });
  await queryClient.invalidateQueries({ queryKey: qk.channels() });
}

export async function setChannelNotify(channelId: number, notify: NotifyLevel): Promise<void> {
  await api('PATCH /api/channels/:channelId/notify', { channelId }, { notify });
  queryClient.setQueryData<Channel[]>(qk.channels(), list => patchChannel(list, channelId, c => ({ ...c, notify })));
}
