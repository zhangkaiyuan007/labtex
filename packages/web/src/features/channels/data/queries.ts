// Query definitions of the channels feature (ARCH §8.3). Keys come from app/query.ts `qk` (and two local
// keys for data qk has no entry for, see LOCAL_KEYS); the stored shapes are the ones qk documents, so the
// SSE handlers of every feature can patch them. Components use the hooks; prefetching (prefetch.ts) and
// tests use the option factories.

import {
  MESSAGE_PAGE_SIZE, type Channel, type ChannelMember, type Message, type ChannelProjectRow, type ProjectDetail, type ProjectPresence, type ProjectSummary, type Topic,
} from '@labtex/shared';
import { infiniteQueryOptions, queryOptions, useInfiniteQuery, useQuery, type QueryKey } from '@tanstack/react-query';
import { apiWith } from '../../../app/api.ts';
import { qk } from '../../../app/query.ts';
import type { MessageCursor, MessagePage, MessagesData, RecentTopic } from '../local-types.ts';

/** Keys this feature fills that `qk` has no factory for (listed in docs/wp/WP2.md). */
export const LOCAL_KEYS = {
  /** #96 items of one channel */
  channelAttachments: (channelId: number) => ['channelAttachments', channelId] as const,
  /** #93: one message and where it lives now (reply previews, pinned bar, /m/:id resolution) */
  message: (messageId: number) => ['message', messageId] as const,
  /** the newest 3 snapshots of a paper (#78 with limit=3), right column's paper context */
  historyRecent: (projectId: number) => ['historyRecent', projectId] as const,
} as const;

/** Messages kept in a timeline: MESSAGE_DOM_LIMIT = 400 = 8 pages of MESSAGE_PAGE_SIZE (ARCH §8.8). */
export const MAX_MESSAGE_PAGES = 8;

export const channelsQuery = () => queryOptions({
  queryKey: qk.channels(),
  queryFn: async ({ signal }): Promise<Channel[]> => (await apiWith('GET /api/channels', {}, { signal })).channels,
});

/** Closed topics included: the topic panel shows them in a collapsed group (DESIGN §2.2). */
export const topicsQuery = (channelId: number) => queryOptions({
  queryKey: qk.topics(channelId),
  queryFn: async ({ signal }): Promise<Topic[]> =>
    (await apiWith('GET /api/channels/:channelId/topics', { channelId }, { signal }, { includeClosed: '1' })).topics,
});

export interface RecentFilter { q?: string }

export const recentTopicsQuery = (filter: RecentFilter = {}) => queryOptions({
  queryKey: filter.q ? qk.recentTopics({ q: filter.q }) : qk.recentTopics(),
  queryFn: async ({ signal }): Promise<RecentTopic[]> =>
    (await apiWith('GET /api/topics/recent', {}, { signal }, filter.q ? { q: filter.q, limit: 20 } : {})).topics,
});

export const liveQuery = () => queryOptions({
  queryKey: qk.live(),
  queryFn: async ({ signal }): Promise<ProjectPresence[]> => (await apiWith('GET /api/live', {}, { signal })).projects,
});

export const membersQuery = (channelId: number) => queryOptions({
  queryKey: qk.channelMembers(channelId),
  queryFn: async ({ signal }): Promise<ChannelMember[]> =>
    (await apiWith('GET /api/channels/:channelId/members', { channelId }, { signal })).members,
});

export const channelProjectsQuery = (channelId: number) => queryOptions({
  queryKey: qk.channelProjects(channelId),
  queryFn: async ({ signal }): Promise<ChannelProjectRow[]> =>
    (await apiWith('GET /api/channels/:channelId/projects', { channelId }, { signal })).projects,
});

export const channelAttachmentsQuery = (channelId: number) => queryOptions({
  queryKey: LOCAL_KEYS.channelAttachments(channelId),
  queryFn: async ({ signal }) => (await apiWith('GET /api/channels/:channelId/attachments', { channelId }, { signal }, { limit: 50 })).items,
});

export const messageQuery = (messageId: number) => queryOptions({
  queryKey: LOCAL_KEYS.message(messageId),
  queryFn: ({ signal }) => apiWith('GET /api/messages/:messageId', { messageId }, { signal }),
  retry: false,
});

export const projectQuery = (projectId: number) => queryOptions({
  queryKey: qk.project(projectId),
  queryFn: async ({ signal }): Promise<ProjectDetail> => (await apiWith('GET /api/projects/:projectId', { projectId }, { signal })).project,
});

/** My papers (#48, no filter): roles for the LIVE rows' failure line, the ⌘K "论文" group. */
export const myProjectsQuery = () => queryOptions({
  queryKey: qk.projects(),
  queryFn: async ({ signal }): Promise<ProjectSummary[]> => (await apiWith('GET /api/projects', {}, { signal })).projects,
  staleTime: 5 * 60_000,
});

export const compileQuery = (projectId: number) => queryOptions({
  queryKey: qk.compile(projectId),
  queryFn: ({ signal }) => apiWith('GET /api/projects/:projectId/compile', { projectId }, { signal }),
});

/** Quote messages pointing into a paper (#98): one file's for the editor margin, or the whole paper's. */
export const quotesQuery = (projectId: number, fileId: number | null) => queryOptions({
  queryKey: qk.quotes(projectId, fileId),
  queryFn: async ({ signal }): Promise<Message[]> =>
    (await apiWith('GET /api/projects/:projectId/quotes', { projectId }, { signal }, fileId === null ? {} : { fileId })).messages,
});

export const historyRecentQuery = (projectId: number) => queryOptions({
  queryKey: LOCAL_KEYS.historyRecent(projectId),
  queryFn: async ({ signal }) => (await apiWith('GET /api/projects/:projectId/history', { projectId }, { signal }, { limit: 3 })).commits,
});

function cursorQuery(c: MessageCursor): { before?: number; after?: number; around?: number; limit: number } {
  return { ...(c ?? {}), limit: MESSAGE_PAGE_SIZE };
}

/** What a timeline shows: one topic (#37) or the channel's "全部消息" (#89). */
export type TimelineSource = { kind: 'topic'; topicId: number } | { kind: 'channel'; channelId: number };

/**
 * The cache key of a timeline. `around` opens it at a message (/m/:id) under its own key, so the live
 * timeline cached for the topic is not replaced by a window into the past.
 */
export function timelineKey(src: TimelineSource, around: number | null = null): QueryKey {
  const base: QueryKey = src.kind === 'topic' ? qk.messages(src.topicId) : qk.channelMessages(src.channelId);
  return around === null ? base : [...base, 'around', around];
}

function fetchPage(src: TimelineSource, cursor: MessageCursor, signal: AbortSignal): Promise<MessagePage> {
  const q = cursorQuery(cursor);
  return src.kind === 'topic'
    ? apiWith('GET /api/topics/:topicId/messages', { topicId: src.topicId }, { signal }, q)
    : apiWith('GET /api/channels/:channelId/messages', { channelId: src.channelId }, { signal }, q);
}

/** Pages oldest → newest; at most MAX_MESSAGE_PAGES are kept, the far end is dropped (ARCH §8.8). */
export const timelineQuery = (src: TimelineSource, around: number | null = null) =>
  infiniteQueryOptions<MessagePage, Error, MessagesData, QueryKey, MessageCursor>({
    queryKey: timelineKey(src, around),
    queryFn: ({ pageParam, signal }) => fetchPage(src, pageParam ?? (around === null ? null : { around }), signal),
    initialPageParam: null,
    getPreviousPageParam: first => (first.hasMoreBefore && first.messages.length > 0 ? { before: first.messages[0]!.id } : undefined),
    getNextPageParam: last => (last.hasMoreAfter && last.messages.length > 0 ? { after: last.messages.at(-1)!.id } : undefined),
    maxPages: MAX_MESSAGE_PAGES,
  });

/** A topic's live timeline (the persisted one). */
export const topicMessagesQuery = (topicId: number, around: number | null = null) => timelineQuery({ kind: 'topic', topicId }, around);

/** The channel's "全部消息" timeline (#89). */
export const channelMessagesQuery = (channelId: number, around: number | null = null) => timelineQuery({ kind: 'channel', channelId }, around);

// ---------------------------------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------------------------------

export const useChannels = () => useQuery(channelsQuery());
export const useTopics = (channelId: number | null) => useQuery({ ...topicsQuery(channelId ?? 0), enabled: channelId !== null });
export const useLive = () => useQuery(liveQuery());

/** The channel row from the list, or null while loading / when it is not readable. */
export function useChannel(channelId: number | null): Channel | null {
  const { data } = useChannels();
  return channelId === null ? null : (data?.find(c => c.id === channelId) ?? null);
}

export function useTimeline(src: TimelineSource, around: number | null) {
  return useInfiniteQuery(timelineQuery(src, around));
}
