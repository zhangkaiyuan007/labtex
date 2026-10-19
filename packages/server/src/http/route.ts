// route(): the only way JSON endpoints are registered (ARCH §4.5).
//
//   route(app, 'POST /api/topics/:topicId/messages', { perm: { topic: 'post' } }, async ({ params, body, session }) => …)
//
// It owns everything that is the same for every endpoint, in this order:
//   1. path parameters (§4.1): ids must be positive integers, buildId / sha / token / word must match
//      their formats — otherwise 404 before any lookup;
//   2. authentication (401) unless perm.public;
//   3. the declared permission: admin (403), project action (404 without a role, 403 when the role is too
//      low), channel action (404 when unreadable, 403 otherwise), topic read/post (404 / 403);
//   4. the request body (JSON) or, for GET, the query string, validated by API_SCHEMAS[key] (422);
//   5. the handler, whose return type must be Api[K]['res']; it is sent as 200 JSON.
// Thrown HttpErrors become the §4.1 error body (http/errors.ts).
//
// The body is read with a byte cap (413), never buffered whole first.
//
// Every registration is recorded with its `perm`, which the table-driven permission tests
// (testing/permissions.ts) read back to check each route against the §4.3 matrices.
//
// route() serves exactly the Api table (@labtex/shared api.ts) and validates with API_SCHEMAS. Tests that need
// sample endpoints of their own (the guards, route()'s checks, the permission framework's self-test) declare a
// small table and register it with testRoutes(): same pipeline, but every key must live under /api/__test/, a
// prefix no Api key uses, so a sample can never take a path that a module registers.

import {
  API_SCHEMAS, HttpError, parsePathParams, routeParamNames, splitRoute,
} from '@labtex/shared';
import type { Api, ChannelAction, HttpMethod, PathParams, ProjectAction, ProjectRole } from '@labtex/shared';
import type { Context } from 'hono';
import type { z } from 'zod';
import type { Deps, SessionInfo } from '../contracts.ts';
import type { App, AppEnv } from './app.ts';
import { bodyTooLarge } from './body-limit.ts';

/**
 * What a route requires. `{}` = any signed-in user (finer checks, e.g. "author only", stay in the handler).
 * project — needs :projectId, :fileId or :threadId in the path (the project is looked up from the file or
 *           thread); channel — needs :channelId or :topicId; topic — needs :topicId (§4.3 topicAccess).
 * `topic` is a WP0 addition to the §4.5 shape, for the paper-topic rule that the channel matrix alone
 * cannot express.
 */
export interface Perm {
  project?: ProjectAction;
  channel?: ChannelAction;
  topic?: 'read' | 'post';
  admin?: true;
  public?: true;
}

/**
 * A table of JSON endpoints: route key → request and response types. `Api` is the only table in production;
 * tests declare their own for testRoutes().
 */
export type RouteTable<A> = { [K in keyof A]: { req: unknown; res: unknown } };
/** One zod validator per key of a table (API_SCHEMAS for Api). */
export type RouteSchemas<A extends RouteTable<A>> = { [K in keyof A]: z.ZodType<A[K]['req']> };

/** One registration. `key` is an Api key, or a test route's key on a test server. */
export interface RouteEntry { key: string; perm: Perm }

export interface RouteContext<K extends keyof A & string, S extends SessionInfo | null = SessionInfo, A extends RouteTable<A> = Api> {
  readonly key: K;
  readonly params: PathParams<K>;
  readonly body: A[K]['req'];
  /** The caller's session; null only on public routes. */
  readonly session: S;
  /** Resolved and checked when perm.project is set (also for :fileId / :threadId routes). */
  readonly projectId: number | null;
  readonly projectRole: ProjectRole | null;
  /** Resolved and checked when perm.channel is set. */
  readonly channelId: number | null;
  readonly deps: Deps;
  /** The Hono context, for headers and cookies. */
  readonly c: Context<AppEnv>;
}

type Result<R> = R | Promise<R>;

export interface RouteOptions<Req, P extends Perm = Perm> {
  perm: P;
  /** Defaults to the table's schema (API_SCHEMAS[key]); override only to tighten it. */
  schema?: z.ZodType<Req>;
}

/**
 * Registers one endpoint of table `A`. A public route's handler sees `session: SessionInfo | null`; every
 * other handler sees a session (route() has answered 401 before it runs).
 */
export interface RouteFn<A extends RouteTable<A>> {
  <K extends keyof A & string>(app: App, key: K, opts: RouteOptions<A[K]['req'], Perm & { public: true }>,
    handler: (ctx: RouteContext<K, SessionInfo | null, A>) => Result<A[K]['res']>): void;
  <K extends keyof A & string>(app: App, key: K, opts: RouteOptions<A[K]['req'], Omit<Perm, 'public'>>,
    handler: (ctx: RouteContext<K, SessionInfo, A>) => Result<A[K]['res']>): void;
}

const registries = new WeakMap<object, RouteEntry[]>();

/** Every route registered on `app` through route() or testRoutes(), in registration order. */
export function registeredRoutes(app: App): readonly RouteEntry[] {
  return registries.get(app) ?? [];
}

/** What register() needs of a handler once RouteFn's overloads have checked it at the call site. */
type AnyHandler = (ctx: RouteContext<string, SessionInfo | null, Record<string, { req: unknown; res: unknown }>>) => unknown;

/** route() for the endpoints of `A`, validated with `schemas`. */
function routesFor<A extends RouteTable<A>>(schemas: RouteSchemas<A>): RouteFn<A> {
  const validators: Record<string, z.ZodType> = schemas;
  const fn = (app: App, key: string, opts: RouteOptions<unknown>, handler: AnyHandler): void =>
    register(app, key, opts.perm, opts.schema ?? validators[key]!, handler);
  return fn as RouteFn<A>;
}

/** The production route(): the Api table, validated with API_SCHEMAS. */
export const route: RouteFn<Api> = routesFor<Api>(API_SCHEMAS);

/** Where test routes live: no Api key starts with it. */
export const TEST_ROUTE_PREFIX = '/api/__test/';
/** A test route's key, e.g. 'POST /api/__test/things'. */
export type TestRouteKey = `${HttpMethod} /api/__test/${string}`;
/** A test table: like RouteTable, but every key must be a TestRouteKey. */
export type TestRouteTable<A> = { [K in keyof A]: K extends TestRouteKey ? { req: unknown; res: unknown } : never };

/**
 * Test-only: route() for a table of sample endpoints declared by a test, with the same pipeline (path
 * parameters, 401, perm, zod, handler, registry). Keys outside TEST_ROUTE_PREFIX are refused, by the type
 * and again at run time, so a sample can never shadow or clash with a module's route.
 */
export function testRoutes<A extends RouteTable<A> & TestRouteTable<A>>(schemas: RouteSchemas<A>): RouteFn<A> {
  for (const key of Object.keys(schemas)) {
    if (!splitRoute(key).path.startsWith(TEST_ROUTE_PREFIX)) {
      throw new Error(`test route ${key} must live under ${TEST_ROUTE_PREFIX}`);
    }
  }
  return routesFor(schemas);
}

function register(app: App, key: string, perm: Perm, schema: z.ZodType, handler: AnyHandler): void {
  const { method, path } = splitRoute(key);
  const names = new Set(routeParamNames(key));
  checkPermShape(key, perm, names);

  const list = registries.get(app) ?? [];
  if (list.some(r => r.key === key)) throw new Error(`route ${key} registered twice`);
  list.push({ key, perm });
  registries.set(app, list);

  app.on(method, path, async c => {
    const deps = c.get('deps');
    const params = parsePathParams(key, c.req.param() as Record<string, string>);
    if (!params) throw new HttpError('not_found', '不存在');
    const raw = params as Record<string, string | number>;

    const session = c.get('session');
    if (!perm.public && !session) throw new HttpError('unauthenticated', '请先登录');
    const userId = session?.userId ?? 0;
    if (perm.admin && session?.user.siteRole !== 'admin') throw new HttpError('forbidden', '需要管理员权限');

    let projectId: number | null = null;
    let projectRole: ProjectRole | null = null;
    let channelId: number | null = null;
    if (perm.project) {
      projectId = resolveProjectId(deps, raw);
      if (projectId === null) throw new HttpError('not_found', '论文不存在');
      projectRole = deps.access.requireProject(userId, projectId, perm.project);
    }
    if (perm.channel) {
      const ch = resolveChannel(deps, raw);
      if (!ch) throw new HttpError('not_found', '频道不存在');
      channelId = ch.channelId;
      deps.access.requireChannel(userId, ch.channelId, perm.channel, { ownTopic: ch.topicCreatedBy === userId });
    }
    if (perm.topic) {
      const t = deps.access.topicAccess(userId, raw.topicId as number);
      if (!t.canRead) throw new HttpError('not_found', '话题不存在');
      if (perm.topic === 'post' && !t.canPost) throw new HttpError('forbidden', '没有在这个话题发言的权限');
    }

    const parsed = schema.safeParse(await readInput(c, method, deps));
    if (!parsed.success) throw new HttpError('invalid', '请求参数不合法', parsed.error.issues);

    // Non-public routes have thrown 401 above, so their handlers always see a session.
    const res = await handler({ key, params, body: parsed.data, session, projectId, projectRole, channelId, deps, c });
    if (res === undefined) throw new Error(`route ${key} returned undefined`);
    return c.json(res as object, 200, { 'Cache-Control': 'no-store' });
  });
}

function checkPermShape(key: string, perm: Perm, names: Set<string>): void {
  if (perm.public && (perm.admin || perm.project || perm.channel || perm.topic)) {
    throw new Error(`route ${key}: a public route cannot also require a role`);
  }
  if (perm.project && !names.has('projectId') && !names.has('fileId') && !names.has('threadId')) {
    throw new Error(`route ${key}: perm.project needs :projectId, :fileId or :threadId in the path`);
  }
  if (perm.channel && !names.has('channelId') && !names.has('topicId')) {
    throw new Error(`route ${key}: perm.channel needs :channelId or :topicId in the path`);
  }
  if (perm.topic && !names.has('topicId')) {
    throw new Error(`route ${key}: perm.topic needs :topicId in the path`);
  }
}

function resolveProjectId(deps: Deps, p: Record<string, string | number>): number | null {
  if (typeof p.projectId === 'number') return p.projectId;
  if (typeof p.fileId === 'number') {
    return deps.db.get<{ project_id: number }>(`SELECT project_id FROM files WHERE id = ?`, p.fileId)?.project_id ?? null;
  }
  if (typeof p.threadId === 'number') {
    return deps.db.get<{ project_id: number }>(`SELECT project_id FROM comment_threads WHERE id = ?`, p.threadId)?.project_id ?? null;
  }
  return null;
}

function resolveChannel(deps: Deps, p: Record<string, string | number>): { channelId: number; topicCreatedBy: number | null } | null {
  if (typeof p.channelId === 'number') return { channelId: p.channelId, topicCreatedBy: null };
  if (typeof p.topicId === 'number') {
    const t = deps.db.get<{ channel_id: number; created_by: number | null }>(
      `SELECT channel_id, created_by FROM topics WHERE id = ?`, p.topicId);
    return t ? { channelId: t.channel_id, topicCreatedBy: t.created_by } : null;
  }
  return null;
}

const MIB = 1024 * 1024;

/**
 * GET: the query string. Otherwise: multipart → FormData, JSON → parsed value, empty body → {}.
 * Bodies larger than the admin's limits are refused with 413: JSON up to maxTextFileMb + 1 MiB (a text
 * file is the largest JSON body), multipart up to maxUploadMb + 1 MiB — and never more than the startup
 * config's http.maxBodyBytes, which createApp's bodyLimit enforces for every request. A Content-Length
 * over the limit is refused before anything is read; the body itself is counted while it streams in, so a
 * chunked upload (no Content-Length) or a lying header cannot make the server buffer more than the limit.
 */
async function readInput(c: Context<AppEnv>, method: string, deps: Deps): Promise<unknown> {
  if (method === 'GET') return c.req.query();
  const type = c.req.header('Content-Type') ?? '';
  const length = Number(c.req.header('Content-Length') ?? NaN);
  const limits = deps.settings.get().limits;
  const globalMax = deps.config.http.maxBodyBytes;

  if (type.startsWith('multipart/form-data')) {
    const own = (limits.maxUploadMb + 1) * MIB;
    const max = Math.min(own, globalMax);
    const tooLarge = () => (own <= globalMax
      ? bodyTooLarge(limits.maxUploadMb * MIB, `上传超过 ${limits.maxUploadMb} MB 的上限`)
      : bodyTooLarge(globalMax));
    if (length > max) throw tooLarge();
    const bytes = await readBodyCapped(c.req.raw, max, tooLarge);
    try {
      return await new Response(bytes, { headers: { 'Content-Type': type } }).formData();
    } catch {
      throw new HttpError('invalid', '请求体不是合法的 multipart/form-data');
    }
  }
  const max = Math.min((limits.maxTextFileMb + 1) * MIB, globalMax);
  const tooLarge = () => bodyTooLarge(max);
  if (length > max) throw tooLarge();
  const text = new TextDecoder().decode(await readBodyCapped(c.req.raw, max, tooLarge));
  if (text.trim() === '') return {};
  if (type !== '' && !/[/+]json\b/i.test(type)) throw new HttpError('invalid', '请求体必须是 JSON');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError('invalid', '请求体不是合法的 JSON');
  }
}

/**
 * Reads a request body into memory, failing with `tooLarge()` as soon as more than `max` bytes have
 * arrived (the rest is not read; the HTTP server drains or drops it).
 */
export async function readBodyCapped(req: Request, max: number, tooLarge: () => Error): Promise<Uint8Array<ArrayBuffer>> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}
