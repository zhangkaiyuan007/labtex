// Route keys ('POST /api/topics/:topicId/messages') and their path parameters, shared by the server's
// route() (http/route.ts), the web client's api() (web/src/app/api.ts) and the test fixtures' TestUser.api.
//
// §4.1: buildId must match BUILD_ID_RE, a git sha GIT_SHA_RE, every other id is a positive integer;
// anything else is answered with 404 before any lookup or path is built.

import type { Api } from './api.ts';
import { BUILD_ID_RE, GIT_SHA_RE } from './constants.ts';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type ApiRoute = keyof Api;

/** Path parameters that are strings; every other parameter (`…Id`) is a positive integer. */
type StringParam = 'buildId' | 'sha' | 'token' | 'word';

type ParamNames<S extends string> =
  S extends `${string}:${infer P}/${infer Rest}` ? P | ParamNames<`/${Rest}`>
  : S extends `${string}:${infer P}` ? P
  : never;

/** `PathParams<'GET /api/topics/:topicId/messages'>` = `{ topicId: number }`; `{}` for routes without parameters. */
export type PathParams<K extends string> = { [P in ParamNames<K>]: P extends StringParam ? string : number };

/** Invite tokens are 32 random bytes in base64url (43 characters); a longer bound leaves room, not guesswork. */
const TOKEN_RE = /^[A-Za-z0-9_-]{1,128}$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,15}$/;

/** 'POST /api/topics/:topicId/messages' → { method: 'POST', path: '/api/topics/:topicId/messages' }. */
export function splitRoute(route: string): { method: HttpMethod; path: string } {
  const sp = route.indexOf(' ');
  return { method: route.slice(0, sp) as HttpMethod, path: route.slice(sp + 1) };
}

/** Names of the path parameters of a route, in order. */
export function routeParamNames(route: string): string[] {
  return [...route.matchAll(/:([A-Za-z]+)/g)].map(m => m[1]!);
}

/** Builds the concrete URL path of a route (an Api key, or a server test's own route key), percent-encoding every parameter value. */
export function fillPath<K extends string>(route: K, params: PathParams<K>): string {
  const values = params as Record<string, string | number>;
  return splitRoute(route).path.replace(/:([A-Za-z]+)/g, (_, name: string) => {
    const v = values[name];
    if (v === undefined) throw new Error(`missing path parameter ${name} for ${route}`);
    return encodeURIComponent(String(v));
  });
}

/**
 * Validates and converts raw (already URL-decoded) path parameters. null means "answer 404": a
 * parameter is missing or malformed, so the request cannot name an existing resource.
 */
export function parsePathParams<K extends string>(route: K, raw: Readonly<Record<string, string | undefined>>): PathParams<K> | null {
  const out: Record<string, string | number> = {};
  for (const name of routeParamNames(route)) {
    const v = raw[name];
    if (v === undefined) return null;
    const parsed = parsePathParam(name, v);
    if (parsed === null) return null;
    out[name] = parsed;
  }
  return out as PathParams<K>;
}

/** One parameter by name; null when malformed. Exported for binary routes outside the Api table. */
export function parsePathParam(name: string, v: string): string | number | null {
  switch (name) {
    case 'buildId': return BUILD_ID_RE.test(v) ? v : null;
    case 'sha': return GIT_SHA_RE.test(v) ? v : null;
    case 'token': return TOKEN_RE.test(v) ? v : null;
    case 'word': return v.length >= 1 && v.length <= 64 && !/[\p{Cc}\s]/u.test(v) ? v : null;
    default: {
      if (!POSITIVE_INT_RE.test(v)) return null;
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : null;
    }
  }
}
