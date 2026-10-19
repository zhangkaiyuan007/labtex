// Comment threads in the query cache, and the requests that change them (ARCH §4.4 #64–69, §8.3).
//
// One cache entry per paper: qk.threads(projectId) holds every thread of the project, resolved ones too
// (CommentThread[], the shape app/notify.ts reads as well). Requests patch it from their responses; SSE
// (events.ts) patches it from everyone else's changes. Patches are idempotent, so a response and the echo
// of the same change in an event can arrive in either order.

import type { AnchorInput, Channel, CommentThread, CreateThread, Message, ProjectDetail, Topic } from '@labtex/shared';
import { queryOptions, useQuery, type QueryClient } from '@tanstack/react-query';
import { api, apiWith } from '../../app/api.ts';
import { qk } from '../../app/query.ts';
import type { ThreadInfo } from './local-types.ts';

export const threadsQuery = (projectId: number) => queryOptions({
  queryKey: qk.threads(projectId),
  queryFn: async ({ signal }): Promise<CommentThread[]> =>
    (await apiWith('GET /api/projects/:projectId/threads', { projectId }, { signal }, { status: 'all' })).threads,
});

// Keys other features fill too: the same request and the same cached shape as theirs (WP2 lists topics with
// the closed ones, WP3 keeps ProjectDetail), so whichever feature fetches first serves everyone.
export const projectQuery = (projectId: number) => queryOptions({
  queryKey: qk.project(projectId),
  queryFn: async ({ signal }): Promise<ProjectDetail> => (await apiWith('GET /api/projects/:projectId', { projectId }, { signal })).project,
  staleTime: 60_000,
});

export const channelsQuery = () => queryOptions({
  queryKey: qk.channels(),
  queryFn: async ({ signal }): Promise<Channel[]> => (await apiWith('GET /api/channels', {}, { signal })).channels,
  staleTime: 60_000,
});

export const topicsQuery = (channelId: number) => queryOptions({
  queryKey: qk.topics(channelId),
  queryFn: async ({ signal }): Promise<Topic[]> =>
    (await apiWith('GET /api/channels/:channelId/topics', { channelId }, { signal }, { includeClosed: '1' })).topics,
  staleTime: 60_000,
  retry: false,
});

/** Where a message is now (#93 follows moves): this feature's own key. */
export const messageLocationQuery = (messageId: number) => queryOptions({
  queryKey: ['comments', 'messageLocation', messageId] as const,
  queryFn: async ({ signal }) => {
    const r = await apiWith('GET /api/messages/:messageId', { messageId }, { signal });
    return r.channelId !== null && r.topicId !== null ? { channelId: r.channelId, topicId: r.topicId } : null;
  },
  staleTime: Infinity,
  retry: false,
});

/** Every thread of the paper (undefined while loading). */
export function useThreads(projectId: number): CommentThread[] | undefined {
  return useQuery(threadsQuery(projectId)).data;
}

// =====================================================================================================
// Pure list patches
// =====================================================================================================

const byId = (a: { id: number }, b: { id: number }) => a.id - b.id;

/** Inserts or updates a thread; the event shape (no messages) keeps the messages already known. */
export function withThread(list: readonly CommentThread[], t: ThreadInfo | CommentThread): CommentThread[] {
  const i = list.findIndex(x => x.id === t.id);
  const messages = 'messages' in t ? t.messages : (list[i]?.messages ?? []);
  const next: CommentThread = { ...t, messages };
  if (i === -1) return [...list, next].sort(byId);
  const out = list.slice();
  out[i] = next;
  return out;
}

export function withoutThread(list: readonly CommentThread[], threadId: number): CommentThread[] {
  return list.filter(t => t.id !== threadId);
}

/**
 * Inserts or replaces a message in its thread (by id, kept in id order). Returns null when the thread is
 * not in the list (the caller refetches: the thread.upsert may still be on its way).
 */
export function withMessage(list: readonly CommentThread[], m: Message): CommentThread[] | null {
  if (m.container.kind !== 'thread') return [...list];
  const threadId = m.container.threadId;
  const i = list.findIndex(t => t.id === threadId);
  if (i === -1) return null;
  const t = list[i]!;
  const j = t.messages.findIndex(x => x.id === m.id);
  const messages = j === -1 ? [...t.messages, m].sort(byId) : t.messages.map(x => (x.id === m.id ? m : x));
  const out = list.slice();
  out[i] = { ...t, messages };
  return out;
}

// =====================================================================================================
// Cache helpers
// =====================================================================================================

/** Applies `fn` to the cached list of a paper; does nothing when the list was never loaded. */
export function patchThreads(qc: QueryClient, projectId: number, fn: (list: CommentThread[]) => CommentThread[] | null): void {
  const list = qc.getQueryData<CommentThread[]>(qk.threads(projectId));
  if (!list) return;
  const next = fn(list);
  if (next) qc.setQueryData(qk.threads(projectId), next);
  else void qc.invalidateQueries({ queryKey: qk.threads(projectId) });
}

export function rememberThread(qc: QueryClient, t: ThreadInfo | CommentThread): void {
  patchThreads(qc, t.projectId, list => withThread(list, t));
}

export function rememberMessage(qc: QueryClient, m: Message): void {
  if (m.container.kind !== 'thread') return;
  patchThreads(qc, m.container.projectId, list => withMessage(list, m));
}

// =====================================================================================================
// Requests
// =====================================================================================================

export async function createThread(qc: QueryClient, projectId: number, req: CreateThread): Promise<CommentThread> {
  const { thread } = await api('POST /api/projects/:projectId/threads', { projectId }, req);
  rememberThread(qc, thread);
  return thread;
}

export async function replyToThread(qc: QueryClient, threadId: number, body: string, clientNonce: string): Promise<{ message: Message; ignoredMentions: number[] }> {
  const res = await api('POST /api/threads/:threadId/messages', { threadId }, { body, clientNonce });
  rememberMessage(qc, res.message);
  return res;
}

/** `settle` delays the cache update (the card's collapse animation plays before it leaves the list). */
export async function setThreadResolved(qc: QueryClient, threadId: number, resolved: boolean, settle?: Promise<unknown>): Promise<CommentThread> {
  const [{ thread }] = await Promise.all([api('PATCH /api/threads/:threadId', { threadId }, { resolved }), settle]);
  rememberThread(qc, thread);
  return thread;
}

export async function reanchorThread(qc: QueryClient, threadId: number, anchor: AnchorInput): Promise<CommentThread> {
  const { thread } = await api('PATCH /api/threads/:threadId', { threadId }, { anchor });
  rememberThread(qc, thread);
  return thread;
}

export async function deleteThread(qc: QueryClient, projectId: number, threadId: number): Promise<void> {
  await api('DELETE /api/threads/:threadId', { threadId });
  patchThreads(qc, projectId, list => withoutThread(list, threadId));
}

export async function promoteThread(qc: QueryClient, projectId: number, threadId: number, req: { topicId?: number; note?: string }): Promise<Message> {
  const { message } = await api('POST /api/threads/:threadId/promote', { threadId }, req);
  patchThreads(qc, projectId, list => list.map(t => (t.id === threadId ? { ...t, promotedMessageId: message.id } : t)));
  return message;
}

/** Editing a comment is WP2's message endpoint (#40); the cache entry is ours. */
export async function editComment(qc: QueryClient, messageId: number, body: string): Promise<Message> {
  const { message } = await api('PATCH /api/messages/:messageId', { messageId }, { body });
  rememberMessage(qc, message);
  return message;
}

/** Deleting a reply is WP2's message endpoint (#41); deleting the first comment deletes the thread (#68). */
export async function deleteComment(qc: QueryClient, messageId: number): Promise<Message> {
  const { message } = await api('DELETE /api/messages/:messageId', { messageId });
  rememberMessage(qc, message);
  return message;
}

// =====================================================================================================
// Derived views
// =====================================================================================================

/** Open (unresolved) threads of one file, oldest first. */
export function openThreadsOfFile(list: readonly CommentThread[] | undefined, fileId: number): CommentThread[] {
  return (list ?? []).filter(t => t.resolvedAt === null && t.fileId === fileId);
}

/** Resolved threads of the paper, most recently resolved first (DESIGN §2.5 已解决列表). */
export function resolvedThreads(list: readonly CommentThread[] | undefined): CommentThread[] {
  return (list ?? []).filter(t => t.resolvedAt !== null).sort((a, b) => b.resolvedAt! - a.resolvedAt! || b.id - a.id);
}

/** The comments still shown in a thread (deleted replies are gone; WP2's #41 keeps placeholders). */
export function liveMessages(t: CommentThread): Message[] {
  return t.messages.filter(m => !m.deleted);
}
