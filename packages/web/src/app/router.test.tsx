// Route table (ARCH §8.1): every route reaches its page with validated, typed props; malformed URLs are
// 404; protected routes need a session; the channel shell stays mounted across channel routes.

import { QueryClient } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryLocation } from 'wouter/memory-location';
import { memoryKeyValueStore, setAppKeyValueStoreForTests } from './kv.ts';
import { App } from './layout/AppRoot.tsx';
import { preloadRoute } from './router.tsx';
import { resetQueryPersistenceForTests } from './query.ts';
import { stopEvents } from './sse.ts';
import { resetSessionForTests, restoreSessionSnapshot, sessionStorageKey, useSession } from './stores/session.ts';
import { me, publicSettings } from './testing/fixtures.ts';

const mounts = { channelLayout: 0 };
const registered: string[] = [];
/** What registerPdfIntegrations() returns: held open by the test that checks the router waits for it. */
const pdfIntegrations: { done: Promise<void>; finish: () => void } = { done: Promise.resolve(), finish: () => {} };

function Props({ name, props }: { name: string; props: object }) {
  const { children, ...rest } = props as { children?: ReactNode };
  return (
    <div data-page={name}>
      <pre data-testid={name}>{JSON.stringify(rest)}</pre>
      {children}
    </div>
  );
}
const page = (name: string) => (props: object) => <Props name={name} props={props} />;

vi.mock('../features/auth/index.ts', () => ({
  LoginPage: page('LoginPage'), InvitePage: page('InvitePage'), SettingsPage: page('SettingsPage'), AdminPage: page('AdminPage'),
  InviteDialog: page('InviteDialog'), InviteLinkSection: page('InviteLinkSection'),
}));
vi.mock('../features/channels/index.ts', () => ({
  HomePage: page('HomePage'),
  ChannelLayout: (props: { channelId: number | null; children?: ReactNode }) => {
    useEffect(() => {
      mounts.channelLayout++;
    }, []);
    return <Props name="ChannelLayout" props={props} />;
  },
  ChannelSidebar: page('ChannelSidebar'), TopicPage: page('TopicPage'), ProjectChatPanel: page('ProjectChatPanel'),
  AnchorQuoteCard: page('AnchorQuoteCard'),
  QuickSwitcher: () => <div data-testid="QuickSwitcher" />,
  registerChannelsIntegrations: () => registered.push('channels'),
}));
vi.mock('../features/projects/index.ts', () => ({
  ProjectListPage: page('ProjectListPage'), ProjectPage: page('ProjectPage'), FileTreePanel: page('FileTreePanel'),
  ProjectSearchPanel: page('ProjectSearchPanel'), NewProjectDialog: page('NewProjectDialog'),
  ProjectSettingsDialog: page('ProjectSettingsDialog'), ShareDialog: page('ShareDialog'),
  createCollabSession: () => {
    throw new Error('not in tests');
  },
}));
vi.mock('../features/comments/index.ts', () => ({ ReviewPanel: page('ReviewPanel'), registerCommentsIntegrations: () => registered.push('comments') }));
vi.mock('../features/pdf/index.ts', () => ({
  PdfPane: page('PdfPane'), CompileButton: page('CompileButton'), AdminCompilePanel: page('AdminCompilePanel'),
  registerPdfIntegrations: () => {
    registered.push('pdf');
    return pdfIntegrations.done;
  },
}));
vi.mock('../features/history/index.ts', () => ({ HistoryPage: page('HistoryPage') }));
vi.mock('../features/editor/index.ts', () => ({ EditorPane: page('EditorPane'), OutlinePanel: page('OutlinePanel') }));

/** fetch: the SSE stream hangs forever; JSON routes answer from the table. */
function stubServer(routes: Record<string, [number, unknown]> = {}) {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const path = url.split('?')[0]!;
    if (path === '/api/events') return new Promise<Response>(() => {});
    const [status, body] = routes[path] ?? [404, { error: { code: 'not_found', message: 'x' } }];
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
  }));
}

function renderAt(path: string) {
  const loc = memoryLocation({ path, record: true });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<App location={{ hook: loc.hook, searchHook: loc.searchHook }} queryClient={qc} />);
  return { ...view, loc };
}

const props = async (name: string) => JSON.parse((await screen.findByTestId(name)).textContent!) as Record<string, unknown>;
const signIn = () => useSession.getState().setAuthenticated(me(), publicSettings(), 1);

beforeEach(() => {
  resetSessionForTests();
  mounts.channelLayout = 0;
  stubServer();
});
afterEach(() => {
  stopEvents();
  vi.unstubAllGlobals();
});

describe('public routes', () => {
  it('/login and /invite/:token need no session', async () => {
    renderAt('/login');
    expect(await props('LoginPage')).toEqual({});
  });

  it('/invite/:token passes the token', async () => {
    renderAt('/invite/abc_DEF-123');
    expect(await props('InvitePage')).toEqual({ token: 'abc_DEF-123' });
  });
});

describe('protected routes', () => {
  beforeEach(signIn);

  it('/ is the home page inside the channel shell', async () => {
    renderAt('/');
    expect(await props('ChannelLayout')).toEqual({ channelId: null });
    expect(await props('HomePage')).toEqual({});
  });

  it('/c/:channelRef[/t/:topicId[/m/:messageId]] parse the channel ref, topic and message', async () => {
    const { unmount } = renderAt('/c/12-acl-2027');
    expect(await props('ChannelLayout')).toEqual({ channelId: 12 });
    expect(await props('TopicPage')).toEqual({ channelId: 12, slug: 'acl-2027', topicId: null, messageId: null });
    unmount();
    renderAt('/c/12/t/5/m/99');
    expect(await props('TopicPage')).toEqual({ channelId: 12, slug: null, topicId: 5, messageId: 99 });
  });

  it('keeps the channel shell mounted while moving between channel routes', async () => {
    const { loc } = renderAt('/');
    await props('HomePage');
    act(() => loc.navigate('/c/3'));
    expect(await props('TopicPage')).toMatchObject({ channelId: 3, topicId: null });
    act(() => loc.navigate('/c/3/t/8'));
    expect(await props('TopicPage')).toMatchObject({ channelId: 3, topicId: 8 });
    expect(mounts.channelLayout).toBe(1);
  });

  it('/settings, /projects and /admin/:section?', async () => {
    const a = renderAt('/settings');
    await props('SettingsPage');
    a.unmount();
    const b = renderAt('/projects');
    await props('ProjectListPage');
    b.unmount();
    const c = renderAt('/admin');
    expect(await props('AdminPage')).toEqual({ section: 'settings' });
    c.unmount();
    const d = renderAt('/admin/compile');
    expect(await props('AdminPage')).toEqual({ section: 'compile' });
    d.unmount();
    renderAt('/admin/net');
    expect(await props('AdminPage')).toEqual({ section: 'net' });
  });

  it('/p/:projectId registers the editor integrations once before the workspace', async () => {
    // The first workspace of the page (this file's first /p/ route): the PDF integrations are still loading.
    pdfIntegrations.done = new Promise(resolve => (pdfIntegrations.finish = resolve));
    const { unmount } = renderAt('/p/3?quote=5');
    await vi.waitFor(() => expect(registered).toContain('pdf'));
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByTestId('ProjectPage')).toBeNull();   // waits for registerPdfIntegrations()'s promise
    pdfIntegrations.finish();
    expect(await props('ProjectPage')).toEqual({ projectId: 3 });
    expect(registered.sort()).toEqual(['channels', 'comments', 'pdf']);
    unmount();
    renderAt('/p/4');
    await props('ProjectPage');
    expect(registered).toHaveLength(3);
  });

  it.each([['/c/4/t/2', 'TopicPage'], ['/projects', 'ProjectListPage'], ['/p/7', 'ProjectPage'], ['/settings', 'SettingsPage'], ['/p/7/history', 'HistoryPage']])(
    // After the /p/ case above: that one needs the first workspace of this file.
    'a page whose modules preloadRoute() loaded renders on the first frame, with no fallback (%s)', async (path, name) => {
      await preloadRoute(path, 5000);
      renderAt(path);
      // Synchronously after render(): no effect, no promise had to settle first (React.lazy would suspend here,
      // and React would hold the page back for its 300 ms fallback throttle).
      expect(screen.getByTestId(name)).toBeTruthy();
      expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    });

  it.each(['/', '/settings', '/projects', '/p/3', '/admin/users', '/nowhere'])(
    'mounts the quick switcher once on %s (signed in), but not on /login', async path => {
      const { unmount } = renderAt(path);
      expect(await screen.findAllByTestId('QuickSwitcher')).toHaveLength(1);
      unmount();
      resetSessionForTests();
      renderAt('/login');
      await props('LoginPage');
      expect(screen.queryByTestId('QuickSwitcher')).toBeNull();
    });

  it('/p/:projectId/history/:sha? passes a validated sha', async () => {
    const sha = 'ab'.repeat(20);
    const { unmount } = renderAt(`/p/3/history/${sha}`);
    expect(await props('HistoryPage')).toEqual({ projectId: 3, sha });
    unmount();
    renderAt('/p/3/history');
    expect(await props('HistoryPage')).toEqual({ projectId: 3, sha: null });
  });

  it('/p/:projectId/chat looks up the paper topic and opens the popout panel', async () => {
    stubServer({ '/api/projects/3': [200, { project: { id: 3, topicId: 77, name: '主稿' } }] });
    renderAt('/p/3/chat');
    expect(await props('ProjectChatPanel')).toEqual({ projectId: 3, topicId: 77, variant: 'popout' });
  });

  it.each([
    '/nowhere',
    '/c/abc',
    '/c/12/t/x',
    '/c/12/t/5/m/0',
    '/p/0',
    '/p/03',
    '/p/3/history/xyz',
    '/admin/nope',
  ])('%s is a 404', async path => {
    renderAt(path);
    expect(await screen.findByRole('heading', { name: '找不到这个页面' })).toBeTruthy();
  });

  it('a missing paper in the popout is a 404', async () => {
    renderAt('/p/9/chat');
    expect(await screen.findByRole('heading', { name: '找不到这个页面' })).toBeTruthy();
  });
});

describe('session gate', () => {
  it('sends anonymous visitors to /login with next', async () => {
    stubServer({ '/api/auth/me': [401, { error: { code: 'unauthenticated', message: '请先登录' } }] });
    const { loc } = renderAt('/p/3?thread=4');
    await props('LoginPage');
    expect(loc.history.at(-1)).toBe('/login?next=%2Fp%2F3%3Fthread%3D4');
  });

  it('sends a confirmed session that must change its password to /login with next', async () => {
    stubServer({
      '/api/auth/me': [200, { user: me(1, 'Alice', { mustChangePassword: true }), settings: publicSettings(), epoch: 5 }],
      '/api/users': [403, { error: { code: 'forbidden', message: '请先修改密码', details: { reason: 'must_change_password' } } }],
    });
    const { loc } = renderAt('/c/2/t/7?x=1');
    await props('LoginPage');
    expect(loc.history.at(-1)).toBe('/login?next=%2Fc%2F2%2Ft%2F7%3Fx%3D1');
    expect(screen.queryByTestId('ChannelLayout')).toBeNull();
  });

  it('loads the session, then shows the page and starts the event stream', async () => {
    stubServer({
      '/api/auth/me': [200, { user: me(1, 'Alice'), settings: publicSettings(), epoch: 5 }],
      '/api/users': [200, { users: [] }],
    });
    renderAt('/projects');
    await props('ProjectListPage');
    expect(useSession.getState().status).toBe('authenticated');
    const urls = (fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(c => c[0]);
    expect(urls).toContain('/api/events');
  });

  it('offers a retry when the server cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('offline');
    }));
    renderAt('/projects');
    expect(await screen.findByRole('heading', { name: '无法连接到服务器' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });

  describe('with the last visit\'s session snapshot', () => {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    let answerMe: (r: Response) => void;
    const streams = () => (fetch as unknown as { mock: { calls: [string][] } }).mock.calls.filter(c => c[0] === '/api/events').length;

    beforeEach(async () => {
      resetQueryPersistenceForTests();
      const storage = memoryKeyValueStore();
      setAppKeyValueStoreForTests(storage);
      localStorage.setItem('lt.lastUser', '1');
      await storage.set(sessionStorageKey(1), {
        format: 1, userId: 1, savedAt: Date.now(), me: me(1, 'Alice'), settings: publicSettings(), epoch: 5, users: [],
      });
      vi.stubGlobal('fetch', vi.fn((url: string) => {
        if (url.startsWith('/api/auth/me')) return new Promise<Response>(resolve => (answerMe = resolve));
        if (url === '/api/events') return new Promise<Response>(() => {});
        return Promise.resolve(url.startsWith('/api/users') ? json({ users: [] }) : json({ error: { code: 'not_found', message: 'x' } }, 404));
      }));
      await restoreSessionSnapshot();
    });
    afterEach(() => {
      setAppKeyValueStoreForTests(null);
      resetQueryPersistenceForTests();
    });

    it('renders the page before GET /api/auth/me answers; a 401 then returns to /login', async () => {
      const { loc } = renderAt('/projects');
      await props('ProjectListPage');
      expect(useSession.getState()).toMatchObject({ status: 'authenticated', verified: false });
      expect(streams()).toBe(1);
      answerMe(json({ error: { code: 'unauthenticated', message: '请先登录' } }, 401));
      await vi.waitFor(() => expect(loc.history.at(-1)).toBe('/login?next=%2Fprojects'));
    });

    it('trusts a snapshot\'s mustChangePassword only once GET /api/auth/me confirms it', async () => {
      const storage = memoryKeyValueStore();
      setAppKeyValueStoreForTests(storage);
      await storage.set(sessionStorageKey(1), {
        format: 1, userId: 1, savedAt: Date.now(), me: me(1, 'Alice', { mustChangePassword: true }), settings: publicSettings(), epoch: 5, users: [],
      });
      resetSessionForTests();
      await restoreSessionSnapshot();
      const { loc } = renderAt('/projects');
      await props('ProjectListPage');
      expect(useSession.getState()).toMatchObject({ verified: false, me: { mustChangePassword: true } });
      expect(loc.history.at(-1)).toBe('/projects');
      answerMe(json({ user: me(1, 'Alice', { mustChangePassword: true }), settings: publicSettings(), epoch: 5 }));
      await vi.waitFor(() => expect(loc.history.at(-1)).toBe('/login?next=%2Fprojects'));
    });

    it('a confirmed session without the flag stays on the page', async () => {
      const { loc } = renderAt('/projects');
      await props('ProjectListPage');
      answerMe(json({ user: me(1, 'Alice'), settings: publicSettings(), epoch: 5 }));
      await vi.waitFor(() => expect(useSession.getState().verified).toBe(true));
      await props('ProjectListPage');
      expect(loc.history.at(-1)).toBe('/projects');
    });

    it('restarts the session services when the cookie belongs to another account', async () => {
      renderAt('/projects');
      await props('ProjectListPage');
      answerMe(json({ user: me(2, 'Bob'), settings: publicSettings(), epoch: 5 }));
      await vi.waitFor(() => expect(streams()).toBe(2));
      expect(useSession.getState()).toMatchObject({ verified: true, me: { id: 2 } });
      await props('ProjectListPage');
    });
  });

  it('an expired session (401 from the stream) returns to /login', async () => {
    signIn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
    const { loc } = renderAt('/projects');
    await vi.waitFor(() => expect(loc.history.at(-1)).toBe('/login?next=%2Fprojects'));
  });
});
