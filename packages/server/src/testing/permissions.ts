// Table-driven permission tests for routes (ARCH §9.2). WP0 provides the framework; every WP lists its own
// routes in its own test file:
//
//   describeProjectRoutes('WP4 compile routes', [
//     { route: 'POST /api/projects/:projectId/compile/stop', params: fx => ({ projectId: fx.project.id }) },
//     { route: 'GET /api/projects/:projectId/builds', params: fx => ({ projectId: fx.project.id }), body: () => ({}) },
//   ]);
//
// For each case the route is called once per identity — the four project roles, a non-member, a guest
// and a site admin (projects); or the six identities of the channel matrix (channels) — and the status is
// compared with what the route's declared `perm` (route(), http/route.ts) and the §4.3 matrices say:
// 2xx when allowed, 403 when the caller may see the resource but not do this, 404 when the caller may
// not know it exists. A case can override single cells with `expect` when its handler has extra rules.
//
// Cases are typed by a route table, Api by default; the framework's self-test (permissions.test.ts) passes its
// own table of test routes (testRoutes(), http/route.ts) as the type argument.

import {
  can, canChannel, CHANNEL_IDENTITIES, splitRoute, fillPath, topicAccessFor,
} from '@labtex/shared';
import type {
  Api, Channel, ChannelIdentity, PathParams, ProjectAction, ProjectDetail, ProjectRole,
} from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { registeredRoutes, type Perm, type RouteTable } from '../http/route.ts';
import { insertTopic } from './factories.ts';
import { startTestServer, type StartTestServerOptions, type TestServer, type TestUser } from './server.ts';

export type Outcome = 'ok' | 403 | 404;

// =====================================================================================================
// Project fixture
// =====================================================================================================

export const PROJECT_IDENTITIES = ['owner', 'editor', 'commenter', 'viewer', 'nonmember', 'guest', 'admin'] as const;
export type ProjectIdentity = (typeof PROJECT_IDENTITIES)[number];

/**
 * The effective role of each identity in projectFixture(): explicit roles for the four, nothing for the
 * non-member and for the guest (who IS a member of the project's channel — a non-guest there would derive
 * 'editor', a guest derives nothing, §4.3), owner for the site admin.
 */
export const FIXTURE_PROJECT_ROLE: Readonly<Record<ProjectIdentity, ProjectRole | null>> = {
  owner: 'owner', editor: 'editor', commenter: 'commenter', viewer: 'viewer', nonmember: null, guest: null, admin: 'owner',
};

/** The column of the channel matrix each project identity falls in, for the project's private channel. */
const PROJECT_FIXTURE_CHANNEL_IDENTITY: Readonly<Record<ProjectIdentity, ChannelIdentity>> = {
  owner: 'channel-admin', editor: 'nonmember-private', commenter: 'nonmember-private', viewer: 'nonmember-private',
  nonmember: 'nonmember-private', guest: 'member', admin: 'site-admin',
};

export interface ProjectFixture {
  server: TestServer;
  channel: Channel;                 // private; members: owner (admin) and guest
  project: ProjectDetail;           // channel_role 'editor'; files main.tex, refs.bib
  users: Record<ProjectIdentity, TestUser>;
  mainFileId: number;
  archived: boolean;
}

export async function projectFixture(s: TestServer, opts: { archived?: boolean } = {}): Promise<ProjectFixture> {
  const owner = await s.createUser();
  const channel = await s.createChannel(owner, { visibility: 'private' });
  const project = await s.createProject(owner, {
    channelId: channel.id,
    files: { 'main.tex': '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n', 'refs.bib': '' },
  });
  const users = {
    owner,
    editor: await s.createUser(),
    commenter: await s.createUser(),
    viewer: await s.createUser(),
    nonmember: await s.createUser(),
    guest: await s.createUser({ siteRole: 'guest' }),
    admin: await s.createUser({ siteRole: 'admin' }),
  } satisfies Record<ProjectIdentity, TestUser>;
  s.addProjectMember(project.id, users.editor, 'editor');
  s.addProjectMember(project.id, users.commenter, 'commenter');
  s.addProjectMember(project.id, users.viewer, 'viewer');
  s.addChannelMember(channel.id, users.guest, 'member');
  if (opts.archived) {
    s.deps.db.run(`UPDATE projects SET archived_at = ? WHERE id = ?`, Date.now(), project.id);
    s.deps.access.invalidate({ projectId: project.id });
  }
  const main = project.files.find(f => f.path === 'main.tex')!;
  return { server: s, channel, project, users, mainFileId: main.id, archived: opts.archived === true };
}

/** What `action` should produce for `who` in projectFixture() under the server's current settings. */
export function expectedProjectOutcome(s: TestServer, who: ProjectIdentity, action: ProjectAction, archived: boolean): Outcome {
  const role = FIXTURE_PROJECT_ROLE[who];
  if (role === null) return 404;
  const settings = s.deps.settings.get();
  return can(role, action, {
    archived, editorsCanInvite: settings.limits.editorsCanInvite, allowFullShellEscape: settings.compile.allowFullShellEscape,
  }) ? 'ok' : 403;
}

// =====================================================================================================
// Channel fixture
// =====================================================================================================

export interface ChannelFixture {
  server: TestServer;
  publicChannel: Channel;
  privateChannel: Channel;
  /** The caller for each identity. */
  users: Record<ChannelIdentity, TestUser>;
  /** The channel each identity is tested against (private only for 'nonmember-private'). */
  channelFor: Record<ChannelIdentity, Channel>;
  /** A discussion topic in channelFor[identity], created by the channel admin (so nobody else "owns" it). */
  topicFor: Record<ChannelIdentity, number>;
}

export async function channelFixture(s: TestServer): Promise<ChannelFixture> {
  const chAdmin = await s.createUser();
  const publicChannel = await s.createChannel(chAdmin, { visibility: 'public' });
  const privateChannel = await s.createChannel(chAdmin, { visibility: 'private' });
  const member = await s.createUser();
  s.addChannelMember(publicChannel.id, member, 'member');
  const users: Record<ChannelIdentity, TestUser> = {
    'nonmember-public': await s.createUser(),
    'nonmember-private': await s.createUser(),
    'guest-nonmember': await s.createUser({ siteRole: 'guest' }),
    member,
    'channel-admin': chAdmin,
    'site-admin': await s.createUser({ siteRole: 'admin' }),
  };
  const channelFor = Object.fromEntries(CHANNEL_IDENTITIES.map(i =>
    [i, i === 'nonmember-private' ? privateChannel : publicChannel])) as Record<ChannelIdentity, Channel>;
  const publicTopic = insertTopic(s.deps.db, publicChannel.id, chAdmin.id);
  const privateTopic = insertTopic(s.deps.db, privateChannel.id, chAdmin.id);
  const topicFor = Object.fromEntries(CHANNEL_IDENTITIES.map(i =>
    [i, i === 'nonmember-private' ? privateTopic : publicTopic])) as Record<ChannelIdentity, number>;
  return { server: s, publicChannel, privateChannel, users, channelFor, topicFor };
}

// =====================================================================================================
// Expectations from a route's declared perm
// =====================================================================================================

/** The perm a route was registered with (throws when it is not registered on this server). */
export function permOf(s: TestServer, route: string): Perm {
  const entry = registeredRoutes(s.core.app).find(r => r.key === route);
  if (!entry) throw new Error(`route ${route} is not registered (did the module mount it with route()?)`);
  return entry.perm;
}

/** A route's outcome for a channel-matrix identity; topics here are discussion topics (channel rules only). */
function fromChannelIdentity(identity: ChannelIdentity, perm: Perm, ownTopic: boolean): Outcome {
  if (perm.admin && identity !== 'site-admin') return 403;
  if (perm.channel) {
    if (!canChannel(identity, 'channel.read')) return 404;
    if (!canChannel(identity, perm.channel, { ownTopic })) return 403;
  }
  if (perm.topic) {
    const t = topicAccessFor('discussion',
      { canRead: canChannel(identity, 'channel.read'), canPost: canChannel(identity, 'message.post') }, null);
    if (!t.canRead) return 404;
    if (perm.topic === 'post' && !t.canPost) return 403;
  }
  return 'ok';
}

/** Expected outcome of a route with `perm` for `who` in a project fixture (project and paper-topic routes). */
export function expectedForProjectFixture(fx: ProjectFixture, who: ProjectIdentity, perm: Perm): Outcome {
  if (perm.public) return 'ok';
  if (perm.admin && who !== 'admin') return 403;
  if (perm.project) {
    const r = expectedProjectOutcome(fx.server, who, perm.project, fx.archived);
    if (r !== 'ok') return r;
  }
  if (perm.channel || perm.topic) {
    // Paper-topic routes: the project's channel decides, plus the §4.3 project-role path for topics.
    const identity = PROJECT_FIXTURE_CHANNEL_IDENTITY[who];
    const role = FIXTURE_PROJECT_ROLE[who];
    if (perm.channel) {
      const r = fromChannelIdentity(identity, { channel: perm.channel }, false);
      if (r !== 'ok') return r;
    }
    if (perm.topic) {
      const ch = { canRead: canChannel(identity, 'channel.read'), canPost: canChannel(identity, 'message.post') };
      const t = topicAccessFor('paper', ch, role);
      if (!t.canRead) return 404;
      if (perm.topic === 'post' && !t.canPost) return 403;
    }
  }
  return 'ok';
}

/** Expected outcome of a route with `perm` for `identity` in a channel fixture (discussion topics). */
export function expectedForChannelFixture(identity: ChannelIdentity, perm: Perm): Outcome {
  if (perm.public) return 'ok';
  return fromChannelIdentity(identity, perm, false);
}

// =====================================================================================================
// Running cases
// =====================================================================================================

/** Route keys of table `A`. */
type KeyOf<A> = keyof A & string;

export interface ProjectRouteCase<K extends KeyOf<A>, A extends RouteTable<A> = Api> {
  route: K;
  params(fx: ProjectFixture, who: ProjectIdentity): PathParams<K>;
  /** Request body (query object for GET). Default {}. */
  body?(fx: ProjectFixture, who: ProjectIdentity): A[K]['req'];
  /** Cells that differ from what `perm` implies (handler-level rules). */
  expect?: Partial<Record<ProjectIdentity, Outcome>>;
  /** The call changes state: build a fresh fixture for every identity. */
  mutates?: boolean;
  /** Run against an archived project (§4.3 归档只读). */
  archived?: boolean;
}

export interface ChannelRouteCase<K extends KeyOf<A>, A extends RouteTable<A> = Api> {
  route: K;
  params(fx: ChannelFixture, who: ChannelIdentity): PathParams<K>;
  body?(fx: ChannelFixture, who: ChannelIdentity): A[K]['req'];
  expect?: Partial<Record<ChannelIdentity, Outcome>>;
  mutates?: boolean;
}

/** A case for any route of `A`: the union over its keys, so `params` and `body` are checked per route. */
export type AnyProjectRouteCase<A extends RouteTable<A> = Api> = { [K in KeyOf<A>]: ProjectRouteCase<K, A> }[KeyOf<A>];
export type AnyChannelRouteCase<A extends RouteTable<A> = Api> = { [K in KeyOf<A>]: ChannelRouteCase<K, A> }[KeyOf<A>];

/** The shape the runner works with once a case's route-specific types have been checked at the call site. */
interface LooseCase<F, W extends string> {
  route: string;
  params(fx: F, who: W): Record<string, string | number>;
  body?(fx: F, who: W): unknown;
  expect?: Partial<Record<W, Outcome>>;
  mutates?: boolean;
  archived?: boolean;
}

export interface Mismatch { route: string; who: string; expected: Outcome; status: number; body: string }

function outcomeOf(status: number): Outcome | number {
  if (status >= 200 && status < 300) return 'ok';
  return status;
}

async function call(u: TestUser, route: string, params: Record<string, string | number>, body: unknown): Promise<Response> {
  const { method } = splitRoute(route);
  let path = fillPath(route, params);
  const init: RequestInit = { method };
  if (method === 'GET') {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) if (v !== undefined && v !== null) q.set(k, String(v));
    if ([...q].length > 0) path += `?${q}`;
  } else if (body instanceof FormData) {
    init.body = body;
  } else {
    init.body = JSON.stringify(body ?? {});
    init.headers = { 'Content-Type': 'application/json' };
  }
  return u.fetch(path, init);
}

/** Calls every case as every project identity; returns the cells that did not match. */
export async function checkProjectRoutes<A extends RouteTable<A> = Api>(
  s: TestServer, cases: readonly NoInfer<AnyProjectRouteCase<A>>[]): Promise<Mismatch[]> {
  const out: Mismatch[] = [];
  const shared = new Map<boolean, ProjectFixture>();
  for (const c of cases as unknown as readonly LooseCase<ProjectFixture, ProjectIdentity>[]) {
    const perm = permOf(s, c.route);
    for (const who of PROJECT_IDENTITIES) {
      const archived = c.archived === true;
      let fx = c.mutates ? undefined : shared.get(archived);
      if (!fx) {
        fx = await projectFixture(s, { archived });
        if (!c.mutates) shared.set(archived, fx);
      }
      const expected = c.expect?.[who] ?? expectedForProjectFixture(fx, who, perm);
      const res = await call(fx.users[who], c.route, c.params(fx, who), c.body?.(fx, who) ?? {});
      if (outcomeOf(res.status) !== expected) {
        out.push({ route: c.route, who, expected, status: res.status, body: (await res.text()).slice(0, 300) });
      } else {
        await res.body?.cancel();
      }
    }
  }
  return out;
}

/** Calls every case as every channel identity; returns the cells that did not match. */
export async function checkChannelRoutes<A extends RouteTable<A> = Api>(
  s: TestServer, cases: readonly NoInfer<AnyChannelRouteCase<A>>[]): Promise<Mismatch[]> {
  const out: Mismatch[] = [];
  let shared: ChannelFixture | undefined;
  for (const c of cases as unknown as readonly LooseCase<ChannelFixture, ChannelIdentity>[]) {
    const perm = permOf(s, c.route);
    for (const who of CHANNEL_IDENTITIES) {
      let fx = c.mutates ? undefined : shared;
      if (!fx) {
        fx = await channelFixture(s);
        if (!c.mutates) shared = fx;
      }
      const expected = c.expect?.[who] ?? expectedForChannelFixture(who, perm);
      const res = await call(fx.users[who], c.route, c.params(fx, who), c.body?.(fx, who) ?? {});
      if (outcomeOf(res.status) !== expected) {
        out.push({ route: c.route, who, expected, status: res.status, body: (await res.text()).slice(0, 300) });
      } else {
        await res.body?.cancel();
      }
    }
  }
  return out;
}

/** vitest wrapper: one test per case against one shared server. */
export function describeProjectRoutes<A extends RouteTable<A> = Api>(
  title: string, cases: readonly NoInfer<AnyProjectRouteCase<A>>[], opts: StartTestServerOptions = {}): void {
  describeRoutes(title, cases, opts, (s, c) => checkProjectRoutes<A>(s, [c]));
}

/** vitest wrapper: one test per case against one shared server. */
export function describeChannelRoutes<A extends RouteTable<A> = Api>(
  title: string, cases: readonly NoInfer<AnyChannelRouteCase<A>>[], opts: StartTestServerOptions = {}): void {
  describeRoutes(title, cases, opts, (s, c) => checkChannelRoutes<A>(s, [c]));
}

function describeRoutes<C extends { route: string }>(title: string, cases: readonly C[], opts: StartTestServerOptions,
                                                       check: (s: TestServer, c: C) => Promise<Mismatch[]>): void {
  describe(title, () => {
    let s: TestServer;
    beforeAll(async () => {
      s = await startTestServer(opts);
    });
    afterAll(async () => {
      await s?.close();
    });
    for (const c of cases) {
      test(c.route, async () => {
        expect(await check(s, c)).toEqual([]);
      });
    }
  });
}

/** Registered routes that no case covers (for a module's "every route is in the table" assertion). */
export function uncoveredRoutes(s: TestServer, covered: readonly string[], prefix?: string): string[] {
  const set = new Set(covered);
  return registeredRoutes(s.core.app)
    .map(r => r.key)
    .filter(k => !set.has(k) && (prefix === undefined || splitRoute(k).path.startsWith(prefix)));
}

