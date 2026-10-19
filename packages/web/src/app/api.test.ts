import { HttpError } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, apiWith, codeForStatus, isTransientError, setUnauthenticatedHandler, toQueryString } from './api.ts';

type Call = { url: string; init: RequestInit };

function mockFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  });
  vi.stubGlobal('fetch', fn);
  return calls;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('api()', () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it('fills path parameters and sends JSON with the CSRF header', async () => {
    const calls = mockFetch(() => json(200, { message: { id: 9 } }));
    const res = await api('POST /api/topics/:topicId/messages', { topicId: 3 }, { body: 'hi', clientNonce: 'n1' });
    expect(res).toEqual({ message: { id: 9 } });
    const [{ url, init }] = calls as [Call];
    expect(url).toBe('/api/topics/3/messages');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Labtex-Csrf']).toBe('1');
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({ body: 'hi', clientNonce: 'n1' });
    expect(init.credentials).toBe('same-origin');
  });

  it('encodes a GET request as a query string and sends no CSRF header', async () => {
    const calls = mockFetch(() => json(200, { messages: [], hasMoreBefore: false, hasMoreAfter: false }));
    await api('GET /api/topics/:topicId/messages', { topicId: 7 }, { before: 120, limit: 50 });
    const [{ url, init }] = calls as [Call];
    expect(url).toBe('/api/topics/7/messages?before=120&limit=50');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['X-Labtex-Csrf']).toBeUndefined();
    expect(init.body).toBeUndefined();
  });

  it('percent-encodes string parameters', async () => {
    const calls = mockFetch(() => json(200, { ok: true }));
    await api('PUT /api/me/dictionary/:word', { word: 'naïve/x' });
    expect(calls[0]!.url).toBe('/api/me/dictionary/na%C3%AFve%2Fx');
  });

  it('sends no body for an empty request and FormData as multipart', async () => {
    const calls = mockFetch(() => json(200, { ok: true }));
    await api('POST /api/auth/logout', {});
    expect(calls[0]!.init.body).toBeUndefined();
    const fd = new FormData();
    fd.set('dir', 'figures');
    await api('POST /api/projects/:projectId/upload', { projectId: 1 }, fd);
    expect(calls[1]!.init.body).toBe(fd);
    expect((calls[1]!.init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
  });

  it('turns the §4.1 error body into an HttpError', async () => {
    mockFetch(() => json(422, { error: { code: 'invalid', message: '参数错误', details: [{ path: ['body'] }] } }));
    const err = await api('PATCH /api/messages/:messageId', { messageId: 1 }, { body: '' }).catch(e => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ code: 'invalid', status: 422, message: '参数错误', details: [{ path: ['body'] }] });
  });

  it('maps a status without error body to a code', async () => {
    mockFetch(() => new Response('<html>Bad gateway</html>', { status: 502 }));
    const err = await api('GET /api/channels', {}).catch(e => e);
    expect(err).toMatchObject({ code: 'unavailable' });
  });

  it('rejects a successful response that is not a JSON object', async () => {
    mockFetch(() => new Response('<!doctype html><html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
    await expect(api('GET /api/channels', {})).rejects.toMatchObject({ code: 'internal' });
  });

  it('reports network failures as unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    const err = await api('GET /api/channels', {}).catch(e => e);
    expect(err).toMatchObject({ code: 'unavailable', details: { network: true } });
  });

  it('calls the unauthenticated handler on 401, except for the auth endpoints', async () => {
    mockFetch(() => json(401, { error: { code: 'unauthenticated', message: '请先登录' } }));
    const seen: string[] = [];
    const off = setUnauthenticatedHandler(route => seen.push(route));
    await api('GET /api/channels', {}).catch(() => {});
    await api('GET /api/auth/me', {}).catch(() => {});
    await api('POST /api/auth/login', {}, { username: 'a', password: 'b' }).catch(() => {});
    off();
    await api('GET /api/users', {}).catch(() => {});
    expect(seen).toEqual(['GET /api/channels']);
  });

  it('passes the abort signal and rethrows aborts as-is', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.signal).toBeDefined();
      throw new DOMException('aborted', 'AbortError');
    }));
    const ctl = new AbortController();
    const err = await apiWith('GET /api/channels', {}, { signal: ctl.signal }).catch(e => e);
    expect((err as Error).name).toBe('AbortError');
  });
});

describe('helpers', () => {
  it('toQueryString skips empty values and repeats arrays', () => {
    expect(toQueryString({ a: 1, b: undefined, c: null, d: '1', e: [1, 2], f: true })).toBe('a=1&d=1&e=1&e=2&f=1');
    expect(toQueryString(undefined)).toBe('');
  });

  it('codeForStatus', () => {
    expect(codeForStatus(404)).toBe('not_found');
    expect(codeForStatus(403)).toBe('forbidden');
    expect(codeForStatus(413)).toBe('too_large');
    expect(codeForStatus(504)).toBe('unavailable');
    expect(codeForStatus(418)).toBe('internal');
  });

  it('isTransientError retries 5xx and network errors only', () => {
    expect(isTransientError(new HttpError('internal', 'x'))).toBe(true);
    expect(isTransientError(new HttpError('unavailable', 'x'))).toBe(true);
    expect(isTransientError(new HttpError('not_found', 'x'))).toBe(false);
    expect(isTransientError(new TypeError('x'))).toBe(true);
    expect(isTransientError(new DOMException('x', 'AbortError'))).toBe(false);
  });
});
