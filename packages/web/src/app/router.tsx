// The route table (ARCH §8.1) — one of the two composition points (§2.2 rule 5): frozen by WP0, it only
// imports the fixed exports of features/*/index.ts (§8.4). Each feature module is checked against its
// interface in app/contracts.ts, so a renamed export or a changed prop type fails `tsc` here.
//
// Every page is lazy: the editor page is one chunk (CodeMirror + lezer), the PDF viewer another, and the
// channel pages load neither. Pages are readyLazy() components (app/lazy.ts), not React.lazy: one whose module
// is already loaded renders at once instead of suspending, so a warm load never commits the page fallback
// and never waits out React's 300 ms fallback throttle. preloadRoute() starts the modules of a URL's page
// before the first render (main.tsx; also at module load in production builds). Path parameters are
// validated before a page sees them (ids are positive integers, the history sha is 40 hex digits, §4.1);
// anything malformed is a 404.

import { useQuery } from '@tanstack/react-query';
import { Suspense, type ComponentType, type ReactNode } from 'react';
import { Route, Switch } from 'wouter';
import { apiWith } from './api.ts';
import type {
  AuthModule,
  ChannelsModule,
  CommentsModule,
  EditorModule,
  HistoryModule,
  PdfModule,
  ProjectsModule,
} from './contracts.ts';
import { readyLazy, within, type ReadyLazy } from './lazy.ts';
import { ErrorBoundary } from './layout/ErrorBoundary.tsx';
import { NotFound } from './layout/NotFound.tsx';
import { PageFallback } from './layout/PageFallback.tsx';
import { RequireAuth } from './layout/RequireAuth.tsx';
import { parseAdminSection, parseChannelRef, parseId, parseSha } from './links.ts';
import { qk, QUERY_HYDRATE_BUDGET_MS } from './query.ts';

// ---------------------------------------------------------------------------------------------------
// Feature modules (each one is its own chunk)
// ---------------------------------------------------------------------------------------------------

/**
 * One import() per feature module, shared by every lazy page and the integrations: a failed load (a chunk
 * missing after a deploy) is forgotten, so the next attempt imports again. (Sharing also sidesteps a
 * Vitest mocker race where concurrent imports of one mocked module could return the real one.)
 */
function once<M>(load: () => Promise<M>): Loader<M> {
  let pending: Promise<M> | null = null;
  let value: M | null = null;
  const get = () => (pending ??= load().then(
    m => (value = m),
    err => {
      pending = null;
      throw err;
    },
  ));
  return Object.assign(get, { peek: () => value });
}

/** A module loader that also tells, synchronously, whether its module is already here. */
type Loader<M> = (() => Promise<M>) & { peek(): M | null };

const loadAuth = once((): Promise<AuthModule> => import('../features/auth/index.ts'));
const loadChannels = once((): Promise<ChannelsModule> => import('../features/channels/index.ts'));
const loadProjects = once((): Promise<ProjectsModule> => import('../features/projects/index.ts'));
const loadHistory = once((): Promise<HistoryModule> => import('../features/history/index.ts'));
const loadComments = once((): Promise<CommentsModule> => import('../features/comments/index.ts'));
const loadPdf = once((): Promise<PdfModule> => import('../features/pdf/index.ts'));
// The editor module is not routed: ProjectPage (WP3) imports it. It is listed so its exports are checked.
export const loadEditor = (): Promise<EditorModule> => import('../features/editor/index.ts');

let integrations: Promise<void> | null = null;
let integrationsDone = false;

/**
 * Registers the cross-feature editor integrations (send-to-channel, comments, compile shortcuts and
 * toolbar items) once, before the workspace mounts. It waits for the promise of registerPdfIntegrations()
 * (PdfModule): the PDF feature registers its editor extensions only once their CodeMirror has loaded, and
 * the first editor must already have them (Mod-Enter compiles from its first frame). A feature whose
 * registration throws or rejects is logged and skipped, so one broken integration does not take the editor
 * down.
 */
export function loadIntegrations(): Promise<void> {
  integrations ??= Promise.allSettled([
    loadChannels().then(m => m.registerChannelsIntegrations()),
    loadComments().then(m => m.registerCommentsIntegrations()),
    loadPdf().then(m => m.registerPdfIntegrations()),
  ]).then(results => {
    for (const r of results) if (r.status === 'rejected') console.error('[router] integration failed', r.reason);
    integrationsDone = true;
  });
  return integrations;
}

/** A page of a feature module: renders on the first frame once the module is here, else the fallback. */
function fromModule<M, P extends object>(loader: Loader<M>, pick: (m: M) => ComponentType<P>, fallback: ReactNode): ReadyLazy<P> {
  return readyLazy(() => loader().then(pick), {
    fallback,
    peek: () => {
      const m = loader.peek();
      return m === null ? null : pick(m);
    },
  });
}
const page = <M, P extends object>(loader: Loader<M>, pick: (m: M) => ComponentType<P>) => fromModule(loader, pick, <PageFallback />);
/** The middle column of the channel shell: the fallback fills the column, not the viewport. */
const middle = <M, P extends object>(loader: Loader<M>, pick: (m: M) => ComponentType<P>) => fromModule(loader, pick, <PageFallback inline />);

const LoginPage = page(loadAuth, m => m.LoginPage);
const InvitePage = page(loadAuth, m => m.InvitePage);
const SettingsPage = page(loadAuth, m => m.SettingsPage);
const AdminPage = page(loadAuth, m => m.AdminPage);
const HomePage = middle(loadChannels, m => m.HomePage);
const ChannelLayout = page(loadChannels, m => m.ChannelLayout);
const TopicPage = middle(loadChannels, m => m.TopicPage);
const ProjectChatPanel = page(loadChannels, m => m.ProjectChatPanel);
const QuickSwitcher = fromModule(loadChannels, m => m.QuickSwitcher, null);
const ProjectListPage = page(loadProjects, m => m.ProjectListPage);
const ProjectPage = readyLazy(async () => {
  // In parallel: the integrations, the page, and the editor the workspace mounts first (its own lazy
  // panels then find their chunk loaded). A failed editor import is the workspace's to report.
  const [, projects] = await Promise.all([loadIntegrations(), loadProjects(), loadEditor().catch(() => null)]);
  return projects.ProjectPage;
}, {
  fallback: <PageFallback />,
  peek: () => (integrationsDone ? (loadProjects.peek()?.ProjectPage ?? null) : null),
});
const HistoryPage = page(loadHistory, m => m.HistoryPage);

/**
 * Starts loading what the page at `pathname` needs and resolves when it is there, or after `budgetMs`,
 * whichever comes first (never rejects: a failed import is the page's error to show). main.tsx waits for
 * it next to the IndexedDB restore, so a warm load renders the page itself on the first frame.
 */
export function preloadRoute(pathname: string, budgetMs: number = QUERY_HYDRATE_BUDGET_MS): Promise<void> {
  return within(routeModules(pathname), budgetMs);
}

function routeModules(pathname: string): Promise<unknown> {
  if (pathname === '/login' || pathname.startsWith('/invite/')) return loadAuth();
  if (pathname === '/settings' || pathname === '/admin' || pathname.startsWith('/admin/')) return loadAuth();
  if (pathname === '/' || pathname.startsWith('/c/')) return loadChannels();
  if (pathname === '/projects') return loadProjects();
  const p = /^\/p\/[^/]+(\/[^/]+)?/.exec(pathname);
  if (p) {
    if (p[1] === '/history') return loadHistory();
    if (p[1] === '/chat') return loadChannels();
    return ProjectPage.preload();
  }
  return Promise.resolve();
}

// A production page starts its route's chunks while main.tsx is still reading IndexedDB (not in tests,
// whose feature modules are mocks, nor in dev, where every module is its own request anyway).
if (import.meta.env.PROD && typeof location !== 'undefined') void preloadRoute(location.pathname);

// ---------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------

/**
 * Public pages, then everything else behind the session gate. The gate also hosts the app-wide overlays
 * that features own (the ⌘K quick switcher, WP2): mounted once next to the routes, so they work on every
 * signed-in page; their failure only removes the overlay.
 */
export function AppRoutes() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Switch>
        <Route path="/login">
          <LoginPage />
        </Route>
        <Route path="/invite/:token">{p => <InvitePage token={p.token} />}</Route>
        <Route>
          <RequireAuth>
            <Suspense fallback={<PageFallback />}>
              <ProtectedRoutes />
            </Suspense>
            <ErrorBoundary fallback={null}>
              <Suspense fallback={null}>
                <QuickSwitcher />
              </Suspense>
            </ErrorBoundary>
          </RequireAuth>
        </Route>
      </Switch>
    </Suspense>
  );
}

function ProtectedRoutes() {
  return (
    <Switch>
      <Route path="/">{() => channelView(null, <HomePage />)}</Route>
      <Route path="/c/:channelRef/t/:topicId/m/:messageId">{p => topicView(p.channelRef, p.topicId, p.messageId)}</Route>
      <Route path="/c/:channelRef/t/:topicId">{p => topicView(p.channelRef, p.topicId, undefined)}</Route>
      <Route path="/c/:channelRef">{p => topicView(p.channelRef, undefined, undefined)}</Route>
      <Route path="/settings">
        <SettingsPage />
      </Route>
      <Route path="/admin/:section?">
        {p => {
          const section = parseAdminSection(p.section);
          return section ? <AdminPage section={section} /> : <NotFound />;
        }}
      </Route>
      <Route path="/projects">
        <ProjectListPage />
      </Route>
      <Route path="/p/:projectId/history/:sha?">
        {p => {
          const projectId = parseId(p.projectId);
          const sha = p.sha === undefined ? null : parseSha(p.sha);
          return projectId === null || (p.sha !== undefined && sha === null) ? <NotFound /> : <HistoryPage projectId={projectId} sha={sha} />;
        }}
      </Route>
      <Route path="/p/:projectId/chat">
        {p => {
          const projectId = parseId(p.projectId);
          return projectId === null ? <NotFound /> : <ProjectChatRoute projectId={projectId} />;
        }}
      </Route>
      <Route path="/p/:projectId">
        {p => {
          const projectId = parseId(p.projectId);
          return projectId === null ? <NotFound /> : <ProjectPage projectId={projectId} />;
        }}
      </Route>
      <Route>
        <NotFound />
      </Route>
    </Switch>
  );
}

/**
 * The channel shell with its middle column. Every channel route returns this same element shape, so
 * React keeps ChannelLayout (and the left column's state) mounted while the user moves between `/`,
 * channels, topics and messages; only the middle column changes, behind its own Suspense boundary.
 */
function channelView(channelId: number | null, middle: ReactNode) {
  return (
    <ChannelLayout channelId={channelId}>
      <Suspense fallback={<PageFallback inline />}>{middle}</Suspense>
    </ChannelLayout>
  );
}

function topicView(channelRef: string, topicParam: string | undefined, messageParam: string | undefined) {
  const ref = parseChannelRef(channelRef);
  const topicId = topicParam === undefined ? null : parseId(topicParam);
  const messageId = messageParam === undefined ? null : parseId(messageParam);
  if (!ref || (topicParam !== undefined && topicId === null) || (messageParam !== undefined && messageId === null)) {
    return <NotFound />;
  }
  return channelView(ref.channelId, <TopicPage channelId={ref.channelId} slug={ref.slug} topicId={topicId} messageId={messageId} />);
}

/**
 * `/p/:projectId/chat`: the discussion column in its own window (ProjectChatPanel variant="popout").
 * The panel needs the paper topic's id, which the URL does not carry, so it is looked up here.
 */
function ProjectChatRoute({ projectId }: { projectId: number }) {
  const q = useQuery({
    queryKey: qk.project(projectId),
    queryFn: async ({ signal }) => (await apiWith('GET /api/projects/:projectId', { projectId }, { signal })).project,
  });
  if (q.isPending) return <PageFallback />;
  if (q.isError) {
    if ((q.error as { status?: unknown }).status === 404) return <NotFound />;
    throw q.error;
  }
  return <ProjectChatPanel projectId={projectId} topicId={q.data.topicId} variant="popout" />;
}
