import type { Message } from '@labtex/shared';
import { QueryClient } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setNavigator } from './links.ts';
import {
  canOfferPrompt,
  computeUnreadTotal,
  describeMessage,
  dismissNotifyPrompt,
  enableNotifications,
  installNotifications,
  isWatching,
  neverAskNotifications,
  NOTIFY_PROMPT_KEY,
  resetNotifyForTests,
  setPageTitle,
  stripMarkdown,
  useNotifyStore,
  watchContainer,
} from './notify.ts';
import { qk } from './query.ts';
import { dispatchServerEvent } from './sse.ts';
import { resetSessionForTests, useSession } from './stores/session.ts';
import { channel, me, publicSettings, stubJsonFetch, userSummary } from './testing/fixtures.ts';
import { clearToasts, useToasts } from './ui/Toast.tsx';

// A controllable Notification API.
class FakeNotification {
  static permission: NotificationPermission = 'default';
  static requestPermission = vi.fn(async () => {
    FakeNotification.permission = 'granted';
    return 'granted' as NotificationPermission;
  });
  static created: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  closed = false;
  readonly title: string;
  readonly options: NotificationOptions;
  constructor(title: string, options: NotificationOptions) {
    this.title = title;
    this.options = options;
    FakeNotification.created.push(this);
  }
  close() {
    this.closed = true;
  }
}

function setVisibility(v: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
}

function message(id: number, over: Partial<Message> = {}): Message {
  return {
    id, container: { kind: 'topic', topicId: 30 }, authorId: 2, kind: 'text', body: '**看看** [这个](http://x) @alice', anchor: null,
    anchorState: null, system: null, replyToId: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null,
    promotedThread: null, createdAt: 0, editedAt: null, deleted: false, clientNonce: null, ...over,
  };
}

let qc: QueryClient;
let off: () => void;
let navigated: string[];
let restoreNav: () => void;

beforeEach(() => {
  resetSessionForTests();
  resetNotifyForTests();
  clearToasts();
  localStorage.clear();
  FakeNotification.permission = 'default';
  FakeNotification.created = [];
  vi.stubGlobal('Notification', FakeNotification);
  setVisibility('visible');
  qc = new QueryClient();
  const s = useSession.getState();
  s.setAuthenticated(me(1, 'Alice'), publicSettings(), 1);
  s.setUsers([userSummary(1, 'Alice'), userSummary(2, '张三', { colorIndex: 4 })]);
  qc.setQueryData(qk.channels(), [channel(5, 'acl-2027', { slug: 'acl-2027' })]);
  qc.setQueryData(qk.topics(5), [{ id: 30, title: '主稿 v3' }]);
  navigated = [];
  restoreNav = setNavigator(to => navigated.push(to));
  off = installNotifications(qc);
});

afterEach(() => {
  off();
  restoreNav();
  vi.unstubAllGlobals();
  clearToasts();
});

/** The visible toasts (the store is module state; read it through its hook). */
function currentToasts() {
  return renderHook(() => useToasts()).result.current;
}

describe('unread total and title', () => {
  it('counts mentions everywhere plus unread of notify=all channels', () => {
    expect(computeUnreadTotal([
      { mentions: 2, unread: 10, notify: 'mentions' },
      { mentions: 0, unread: 3, notify: 'all' },
      { mentions: 1, unread: 4, notify: 'all' },
      { mentions: 0, unread: 9, notify: null },
    ])).toBe(2 + 3 + 1 + 4);
  });

  it('prefixes the page title and follows the channels cache', () => {
    setPageTitle('主稿 v3 · labtex');
    expect(document.title).toBe('主稿 v3 · labtex');
    qc.setQueryData(qk.channels(), [channel(5, 'acl', { mentions: 2 }), channel(6, 'rg', { notify: 'all', unread: 1 })]);
    expect(useSession.getState().unreadTotal).toBe(3);
    expect(document.title).toBe('(3) 主稿 v3 · labtex');
    qc.setQueryData(qk.channels(), [channel(5, 'acl')]);
    expect(document.title).toBe('主稿 v3 · labtex');
  });
});

describe('mentions', () => {
  it('shows the permission prompt on the first mention and a toast with [查看]', async () => {
    stubJsonFetch({ 'GET /api/messages/91': { message: message(91), channelId: 5, topicId: 30, threadId: null } });
    vi.stubGlobal('Notification', FakeNotification);
    expect(useNotifyStore.getState().promptVisible).toBe(false);
    dispatchServerEvent({ type: 'mention', messageId: 91, container: { kind: 'topic', topicId: 30 }, channelId: 5, by: 2 }, qc);
    expect(useNotifyStore.getState().promptVisible).toBe(true);
    await vi.waitFor(() => expect(currentToasts()).toHaveLength(1));
    const [t] = currentToasts();
    expect(t!.message).toBe('张三 提到了你 · 主稿 v3');
    expect(t!.action?.label).toBe('查看');
    expect(t!.duration).toBe(6000);
    t!.action!.onClick();
    expect(navigated).toEqual(['/c/5-acl-2027/t/30/m/91']);
  });

  it('stays quiet while the user looks at that topic', async () => {
    const { fn } = stubJsonFetch({});
    vi.stubGlobal('Notification', FakeNotification);
    const stop = watchContainer({ kind: 'topic', topicId: 30 });
    expect(isWatching({ kind: 'topic', topicId: 30 })).toBe(true);
    dispatchServerEvent({ type: 'mention', messageId: 91, container: { kind: 'topic', topicId: 30 }, channelId: 5, by: 2 }, qc);
    await new Promise(r => setTimeout(r, 10));
    expect(currentToasts()).toHaveLength(0);
    expect(fn).not.toHaveBeenCalled();
    stop();
    expect(isWatching({ kind: 'topic', topicId: 30 })).toBe(false);
  });

  it('uses a system notification when the tab is hidden and permission is granted', async () => {
    stubJsonFetch({ 'GET /api/messages/91': { message: message(91), channelId: 5, topicId: 30, threadId: null } });
    vi.stubGlobal('Notification', FakeNotification);
    FakeNotification.permission = 'granted';
    setVisibility('hidden');
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {});
    dispatchServerEvent({ type: 'mention', messageId: 91, container: { kind: 'topic', topicId: 30 }, channelId: 5, by: 2 }, qc);
    await vi.waitFor(() => expect(FakeNotification.created).toHaveLength(1));
    const n = FakeNotification.created[0]!;
    expect(n.title).toBe('张三 在 # acl-2027 › 主稿 v3 里提到了你');
    expect(n.options).toEqual({ body: '看看 这个 @alice', tag: 'msg-91' });
    n.onclick!();
    expect(focus).toHaveBeenCalled();
    expect(navigated).toEqual(['/c/5-acl-2027/t/30/m/91']);
    expect(n.closed).toBe(true);
    expect(currentToasts()).toHaveLength(0);
  });

  it('describes thread mentions with the paper and file', async () => {
    qc.setQueryData(qk.project(4), { id: 4, name: '主稿 v3', files: [{ id: 12, path: 'sections/method.tex' }] });
    qc.setQueryData(qk.threads(4), [{ id: 8, fileId: 12 }]);
    const c = await describeMessage(qc, { id: 3, authorId: 2, body: 'see', container: { kind: 'thread', threadId: 8, projectId: 4 } }, null, 'mention');
    expect(c.title).toBe('张三 在批注里提到了你 · 主稿 v3 · method.tex');
    expect(c.toastText).toBe('张三 提到了你 · 主稿 v3');
    expect(c.url).toBe('/p/4?thread=8');
  });
});

describe('notify = all', () => {
  it('notifies new messages of channels set to all, except mine and mentions of me', async () => {
    qc.setQueryData(qk.channels(), [channel(5, 'acl-2027', { notify: 'all', slug: 'acl-2027' })]);
    dispatchServerEvent({ type: 'message.created', message: message(50, { authorId: 1 }), channelId: 5 }, qc);
    dispatchServerEvent({ type: 'message.created', message: message(51, { mentions: [1] }), channelId: 5 }, qc);
    dispatchServerEvent({ type: 'message.created', message: message(52, { kind: 'system' }), channelId: 5 }, qc);
    dispatchServerEvent({ type: 'message.created', message: message(53, { body: '新消息' }), channelId: 5 }, qc);
    await vi.waitFor(() => expect(currentToasts()).toHaveLength(1));
    expect((currentToasts())[0]!.message).toBe('张三：新消息');
  });

  it('ignores channels that are not set to all', async () => {
    dispatchServerEvent({ type: 'message.created', message: message(53), channelId: 5 }, qc);
    await new Promise(r => setTimeout(r, 10));
    expect(currentToasts()).toHaveLength(0);
  });
});

describe('permission prompt', () => {
  it('[开启] requests permission inside the click and remembers it', async () => {
    expect(canOfferPrompt()).toBe(true);
    useNotifyStore.setState({ promptVisible: true });
    await expect(enableNotifications()).resolves.toBe('granted');
    expect(FakeNotification.requestPermission).toHaveBeenCalled();
    expect(localStorage.getItem(NOTIFY_PROMPT_KEY)).toBe('enabled');
    expect(useNotifyStore.getState().promptVisible).toBe(false);
    expect(canOfferPrompt()).toBe(false);       // permission is no longer undecided
  });

  it('[不再提示] persists, ✕ only hides for this page', () => {
    dismissNotifyPrompt();
    expect(canOfferPrompt()).toBe(false);
    resetNotifyForTests();
    expect(canOfferPrompt()).toBe(true);
    neverAskNotifications();
    resetNotifyForTests();
    expect(localStorage.getItem(NOTIFY_PROMPT_KEY)).toBe('never');
    expect(canOfferPrompt()).toBe(false);
  });
});

describe('stripMarkdown', () => {
  it('removes syntax but keeps words, code and snake_case', () => {
    expect(stripMarkdown('# 标题\n> 引用 **粗体** _斜体_ ~~删~~ `code` [链接](http://x) ![图](a.png)')).toBe('标题 引用 粗体 斜体 删 code 链接 图');
    expect(stripMarkdown('- item_one\n1. second_item *em*')).toBe('item_one second_item em');
    expect(stripMarkdown('```tex\n\\frac{a}{b}\n```')).toBe('\\frac{a}{b}');
    expect(stripMarkdown('2 * 3 * 4')).toBe('2 * 3 * 4');
  });
});
