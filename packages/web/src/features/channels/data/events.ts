// Live updates of the channel data (ARCH §5.6, §8.3): SSE events patched into the query cache. Installed
// once when the feature module loads (index.ts). Keys and shapes: data/queries.ts.
//
// Unread counts are kept current locally for responsiveness (a message in a channel I belong to, not mine,
// not a system line, in a topic I am not looking at → +1). When a read mark moves (read.updated, in every
// tab of mine) the topic's new count is worked out from its cached messages where they cover everything
// after the mark, which is the usual case (reading at the bottom); only otherwise are the lists refetched,
// and then only the ones that hold that topic. Every message seen at the bottom moves the mark, so
// refetching the channel and topic lists each time cost the server N × (read + 2–3 list GETs) per message.

import type { Channel, ChannelProjectRow, Message, ProjectPresence, ServerEvent, Topic } from '@labtex/shared';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { isWatching } from '../../../app/notify.ts';
import { qk } from '../../../app/query.ts';
import { onServerEvent } from '../../../app/sse.ts';
import { useSession } from '../../../app/stores/session.ts';
import type { MessagesData, RecentTopic } from '../local-types.ts';
import { useChannelsStore } from '../store.ts';
import {
  countIncoming, patchChannel, removeChannel, removeMessage, setTopicUnread, upsertChannel, upsertMessage, upsertRecentTopic,
  upsertTopicInList,
} from './cache.ts';
import { LOCAL_KEYS } from './queries.ts';

type Ev<K extends ServerEvent['type']> = Extract<ServerEvent, { type: K }>;

const myId = () => useSession.getState().me?.id ?? null;

/** Applies `fn` to every cached query under `prefix`. */
function patchAll<T>(qc: QueryClient, prefix: QueryKey, fn: (data: T | undefined, key: QueryKey) => T | undefined): void {
  for (const [key, data] of qc.getQueriesData<T>({ queryKey: prefix })) {
    const next = fn(data, key);
    if (next !== data) qc.setQueryData(key, next);
  }
}

function topicOf(qc: QueryClient, channelId: number | null, topicId: number): Topic | null {
  if (channelId !== null) {
    const t = qc.getQueryData<Topic[]>(qk.topics(channelId))?.find(x => x.id === topicId);
    if (t) return t;
  }
  for (const [, list] of qc.getQueriesData<RecentTopic[]>({ queryKey: qk.recentTopics() })) {
    const t = list?.find(x => x.id === topicId);
    if (t) return t;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Handlers (exported for tests)
// ---------------------------------------------------------------------------------------------------

export function onMessageCreated(ev: Ev<'message.created'>, qc: QueryClient): void {
  const m = ev.message;
  if (m.container.kind !== 'topic') return;
  const topicId = m.container.topicId;
  if (m.authorId !== null) useChannelsStore.getState().clearTyping(topicId, m.authorId);   // they stopped typing: it was sent
  patchAll<MessagesData>(qc, qk.messages(topicId), d => upsertMessage(d, m));
  if (ev.channelId !== null) patchAll<MessagesData>(qc, qk.channelMessages(ev.channelId), d => upsertMessage(d, m));
  if (m.kind === 'quote' && m.anchor && !m.deleted) addQuote(qc, m);

  if (ev.channelId === null) return;
  const me = myId();
  const mine = me !== null && m.authorId === me;
  const seen = isWatching(m.container) && typeof document !== 'undefined' && document.visibilityState === 'visible';
  const counts = !mine && !seen && m.kind !== 'system';
  const topic = topicOf(qc, ev.channelId, topicId);
  qc.setQueryData<Channel[]>(qk.channels(), list => countIncoming(list, ev.channelId!, { id: topicId, title: topic?.title }, m, {
    mine, seen, mentionsMe: me !== null && m.mentions.includes(me),
  }));
  if (counts && qc.getQueryData<Channel[]>(qk.channels())?.find(c => c.id === ev.channelId)?.myRole != null) {
    qc.setQueryData<Topic[]>(qk.topics(ev.channelId), list => setTopicUnread(list, topicId, n => n + 1));
    patchAll<RecentTopic[]>(qc, qk.recentTopics(), list => setTopicUnread(list, topicId, n => n + 1));
  }
}

export function onMessageUpdated(ev: Ev<'message.updated'>, qc: QueryClient): void {
  const m = ev.message;
  // A message that moved into a comment thread leaves every topic timeline (§3.4 转为批注).
  const leftTopic = m.container.kind !== 'topic';
  for (const prefix of [['messages'], ['channelMessages']]) {
    patchAll<MessagesData>(qc, prefix, d => (leftTopic ? removeMessage(d, m.id) : upsertMessage(d, m)));
  }
  qc.setQueryData(LOCAL_KEYS.message(m.id), (old: { message: Message } | undefined) => (old ? { ...old, message: m } : old));
  if (m.kind === 'quote' && m.anchor) {
    if (leftTopic || m.deleted) removeQuote(qc, m);
    else addQuote(qc, m);
  }
}

/** Quotes of a paper (#98, the editor's margin markers): qk.quotes(projectId, fileId) and (projectId, null). */
function addQuote(qc: QueryClient, m: Message): void {
  const a = m.anchor!;
  for (const key of [qk.quotes(a.projectId, null), qk.quotes(a.projectId, a.fileId)]) {
    qc.setQueryData<Message[]>(key, list => {
      if (!list) return list;
      const i = list.findIndex(x => x.id === m.id);
      if (i < 0) return [...list, m];
      const next = list.slice();
      next[i] = m;
      return next;
    });
  }
}

function removeQuote(qc: QueryClient, m: Message): void {
  const a = m.anchor!;
  for (const key of [qk.quotes(a.projectId, null), qk.quotes(a.projectId, a.fileId)]) {
    qc.setQueryData<Message[]>(key, list => (list?.some(x => x.id === m.id) ? list.filter(x => x.id !== m.id) : list));
  }
}

export function onTopicUpsert(ev: Ev<'topic.upsert'>, qc: QueryClient): void {
  const t = ev.topic;
  patchAll<Topic[]>(qc, ['topics'], (list, key) => upsertTopicInList(list, key[1] as number, t));
  patchAll<RecentTopic[]>(qc, qk.recentTopics(), list => upsertRecentTopic(list, t));
  // A topic the recent table does not have yet (new, or newly active) appears on the next fetch.
  const recent = qc.getQueriesData<RecentTopic[]>({ queryKey: qk.recentTopics() });
  if (recent.some(([, l]) => l && !l.some(x => x.id === t.id))) void qc.invalidateQueries({ queryKey: qk.recentTopics(), refetchType: 'active' });
  // A paper topic the channel's paper list (the right column's 论文 tab) does not show yet, or under another
  // name: a new paper, a rename, a paper moved in. (Every message refreshes its topic, so compare first.)
  if (t.kind === 'paper' && t.projectId !== null) {
    const rows = qc.getQueryData<ChannelProjectRow[]>(qk.channelProjects(t.channelId));
    if (rows && !rows.some(r => r.project.id === t.projectId && r.project.name === t.title)) {
      void qc.invalidateQueries({ queryKey: qk.channelProjects(t.channelId) });
    }
  }
}

/** A paper changed (archived, renamed, moved) or went away: the channels' paper lists that may show it. */
export function onProjectChanged(projectId: number, channelId: number | null, qc: QueryClient): void {
  for (const [key, rows] of qc.getQueriesData<ChannelProjectRow[]>({ queryKey: ['channelProjects'] })) {
    if (key[1] === channelId || rows?.some(r => r.project.id === projectId)) void qc.invalidateQueries({ queryKey: key, exact: true });
  }
}

export function onChannelUpsert(ev: Ev<'channel.upsert'>, qc: QueryClient): void {
  qc.setQueryData<Channel[]>(qk.channels(), list => upsertChannel(list, ev.channel));
}

export function onChannelRemoved(ev: Ev<'channel.removed'>, qc: QueryClient): void {
  if (ev.reason === 'archived') {
    qc.setQueryData<Channel[]>(qk.channels(), list => patchChannel(list, ev.channelId, c => ({ ...c, archived: true })));
    return;
  }
  qc.setQueryData<Channel[]>(qk.channels(), list => removeChannel(list, ev.channelId));
  for (const key of [qk.topics(ev.channelId), qk.channelMessages(ev.channelId), qk.channelMembers(ev.channelId), qk.channelProjects(ev.channelId)]) {
    qc.removeQueries({ queryKey: key });
  }
}

export function onChannelMember(ev: Ev<'channel.member'>, qc: QueryClient): void {
  if (ev.userId === myId()) {
    qc.setQueryData<Channel[]>(qk.channels(), list => patchChannel(list, ev.channelId, c => ev.role === null
      ? { ...c, myRole: null, notify: null, unread: 0, mentions: 0 }
      : { ...c, myRole: ev.role, notify: c.notify ?? 'mentions' }));
    // Joining or leaving changes what I may do with the channel's papers and topics.
    void qc.invalidateQueries({ queryKey: qk.channelProjects(ev.channelId) });
    void qc.invalidateQueries({ queryKey: qk.topics(ev.channelId) });
  }
  void qc.invalidateQueries({ queryKey: qk.channelMembers(ev.channelId) });
}

let readRefresh: ReturnType<typeof setTimeout> | null = null;
/** What the next debounced refetch covers: the channel list, and the topic lists of these channels (null: all). */
let readStale: { channels: boolean; topicsOf: Set<number> | null; recent: boolean } = { channels: false, topicsOf: new Set(), recent: false };

function refetchAfterRead(qc: QueryClient, what: { channels?: boolean; topicsOf?: number | null; recent?: boolean }): void {
  if (what.channels) readStale.channels = true;
  if (what.recent) readStale.recent = true;
  if (what.topicsOf === null) readStale.topicsOf = null;
  else if (what.topicsOf !== undefined) readStale.topicsOf?.add(what.topicsOf);
  if (readRefresh !== null) return;
  readRefresh = setTimeout(() => {
    readRefresh = null;
    const { channels, topicsOf, recent } = readStale;
    readStale = { channels: false, topicsOf: new Set(), recent: false };
    if (channels) void qc.invalidateQueries({ queryKey: qk.channels() });
    if (topicsOf === null) void qc.invalidateQueries({ queryKey: ['topics'] });
    else for (const id of topicsOf) void qc.invalidateQueries({ queryKey: qk.topics(id) });
    if (recent) void qc.invalidateQueries({ queryKey: qk.recentTopics(), refetchType: 'active' });
  }, 300);
}

/**
 * The topic's unread count after `lastRead`, from its cached messages; null when they do not cover every
 * message after the mark (not cached, a window into the past, older pages not loaded).
 */
export function unreadAfter(data: MessagesData | undefined, lastRead: number, me: number | null): number | null {
  if (!data || data.pages.length === 0) return null;
  if (data.pages.at(-1)!.hasMoreAfter) return null;
  const messages = data.pages.flatMap(p => p.messages);
  const first = messages[0];
  // Everything after the mark is loaded: the whole history is, or the oldest loaded message is at or before it.
  const complete = !data.pages[0]!.hasMoreBefore || (first !== undefined && first.id <= lastRead);
  if (!complete) return null;
  return messages.filter(m => m.id > lastRead && m.kind !== 'system' && !m.deleted && (me === null || m.authorId !== me)).length;
}

/** A read mark moved (in another tab of mine, or this one): the counts follow, locally where they can. */
export function onReadUpdated(ev: Ev<'read.updated'>, qc: QueryClient): void {
  const { topicId, lastReadMessageId } = ev;
  const channelId = topicOf(qc, null, topicId)?.channelId
    ?? qc.getQueriesData<Topic[]>({ queryKey: ['topics'] }).flatMap(([, l]) => l ?? []).find(t => t.id === topicId)?.channelId
    ?? null;
  const unread = unreadAfter(qc.getQueryData<MessagesData>(qk.messages(topicId)), lastReadMessageId, myId());
  if (unread === null || channelId === null) {
    // Not computable here: the server's counts, for the lists that hold this topic.
    refetchAfterRead(qc, { channels: true, topicsOf: channelId, recent: true });
    return;
  }
  let had = 0;
  const topics = qc.getQueryData<Topic[]>(qk.topics(channelId));
  const row = topics?.find(t => t.id === topicId);
  if (row) had = row.unread;
  qc.setQueryData<Topic[]>(qk.topics(channelId), list => setTopicUnread(list, topicId, () => unread));
  for (const [key, list] of qc.getQueriesData<RecentTopic[]>({ queryKey: qk.recentTopics() })) {
    const r = list?.find(t => t.id === topicId);
    if (r && !row) had = Math.max(had, r.unread);
    const next = setTopicUnread(list, topicId, () => unread);
    if (next !== list) qc.setQueryData(key, next);
  }
  const delta = unread - had;
  if (delta === 0) return;
  let mentionsStale = false;
  qc.setQueryData<Channel[]>(qk.channels(), list => patchChannel(list, channelId, c => {
    const total = Math.max(0, c.unread + delta);
    // Mentions are counted per channel: they are known to be gone only when nothing is unread any more.
    if (delta < 0 && c.mentions > 0 && total > 0) mentionsStale = true;
    return {
      ...c,
      unread: total,
      mentions: total === 0 ? 0 : c.mentions,
      recentTopics: c.recentTopics.map(t => (t.id === topicId ? { ...t, unread } : t)),
    };
  }));
  if (mentionsStale) refetchAfterRead(qc, { channels: true });
}

export function onPresenceProject(ev: Ev<'presence.project'>, qc: QueryClient): void {
  const { type: _type, ...p } = ev;
  qc.setQueryData<ProjectPresence[]>(qk.live(), list => {
    if (!list) return list;
    const rest = list.filter(x => x.projectId !== p.projectId);
    return p.userCount > 0 ? [...rest, p] : rest;
  });
}

export function onCompileBuild(ev: Ev<'compile.build'>, qc: QueryClient): void {
  qc.setQueryData(qk.compile(ev.projectId), (d: { build: unknown } | undefined) => (d ? { ...d, build: ev.build } : d));
  if (ev.build.stage !== 'full') return;
  const status: Topic['compileStatus'] = ev.build.outcome === 'ok' ? 'ok' : ev.build.outcome === 'errors' ? 'errors'
    : ev.build.outcome === 'cancelled' ? null : 'failed';
  if (status === null) return;
  const patch = <T extends Topic>(list: T[] | undefined) => {
    if (!list?.some(t => t.projectId === ev.projectId && t.compileStatus !== status)) return list;
    return list.map(t => (t.projectId === ev.projectId ? { ...t, compileStatus: status } : t));
  };
  patchAll<Topic[]>(qc, ['topics'], patch);
  patchAll<RecentTopic[]>(qc, qk.recentTopics(), patch);
}

let installed: (() => void) | null = null;

/** Registers the handlers once; returns the uninstaller (tests). */
export function installChannelEvents(): () => void {
  if (installed) return installed;
  const offs = [
    onServerEvent('message.created', onMessageCreated),
    onServerEvent('message.updated', onMessageUpdated),
    onServerEvent('topic.upsert', onTopicUpsert),
    onServerEvent('channel.upsert', onChannelUpsert),
    onServerEvent('channel.removed', onChannelRemoved),
    onServerEvent('channel.member', onChannelMember),
    onServerEvent('read.updated', onReadUpdated),
    onServerEvent('typing', ev => useChannelsStore.getState().addTyping(ev.topicId, ev.userId)),
    onServerEvent('presence.project', onPresenceProject),
    onServerEvent('compile.build', onCompileBuild),
    onServerEvent('project.upsert', (ev, qc) => onProjectChanged(ev.project.id, ev.project.channelId, qc)),
    onServerEvent('project.removed', (ev, qc) => onProjectChanged(ev.projectId, null, qc)),
  ];
  installed = () => {
    for (const off of offs) off();
    installed = null;
  };
  return installed;
}
