// Notifications (ARCH §8.12, DESIGN §2.2 "通知权限提示条与通知"). The point is replacing the group chat:
// people must notice an @ even without the tab in front.
//
// - Triggers: the SSE `mention` event (topics and comment threads), and new messages in channels whose
//   notify level is 'all'.
// - Presentation: tab hidden and permission granted → a system Notification (tag msg-<id>; clicking
//   focuses the tab and opens the message). Tab visible but the user is not looking at that topic or
//   thread → an in-app Toast with a 20px avatar and [查看], 6 s. Looking at it → nothing.
//   Pages declare what they show with useWatchContainer() (WP2 timelines, WP8 open threads).
// - Permission: never asked on load. The first mention shows the prompt bar (NotifyPromptBanner, placed
//   by WP2 under the channel header and by WP3 under the workspace top bar); [开启] requests permission
//   inside the click (Firefox requires a user gesture); the choice is kept in localStorage lt.notify.prompt.
// - Title: "(N) " + page title, N = Σ mentions + Σ unread of notify='all' channels (from the qk.channels()
//   cache, kept current by WP2). Pages set their title with usePageTitle() so the prefix survives.

import {
  type Channel,
  type CommentThread,
  type MessageContainer,
  type ProjectDetail,
  type ServerEvent,
  type Topic,
} from '@labtex/shared';
import { hashKey, type QueryClient } from '@tanstack/react-query';
import { createElement, useEffect } from 'react';
import { create } from 'zustand';
import { api, apiWith } from './api.ts';
import { links, navigate } from './links.ts';
import { qk, queryClient as defaultQueryClient } from './query.ts';
import { onServerEvent } from './sse.ts';
import { useSession } from './stores/session.ts';
import { Avatar } from './ui/Avatar.tsx';
import { toast } from './ui/Toast.tsx';

// ---------------------------------------------------------------------------------------------------
// Permission prompt
// ---------------------------------------------------------------------------------------------------

export const NOTIFY_PROMPT_KEY = 'lt.notify.prompt';
type PromptChoice = 'enabled' | 'never';

interface NotifyState { promptVisible: boolean }
export const useNotifyStore = create<NotifyState>()(() => ({ promptVisible: false }));

let dismissedThisPage = false;

function notificationsSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

function readChoice(): PromptChoice | null {
  try {
    const v = localStorage.getItem(NOTIFY_PROMPT_KEY);
    return v === 'enabled' || v === 'never' ? v : null;
  } catch {
    return null;
  }
}

function writeChoice(v: PromptChoice): void {
  try {
    localStorage.setItem(NOTIFY_PROMPT_KEY, v);
  } catch {
    // private mode or blocked storage: the prompt may come back next time, nothing worse
  }
}

/** Whether the prompt bar may be offered now: permission undecided and not declined. */
export function canOfferPrompt(): boolean {
  return notificationsSupported() && Notification.permission === 'default' && readChoice() !== 'never' && !dismissedThisPage;
}

/** [开启]: must run inside the click handler. */
export async function enableNotifications(): Promise<NotificationPermission | 'unsupported'> {
  useNotifyStore.setState({ promptVisible: false });
  if (!notificationsSupported()) return 'unsupported';
  writeChoice('enabled');
  return Notification.requestPermission();
}

/** [不再提示] */
export function neverAskNotifications(): void {
  writeChoice('never');
  useNotifyStore.setState({ promptVisible: false });
}

/** ✕: hide for the rest of this page load only. */
export function dismissNotifyPrompt(): void {
  dismissedThisPage = true;
  useNotifyStore.setState({ promptVisible: false });
}

// ---------------------------------------------------------------------------------------------------
// What the user is looking at
// ---------------------------------------------------------------------------------------------------

const watching = new Map<string, number>();
const containerKey = (c: MessageContainer) => (c.kind === 'topic' ? `topic:${c.topicId}` : `thread:${c.threadId}`);

/** Declares that a topic or thread is on screen; returns the function that ends the declaration. */
export function watchContainer(c: MessageContainer): () => void {
  const key = containerKey(c);
  watching.set(key, (watching.get(key) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (watching.get(key) ?? 1) - 1;
    if (n <= 0) watching.delete(key);
    else watching.set(key, n);
  };
}

export function isWatching(c: MessageContainer): boolean {
  return watching.has(containerKey(c));
}

/** Hook form of watchContainer; pass null when nothing is shown. */
export function useWatchContainer(c: MessageContainer | null): void {
  const key = c ? containerKey(c) : null;
  useEffect(() => {
    if (!c) return;
    return watchContainer(c);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the container identity
  }, [key]);
}

// ---------------------------------------------------------------------------------------------------
// Title prefix
// ---------------------------------------------------------------------------------------------------

let baseTitle = typeof document !== 'undefined' && document.title ? document.title : 'labtex';

/** Mentions plus unread messages of the channels set to notify everything (§8.12). */
export function computeUnreadTotal(channels: readonly Pick<Channel, 'mentions' | 'unread' | 'notify'>[]): number {
  let n = 0;
  for (const c of channels) n += c.mentions + (c.notify === 'all' ? c.unread : 0);
  return n;
}

function applyTitle(): void {
  if (typeof document === 'undefined') return;
  const n = useSession.getState().unreadTotal;
  document.title = n > 0 ? `(${n}) ${baseTitle}` : baseTitle;
}

/** Sets the page title (without the unread prefix, which is added here). */
export function setPageTitle(title: string): void {
  baseTitle = title;
  applyTitle();
}

/** Sets the page title while the component is mounted, e.g. usePageTitle('主稿 v3 · labtex'). */
export function usePageTitle(title: string | null | undefined): void {
  useEffect(() => {
    if (title) setPageTitle(title);
  }, [title]);
}

// ---------------------------------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------------------------------

export interface NotificationContent {
  /** System notification title, e.g. "张三 在 # acl-2027 › 主稿 v3 里提到了你". */
  title: string;
  /** First 80 characters of the message, Markdown removed. */
  body: string;
  /** In-app toast text, e.g. "张三 提到了你 · 主稿 v3". */
  toastText: string;
  url: string;
  authorId: number | null;
}

const BODY_MAX = 80;

/** Plain text of a message body for previews: Markdown syntax removed, whitespace collapsed. */
export function stripMarkdown(md: string): string {
  return md
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')                   // fenced code: keep the code
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')                       // images: alt text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')                        // links: link text
    .replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm, '')   // headings, quotes, lists
    .replace(/`([^`]*)`/g, '$1')                                    // inline code
    .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')             // bold, strikethrough
    .replace(/(^|[^\p{L}\p{N}*_])([*_])(?=\S)([\s\S]*?\S)\2(?![\p{L}\p{N}])/gu, '$1$3')   // italics, not snake_case
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max).join('')}…`;
}

function authorName(id: number | null): string {
  if (id === null) return '有人';
  return useSession.getState().users.get(id)?.displayName ?? '有人';
}

function findChannel(qc: QueryClient, channelId: number | null): Channel | null {
  if (channelId === null) return null;
  const list = qc.getQueryData<Channel[]>(qk.channels());
  return Array.isArray(list) ? (list.find(c => c.id === channelId) ?? null) : null;
}

/** A topic title from whatever the cache holds: the channel's topic list or the recent-topics table. */
function findTopic(qc: QueryClient, channelId: number | null, topicId: number): Topic | null {
  const lists: unknown[] = [];
  if (channelId !== null) lists.push(qc.getQueryData(qk.topics(channelId)));
  for (const [, data] of qc.getQueriesData({ queryKey: qk.recentTopics() })) lists.push(data);
  for (const l of lists) {
    if (!Array.isArray(l)) continue;
    const t = (l as Topic[]).find(x => x && x.id === topicId);
    if (t) return t;
  }
  return null;
}

async function findProject(qc: QueryClient, projectId: number): Promise<ProjectDetail | null> {
  try {
    return await qc.fetchQuery({
      queryKey: qk.project(projectId),
      queryFn: async ({ signal }) => (await apiWith('GET /api/projects/:projectId', { projectId }, { signal })).project,
      staleTime: 60_000,
    });
  } catch {
    return null;
  }
}

/** Builds the texts for a message in a topic or thread. Missing names degrade to shorter texts. */
export async function describeMessage(
  qc: QueryClient,
  m: { id: number; authorId: number | null; body: string; container: MessageContainer },
  channelId: number | null,
  why: 'mention' | 'message',
): Promise<NotificationContent> {
  const author = authorName(m.authorId);
  const body = truncate(stripMarkdown(m.body), BODY_MAX);
  if (m.container.kind === 'topic') {
    const { topicId } = m.container;
    const channel = findChannel(qc, channelId);
    const topic = findTopic(qc, channelId, topicId);
    const where = [channel ? `# ${channel.name}` : null, topic?.title ?? null].filter(Boolean).join(' › ');
    const title =
      why === 'mention'
        ? (where ? `${author} 在 ${where} 里提到了你` : `${author} 提到了你`)
        : (where ? `${author} · ${where}` : author);
    const toastText = why === 'mention' ? `${author} 提到了你${topic ? ` · ${topic.title}` : ''}` : `${author}：${body}`;
    const url = channelId !== null ? links.message(channelId, topicId, m.id, channel?.slug) : links.home();
    return { title, body, toastText, url, authorId: m.authorId };
  }
  const { projectId, threadId } = m.container;
  const project = await findProject(qc, projectId);
  const threads = qc.getQueryData<CommentThread[]>(qk.threads(projectId));
  const fileId = Array.isArray(threads) ? threads.find(t => t.id === threadId)?.fileId : undefined;
  const path = fileId != null ? project?.files.find(f => f.id === fileId)?.path : undefined;
  const file = path ? path.slice(path.lastIndexOf('/') + 1) : null;
  const title = [`${author} 在批注里提到了你`, project?.name, file].filter(Boolean).join(' · ');
  const toastText = `${author} 提到了你${project ? ` · ${project.name}` : ''}`;
  return { title, body, toastText, url: links.project(projectId, { thread: threadId }), authorId: m.authorId };
}

/** Shows a system notification (tab hidden) or a toast (tab visible). */
export function present(content: NotificationContent, messageId: number): void {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    if (!notificationsSupported() || Notification.permission !== 'granted') return;
    const n = new Notification(content.title, { body: content.body, tag: `msg-${messageId}` });
    n.onclick = () => {
      window.focus();
      navigate(content.url);
      n.close();
    };
    return;
  }
  const author = content.authorId === null ? undefined : useSession.getState().users.get(content.authorId);
  toast({
    id: `msg-${messageId}`,
    message: content.toastText,
    icon: author ? createElement(Avatar, { user: { name: author.displayName, colorIndex: author.colorIndex }, size: 20, decorative: true }) : undefined,
    action: { label: '查看', onClick: () => navigate(content.url) },
  });
}

/** A container counts as seen only while the tab is visible. */
function seenNow(c: MessageContainer): boolean {
  return isWatching(c) && (typeof document === 'undefined' || document.visibilityState === 'visible');
}

async function onMention(ev: Extract<ServerEvent, { type: 'mention' }>, qc: QueryClient): Promise<void> {
  if (canOfferPrompt()) useNotifyStore.setState({ promptVisible: true });
  if (seenNow(ev.container)) return;
  let message: { id: number; authorId: number | null; body: string; container: MessageContainer };
  try {
    message = (await api('GET /api/messages/:messageId', { messageId: ev.messageId })).message;
  } catch {
    // Moved or deleted meanwhile, or no longer readable: notify without the text.
    message = { id: ev.messageId, authorId: ev.by, body: '', container: ev.container };
  }
  present(await describeMessage(qc, message, ev.channelId, 'mention'), ev.messageId);
}

async function onMessage(ev: Extract<ServerEvent, { type: 'message.created' }>, qc: QueryClient): Promise<void> {
  const me = useSession.getState().me;
  const m = ev.message;
  if (!me || m.authorId === me.id || m.kind === 'system' || m.deleted || m.container.kind !== 'topic') return;
  if (m.mentions.includes(me.id)) return;                     // the `mention` event covers it
  if (findChannel(qc, ev.channelId)?.notify !== 'all') return;
  if (seenNow(m.container)) return;
  present(await describeMessage(qc, m, ev.channelId, 'message'), m.id);
}

// ---------------------------------------------------------------------------------------------------
// Installation
// ---------------------------------------------------------------------------------------------------

/** Wires notifications and the title prefix up; returns the function that undoes it. */
export function installNotifications(qc: QueryClient = defaultQueryClient): () => void {
  const recompute = () => {
    const channels = qc.getQueryData<Channel[]>(qk.channels());
    useSession.getState().setUnreadTotal(Array.isArray(channels) ? computeUnreadTotal(channels) : 0);
  };
  const channelsHash = hashKey(qk.channels());
  const offCache = qc.getQueryCache().subscribe(event => {
    if (event.query.queryHash === channelsHash) recompute();
  });
  const offTitle = useSession.subscribe((s, prev) => {
    if (s.unreadTotal !== prev.unreadTotal) applyTitle();
  });
  const report = (err: unknown) => console.error('[notify] failed', err);
  const offMention = onServerEvent('mention', (ev, q) => void onMention(ev, q).catch(report));
  const offMessage = onServerEvent('message.created', (ev, q) => void onMessage(ev, q).catch(report));
  recompute();
  applyTitle();
  return () => {
    offCache();
    offTitle();
    offMention();
    offMessage();
  };
}

/** Test helper. */
export function resetNotifyForTests(): void {
  dismissedThisPage = false;
  watching.clear();
  baseTitle = 'labtex';
  useNotifyStore.setState({ promptVisible: false });
}
