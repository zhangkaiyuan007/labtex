// Test helpers of the auth feature (not a test file itself): a fake server behind global fetch that routes
// `METHOD /path` (with :params) to handlers and records every request, and a render helper with a fresh
// QueryClient, a memory router and the Toaster.

import type { Me, PublicSettings, UserSummary } from '@labtex/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { resetSessionForTests, useSession } from '../../app/stores/session.ts';
import { me as meFixture, publicSettings } from '../../app/testing/fixtures.ts';
import { clearToasts, Toaster } from '../../app/ui/index.ts';

export interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

export interface FakeRequest {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
}

/** A handler's answer: a JSON body (200), or [status, body]. */
export type FakeAnswer = object | string | number | boolean | null;
export type FakeHandler = (req: FakeRequest) => FakeAnswer | Promise<FakeAnswer>;

export interface FakeServer {
  calls: Recorded[];
  /** The calls of one route pattern, e.g. 'PATCH /api/me'. */
  callsTo(pattern: string): Recorded[];
  on(pattern: string, handler: FakeHandler | FakeAnswer): void;
}

function compile(pattern: string): { method: string; re: RegExp; names: string[] } {
  const [method, path] = pattern.split(' ') as [string, string];
  const names: string[] = [];
  const re = new RegExp(`^${path.replace(/:[a-zA-Z]+/g, m => {
    names.push(m.slice(1));
    return '([^/]+)';
  })}$`);
  return { method, re, names };
}

export const apiError = (status: number, code: string, message: string, details?: unknown): [number, unknown] =>
  [status, { error: { code, message, ...(details === undefined ? {} : { details }) } }];

export function fakeServer(routes: Record<string, FakeHandler | FakeAnswer> = {}): FakeServer {
  const table = new Map<string, { m: ReturnType<typeof compile>; h: FakeHandler | FakeAnswer }>();
  const calls: Recorded[] = [];
  const on = (pattern: string, h: FakeHandler | FakeAnswer) => table.set(pattern, { m: compile(pattern), h });
  for (const [k, v] of Object.entries(routes)) on(k, v);

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://localhost');
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, path: u.pathname, query: u.searchParams, body });
    for (const { m, h } of [...table.values()].reverse()) {
      if (m.method !== method) continue;
      const match = m.re.exec(u.pathname);
      if (!match) continue;
      const params = Object.fromEntries(m.names.map((n, i) => [n, decodeURIComponent(match[i + 1]!)]));
      const answer = typeof h === 'function' ? await (h as FakeHandler)({ params, query: u.searchParams, body }) : h;
      const [status, payload] = Array.isArray(answer) && answer.length === 2 && typeof answer[0] === 'number'
        ? (answer as [number, unknown]) : [200, answer];
      return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: { code: 'not_found', message: `no fake route for ${method} ${u.pathname}` } }), { status: 404 });
  }));

  return {
    calls,
    callsTo: pattern => {
      const m = compile(pattern);
      return calls.filter(c => c.method === m.method && m.re.test(c.path));
    },
    on,
  };
}

/** A signed-in, server-confirmed session in the store. */
export function signIn(user: Partial<Me> = {}, settings: PublicSettings = publicSettings(), users: UserSummary[] = []): Me {
  const me = meFixture(user.id ?? 1, user.displayName ?? 'Alice', user);
  useSession.getState().setAuthenticated(me, settings, 1);
  if (users.length > 0) useSession.getState().setUsers([...users]);
  return me;
}

/**
 * afterEach of the auth tests: unmount first, so that resetting the session cannot make a still-mounted page
 * refetch through the real fetch; then the toasts, the session store and the fetch stub.
 */
export function teardown(): void {
  cleanup();
  act(() => clearToasts());
  resetSessionForTests();
  vi.unstubAllGlobals();
}

/** Waits for a toast: the Toaster also writes the text into its live region, so the text appears twice. */
export async function findToast(text: string | RegExp): Promise<void> {
  await screen.findAllByText(text);
}

export function renderWithApp(ui: ReactElement, opts: { path?: string; client?: QueryClient } = {}) {
  const qc = opts.client ?? new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
  const loc = memoryLocation({ path: opts.path ?? '/', record: true });
  const result = render(
    <QueryClientProvider client={qc}>
      <Router hook={loc.hook} searchHook={loc.searchHook}>{ui}</Router>
      <Toaster />
    </QueryClientProvider>,
  );
  return { ...result, qc, loc };
}
