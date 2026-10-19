// Pure patches of the channel data in the query cache (ARCH §8.3): the SSE handlers and the mutations of
// this feature apply them with qc.setQueryData. Every function returns its input unchanged when there is
// nothing to do, so TanStack does not re-render for a no-op.

import type { Channel, Message, ProjectDetail, ServerEvent, Topic } from '@labtex/shared';
import type { MessagePage, MessagesData, RecentTopic } from '../local-types.ts';

type ChannelBase = Extract<ServerEvent, { type: 'channel.upsert' }>['channel'];
type TopicBase = Extract<ServerEvent, { type: 'topic.upsert' }>['topic'];

// ---------------------------------------------------------------------------------------------------
// Messages (infinite queries: pages oldest → newest, each page's messages oldest → newest)
// ---------------------------------------------------------------------------------------------------

/** Where a message id is in the pages, or null. */
export function findMessage(data: MessagesData | undefined, id: number): { page: number; index: number } | null {
  if (!data) return null;
  for (let p = 0; p < data.pages.length; p++) {
    const index = data.pages[p]!.messages.findIndex(m => m.id === id);
    if (index >= 0) return { page: p, index };
  }
  return null;
}

/** My newest message that I may still edit (↑ in an empty composer, DESIGN §4.9), or null. */
export function lastOwn(messages: readonly Message[], me: number | null): Message | null {
  if (me === null) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.authorId === me && !m.deleted && m.kind !== 'system') return m;
  }
  return null;
}

/** Every message of the loaded pages, oldest first. */
export function flatMessages(data: MessagesData | undefined): Message[] {
  return data ? data.pages.flatMap(p => p.messages) : [];
}

function withPage(data: MessagesData, p: number, page: MessagePage): MessagesData {
  const pages = data.pages.slice();
  pages[p] = page;
  return { ...data, pages };
}

/**
 * A new or changed message. A known id is replaced in place. A new one is appended to the newest page
 * only when that page reaches the live end (hasMoreAfter = false): a timeline opened around an old
 * message does not grow a gap-crossing tail; it reaches the new message when it pages forward.
 */
export function upsertMessage(data: MessagesData | undefined, m: Message): MessagesData | undefined {
  if (!data || data.pages.length === 0) return data;
  const at = findMessage(data, m.id);
  if (at) {
    const page = data.pages[at.page]!;
    if (page.messages[at.index] === m) return data;
    const messages = page.messages.slice();
    messages[at.index] = m;
    return withPage(data, at.page, { ...page, messages });
  }
  const last = data.pages.length - 1;
  const page = data.pages[last]!;
  if (page.hasMoreAfter) return data;
  // Usually the newest; insert by id so an event that overtook an older one keeps the order.
  const messages = page.messages.slice();
  let i = messages.length;
  while (i > 0 && messages[i - 1]!.id > m.id) i--;
  messages.splice(i, 0, m);
  return withPage(data, last, { ...page, messages });
}

export function removeMessage(data: MessagesData | undefined, id: number): MessagesData | undefined {
  const at = findMessage(data, id);
  if (!data || !at) return data;
  const page = data.pages[at.page]!;
  return withPage(data, at.page, { ...page, messages: page.messages.filter(m => m.id !== id) });
}

/**
 * Keeps only the newest page (ARCH §11 WP2: a topic left behind persists one page; older pages are
 * fetched again on the next visit).
 */
export function trimToLatestPage(data: MessagesData | undefined): MessagesData | undefined {
  if (!data || data.pages.length <= 1) return data;
  const last = data.pages[data.pages.length - 1]!;
  return { pages: [{ ...last, hasMoreBefore: true }], pageParams: [null] };
}

// ---------------------------------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------------------------------

/**
 * A paper topic's row standing in for one the reader cannot list (a guest invited to the paper cannot
 * list the channel's topics): the paper's name, nothing pinned, no counts.
 */
export function standInTopic(topicId: number, project: Pick<ProjectDetail, 'id' | 'name' | 'channelId'> | undefined): Topic {
  return {
    id: topicId, channelId: project?.channelId ?? 0, kind: 'paper', title: project?.name ?? '论文', projectId: project?.id ?? null,
    pinned: false, closed: false, resolved: false, pinnedMessageId: null, participantCount: 0, createdBy: null, createdAt: 0,
    lastMessageAt: null, lastMessage: null, messageCount: 0, unread: 0, compileStatus: null,
  };
}

/** topic.upsert into one channel's list: keeps the reader's unread; a topic that moved away is dropped. */
export function upsertTopicInList(list: Topic[] | undefined, channelId: number, t: TopicBase): Topic[] | undefined {
  if (!list) return list;
  const i = list.findIndex(x => x.id === t.id);
  if (t.channelId !== channelId) return i < 0 ? list : list.filter(x => x.id !== t.id);
  if (i < 0) return [...list, { ...t, unread: 0 }];
  const next = list.slice();
  next[i] = { ...t, unread: list[i]!.unread };
  return next;
}

/** topic.upsert into a recent-topics table: only rows that are there already are refreshed. */
export function upsertRecentTopic(list: RecentTopic[] | undefined, t: TopicBase): RecentTopic[] | undefined {
  if (!list) return list;
  const i = list.findIndex(x => x.id === t.id);
  if (i < 0) return list;
  const next = list.slice();
  next[i] = { ...list[i]!, ...t, unread: list[i]!.unread };
  // Most recent activity first, as the server orders it.
  return next.sort((a, b) => (b.lastMessageAt ?? b.createdAt) - (a.lastMessageAt ?? a.createdAt) || b.id - a.id);
}

export function setTopicUnread<T extends Topic>(list: T[] | undefined, topicId: number, unread: (prev: number) => number): T[] | undefined {
  if (!list) return list;
  const i = list.findIndex(x => x.id === topicId);
  if (i < 0) return list;
  const value = Math.max(0, unread(list[i]!.unread));
  if (value === list[i]!.unread) return list;
  const next = list.slice();
  next[i] = { ...list[i]!, unread: value };
  return next;
}

// ---------------------------------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------------------------------

/** channel.upsert: the shared fields from the event, the reader's own (role, notify, counts) kept. */
export function upsertChannel(list: Channel[] | undefined, c: ChannelBase): Channel[] | undefined {
  if (!list) return list;
  const i = list.findIndex(x => x.id === c.id);
  const prev = i >= 0 ? list[i]! : null;
  const unreadOf = new Map(prev?.recentTopics.map(t => [t.id, t.unread]) ?? []);
  const merged: Channel = {
    ...c,
    myRole: prev?.myRole ?? null,
    notify: prev?.notify ?? null,
    unread: prev?.unread ?? 0,
    mentions: prev?.mentions ?? 0,
    recentTopics: c.recentTopics.map(t => ({ ...t, unread: unreadOf.get(t.id) ?? 0 })),
  };
  if (i < 0) return sortChannels([...list, merged]);
  const next = list.slice();
  next[i] = merged;
  return sortChannels(next);
}

export function patchChannel(list: Channel[] | undefined, channelId: number, patch: (c: Channel) => Channel): Channel[] | undefined {
  if (!list) return list;
  const i = list.findIndex(x => x.id === channelId);
  if (i < 0) return list;
  const next = list.slice();
  next[i] = patch(list[i]!);
  return next;
}

export function removeChannel(list: Channel[] | undefined, channelId: number): Channel[] | undefined {
  if (!list || !list.some(c => c.id === channelId)) return list;
  return list.filter(c => c.id !== channelId);
}

/** §8.8: the admins' position, then the latest activity. */
export function sortChannels(list: Channel[]): Channel[] {
  return list.slice().sort((a, b) => a.position - b.position || (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0) || a.id - b.id);
}

/**
 * A new message in a channel the reader belongs to: the channel's counts, its recent-topic line and time.
 * Own messages and system lines never count (§3.4).
 */
export function countIncoming(list: Channel[] | undefined, channelId: number, topic: { id: number; title?: string }, m: Message,
                              opts: { mine: boolean; mentionsMe: boolean; seen: boolean }): Channel[] | undefined {
  return patchChannel(list, channelId, c => {
    const counts = c.myRole !== null && !opts.mine && !opts.seen && m.kind !== 'system';
    const recent = c.recentTopics.filter(t => t.id !== topic.id);
    const prevRow = c.recentTopics.find(t => t.id === topic.id);
    const row = { id: topic.id, title: topic.title ?? prevRow?.title ?? '', unread: (prevRow?.unread ?? 0) + (counts ? 1 : 0) };
    return {
      ...c,
      lastMessageAt: Math.max(c.lastMessageAt ?? 0, m.createdAt),
      unread: c.unread + (counts ? 1 : 0),
      mentions: c.mentions + (counts && opts.mentionsMe ? 1 : 0),
      recentTopics: row.title ? [row, ...recent].slice(0, 3) : c.recentTopics,
    };
  });
}
