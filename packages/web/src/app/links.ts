// URLs of the route table (ARCH §8.1, DESIGN §1.3): builders for links and parsers for the router.
// Build every in-app URL with these, so a route change happens in one place.

import { GIT_SHA_RE, parsePathParam } from '@labtex/shared';
import { navigate as browserNavigate } from 'wouter/use-browser-location';
import type { AdminSection } from './contracts.ts';
import { ADMIN_SECTIONS } from './contracts.ts';

/** Query parameters of `/p/:projectId` (§8.1). */
export interface ProjectQuery {
  quote?: number;      // open the quote anchor of this message
  thread?: number;     // open this comment thread
  file?: number;       // fallback when an anchor no longer resolves, and log jumps
  line?: number;
  follow?: number;     // follow this user
  logs?: 1;            // open the compile log panel (the compile-failure card's [查看日志])
}

const PROJECT_QUERY_KEYS = ['quote', 'thread', 'file', 'line', 'follow', 'logs'] as const;
/** The keys whose value is an id; `logs` is a flag and only counts as `logs=1`. */
const PROJECT_ID_KEYS = ['quote', 'thread', 'file', 'line', 'follow'] as const;

/**
 * `<channelId>-<slug>`; the slug is only a hint for humans and is left out when it is not plain ASCII
 * (an encoded Chinese name would only make the link long, DESIGN §1.3).
 */
export function channelRef(channelId: number, slug?: string | null): string {
  return slug && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(slug) ? `${channelId}-${slug}` : String(channelId);
}

/** Only the leading digits count (§8.1); null when there are none or they are not a valid id. */
export function parseChannelRef(ref: string): { channelId: number; slug: string | null } | null {
  const m = /^(\d+)(?:-(.*))?$/.exec(ref);
  if (!m) return null;
  const channelId = parseId(m[1]!);
  if (channelId === null) return null;
  return { channelId, slug: m[2] ? m[2] : null };
}

/** Positive integer path segment (ids), as the server checks them (§4.1); null otherwise. */
export function parseId(v: string | undefined): number | null {
  if (v === undefined) return null;
  const n = parsePathParam('id', v);
  return typeof n === 'number' ? n : null;
}

export function parseSha(v: string | undefined): string | null {
  return v !== undefined && GIT_SHA_RE.test(v) ? v : null;
}

export function parseAdminSection(v: string | undefined): AdminSection | null {
  if (v === undefined || v === '') return 'settings';
  return (ADMIN_SECTIONS as readonly string[]).includes(v) ? (v as AdminSection) : null;
}

export function parseProjectQuery(search: string): ProjectQuery {
  const qs = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const out: ProjectQuery = {};
  for (const key of PROJECT_ID_KEYS) {
    const id = parseId(qs.get(key) ?? undefined);
    if (id !== null) out[key] = id;
  }
  if (qs.get('logs') === '1') out.logs = 1;
  return out;
}

function query(q: ProjectQuery): string {
  const qs = new URLSearchParams();
  for (const key of PROJECT_QUERY_KEYS) {
    const v = q[key];
    if (v !== undefined) qs.set(key, String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

export const links = {
  home: () => '/',
  login: (next?: string) => (next && next !== '/' ? `/login?next=${encodeURIComponent(next)}` : '/login'),
  invite: (token: string) => `/invite/${encodeURIComponent(token)}`,
  settings: () => '/settings',
  admin: (section: AdminSection = 'settings') => (section === 'settings' ? '/admin' : `/admin/${section}`),
  channel: (channelId: number, slug?: string | null) => `/c/${channelRef(channelId, slug)}`,
  topic: (channelId: number, topicId: number, slug?: string | null) => `/c/${channelRef(channelId, slug)}/t/${topicId}`,
  message: (channelId: number, topicId: number, messageId: number, slug?: string | null) =>
    `/c/${channelRef(channelId, slug)}/t/${topicId}/m/${messageId}`,
  projects: () => '/projects',
  project: (projectId: number, q: ProjectQuery = {}) => `/p/${projectId}${query(q)}`,
  history: (projectId: number, sha?: string | null) => (sha ? `/p/${projectId}/history/${sha}` : `/p/${projectId}/history`),
  projectChat: (projectId: number) => `/p/${projectId}/chat`,
} as const;

/**
 * Where /login should send the user afterwards: only same-origin paths, never another site (an attacker
 * could otherwise craft /login?next=https://evil.example).
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  return next;
}

// ---------------------------------------------------------------------------------------------------
// Navigation outside React components (notifications, SSE handlers). Components use wouter's hooks.
// ---------------------------------------------------------------------------------------------------

type Navigator = (to: string, opts?: { replace?: boolean }) => void;
let navigator: Navigator = (to, opts) => browserNavigate(to, opts);

export function navigate(to: string, opts?: { replace?: boolean }): void {
  navigator(to, opts);
}

/** The router installs its own navigate (memory location in tests); returns a restore function. */
export function setNavigator(fn: Navigator): () => void {
  const prev = navigator;
  navigator = fn;
  return () => {
    navigator = prev;
  };
}
