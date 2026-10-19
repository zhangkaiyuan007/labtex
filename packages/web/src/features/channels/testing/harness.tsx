// Test harness of the channels feature's components (not a test file): a memory router with the app's
// navigate() bridged to it, a fresh QueryClient, the toast region, a signed-in session, a fetch stub that
// answers by `METHOD path` and records the requests, and builders for the domain objects.

import type { Channel, Message, ProjectDetail, Topic } from '@labtex/shared';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { vi } from 'vitest';
import { Router, useLocation } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { setNavigator } from '../../../app/links.ts';
import { queryClient } from '../../../app/query.ts';
import { resetSessionForTests, useSession } from '../../../app/stores/session.ts';
import { channel, me, publicSettings, userSummary } from '../../../app/testing/fixtures.ts';
import { clearToasts, Toaster } from '../../../app/ui/Toast.tsx';
import { setChunkLoadersForTests } from '../data/prefetch.ts';
import type { MessagePage, RecentTopic } from '../local-types.ts';
import { useChannelsStore } from '../store.ts';

export { channel };

export function topic(id: number, over: Partial<Topic> = {}): Topic {
  return {
    id, channelId: 1, kind: 'discussion', title: `话题 ${id}`, projectId: null, pinned: false, closed: false, resolved: false,
    pinnedMessageId: null, participantCount: 1, createdBy: 2, createdAt: 1, lastMessageAt: 1_000 + id, lastMessage: null,
    messageCount: 1, unread: 0, compileStatus: null, ...over,
  };
}

export function recentTopic(id: number, over: Partial<RecentTopic> = {}): RecentTopic {
  return { ...topic(id), participantIds: [], participated: false, ...over };
}

const T0 = new Date(2026, 9, 14, 10, 0).getTime();

export function message(id: number, topicId: number, over: Partial<Message> = {}): Message {
  return {
    id, container: { kind: 'topic', topicId }, authorId: 2, kind: 'text', body: `消息 ${id}`, anchor: null, anchorState: null, system: null,
    replyToId: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null, promotedThread: null, createdAt: T0 + id * 1000,
    editedAt: null, deleted: false, clientNonce: null, ...over,
  };
}

export function messagePage(messages: Message[], more: Partial<{ before: boolean; after: boolean }> = {}): MessagePage {
  return { messages, hasMoreBefore: more.before ?? false, hasMoreAfter: more.after ?? false };
}

export function projectDetail(id: number, over: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    id, name: `论文 ${id}`, channelId: 1, topicId: id * 10, myRole: 'editor', ownerId: 1, createdAt: 1, lastActivityAt: 1, archived: false,
    deletedAt: null,
    settings: {
      compiler: 'pdflatex', mainFileId: 1, shellEscape: 'off', autoCompile: true, formatCache: true, fastPass: true, memoize: true,
      includeOnly: null, includeOnlyBy: null, compileTimeoutMs: null, spellLang: 'en', channelRole: 'editor',
    },
    files: [{ id: 1, path: 'main.tex', kind: 'text', size: 10, contentHash: null, updatedAt: 1 }],
    members: [{ userId: 1, role: 'owner', source: 'explicit' }],
    ...over,
  };
}

/** Alice (1, me), Bob (2), Carol (3). */
export function signIn(over: { siteRole?: 'admin' | 'member' | 'guest' } = {}): void {
  resetSessionForTests();
  const alice = me(1, 'Alice', over.siteRole ? { siteRole: over.siteRole } : {});
  useSession.setState({
    status: 'authenticated',
    me: alice,
    publicSettings: publicSettings(),
    users: new Map([
      [1, userSummary(1, 'Alice', { username: 'alice', siteRole: alice.siteRole, online: true })],
      [2, userSummary(2, 'Bob', { username: 'bob' })],
      [3, userSummary(3, 'Carol', { username: 'carol' })],
    ]),
  });
}

export interface Request { method: string; path: string; query: string; body: unknown }
type Answer = unknown | [number, unknown] | ((r: Request) => unknown);

/**
 * Stubs fetch: `METHOD /path` → a JSON body, `[status, body]`, or a function of the request. Unknown routes
 * are 404. Every request is recorded (with its parsed JSON body).
 */
export function fakeApi(routes: Record<string, Answer>) {
  const requests: Request[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const [path, query = ''] = url.split('?') as [string, string?];
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : init?.body ?? null;
    const r: Request = { method, path, query, body };
    requests.push(r);
    const key = `${method} ${path}`;
    if (!(key in routes)) return json(404, { error: { code: 'not_found', message: 'not found' } });
    const a = routes[key];
    const v = typeof a === 'function' ? (a as (r: Request) => unknown)(r) : a;
    return Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' ? json(v[0], v[1]) : json(200, v);
  }));
  return { requests, of: (key: string) => requests.filter(r => `${r.method} ${r.path}` === key) };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function NavigatorBridge() {
  const [, navigate] = useLocation();
  useEffect(() => setNavigator((to, opts) => navigate(to, opts)), [navigate]);
  return null;
}

/**
 * The app's own QueryClient, emptied: the feature's actions and SSE handlers write to it (as in the app),
 * so components under test must read from the same one.
 */
export function appQueryClient(): QueryClient {
  queryClient.clear();
  return queryClient;
}

/** Renders `ui` inside the app's providers at `path`; returns the query client and the location history. */
export function renderInApp(ui: ReactNode, opts: { path?: string; qc?: QueryClient } = {}) {
  const qc = opts.qc ?? appQueryClient();
  const loc = memoryLocation({ path: opts.path ?? '/', record: true });
  const view = render(
    <QueryClientProvider client={qc}>
      <Router hook={loc.hook} searchHook={loc.searchHook}>
        <NavigatorBridge />
        {ui}
        <Toaster />
      </Router>
    </QueryClientProvider>,
  );
  return { ...view, qc, history: loc.history, navigate: loc.navigate };
}

/**
 * Before each component test: signed in as Alice, the channels store at its first state, and the
 * workspace chunks the pages prefetch replaced by empty modules (nothing heavy is imported).
 */
export function setupChannelsTest(over: { siteRole?: 'admin' | 'member' | 'guest' } = {}): void {
  signIn(over);
  resetChannelsStore();
  setChunkLoadersForTests({ projects: async () => ({}), editor: async () => ({}), pdf: async () => ({}) });
}

/** After each: unmount first (unmounting may still send read marks through the stubbed fetch), then unstub. */
export function teardownChannelsTest(): void {
  cleanup();
  setChunkLoadersForTests(null);
  vi.unstubAllGlobals();
}

/** Puts the channels store back to its first state. */
export function resetChannelsStore(): void {
  useChannelsStore.setState({
    typing: {}, collapsed: false, drawerOpen: false, rightOpen: false, rightMode: 'info', rightTab: 'papers', switcherOpen: false,
    folder: 'all', postTarget: {}, pendingQuote: {}, chatColumns: {}, searchRequest: { scope: 'here', seq: 0 },
  });
  clearToasts();
}

export type { Channel };
