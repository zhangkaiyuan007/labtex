// Test helpers of the auth module (not a test file itself). A real core (startTestServer, port 0) whose other
// business modules are WP0's fakes, so these tests exercise WP1 alone and record its calls into WP2/WP3:
// FakeProjects.addMemberCalls, FakeChannels.calls, FakeCollabAdmin.disconnected*.

import { CSRF_HEADER, SESSION_COOKIE } from '@labtex/shared';
import type { Api, CreateInvite } from '@labtex/shared';
import { fakeServices, type FakeServices } from '../testing/fakes.ts';
import { startTestServer, type StartTestServerOptions, type TestServer, type TestUser } from '../testing/server.ts';
import { authCoreFor, type AuthCore } from './service.ts';

export interface AuthTestServer {
  s: TestServer;
  fakes: FakeServices;
  core: AuthCore;
  close(): Promise<void>;
}

/** startTestServer with every module but auth replaced by its fake. */
export async function startAuthTestServer(opts: StartTestServerOptions = {}): Promise<AuthTestServer> {
  const fakes = fakeServices();
  const { auth: _fakeAuth, ...overrides } = fakes.overrides;
  const s = await startTestServer({ ...opts, overrides: { ...overrides, ...opts.overrides } });
  return { s, fakes, core: authCoreFor(s.deps), close: () => s.close() };
}

/** A request without a session cookie (but with the CSRF header a browser page would send). */
export function anonFetch(s: TestServer, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has(CSRF_HEADER)) headers.set(CSRF_HEADER, '1');
  if (init.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return fetch(s.url + path, { ...init, headers });
}

/** POST a JSON body anonymously (or with `cookie`). */
export function postJson(s: TestServer, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return anonFetch(s, path, { method: 'POST', body: JSON.stringify(body), headers });
}

export function login(s: TestServer, username: string, password: string, headers: Record<string, string> = {}): Promise<Response> {
  return postJson(s, '/api/auth/login', { username, password }, headers);
}

/** The labtex_sid value a response sets, or null. */
export function sessionTokenOf(res: Response): string | null {
  for (const v of res.headers.getSetCookie()) {
    const m = new RegExp(`^${SESSION_COOKIE}=([^;]*)`).exec(v);
    if (m) return m[1] || null;
  }
  return null;
}

/** GET with a raw cookie value. */
export function fetchWithCookie(s: TestServer, path: string, token: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Cookie', `${SESSION_COOKIE}=${token}`);
  headers.set(CSRF_HEADER, '1');
  if (init.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return fetch(s.url + path, { ...init, headers });
}

export async function errorOf(res: Response): Promise<{ status: number; code: string; message: string; details: unknown }> {
  const body = (await res.json()) as { error: { code: string; message: string; details?: unknown } };
  return { status: res.status, code: body.error.code, message: body.error.message, details: body.error.details };
}

/** Creates an invite through the API as `u`; returns the view, the URL and the bare token. */
export async function createInviteAs(u: TestUser, body: CreateInvite): Promise<Api['POST /api/invites']['res'] & { token: string }> {
  const r = await u.api('POST /api/invites', {}, body);
  return { ...r, token: r.url.slice(r.url.lastIndexOf('/') + 1) };
}

export const VALID_PASSWORD = 'correct horse battery';
