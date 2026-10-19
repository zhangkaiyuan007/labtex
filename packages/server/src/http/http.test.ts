// HTTP layer against a real server: guards (CSRF, Origin, session), route() validation and errors,
// /healthz, binary Range responses, the SPA fallback.
//
// The real modules are mounted (startTestServer), so route()'s own behaviour is exercised on sample endpoints
// of a test-only table (testRoutes(), under /api/__test/), which no module can register.

import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@labtex/shared';
import type { ProjectRole } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { z } from 'zod';
import { setLogSink } from '../log.ts';
import { FakeCompile } from '../testing/fakes.ts';
import { startTestServer, type TestServer, type TestUser } from '../testing/server.ts';
import { createApp, type App } from './app.ts';
import { contentDisposition, parseRange, sendBytes, sendFile } from './range.ts';
import { route, testRoutes } from './route.ts';

/** Response JSON for assertions (the DOM lib types it as unknown). */
const read = (res: Response): Promise<any> => res.json();

type Empty = Record<string, never>;
type Thing = { name: string; slug: string; visibility: 'public' | 'private' };

/** Sample endpoints, one per thing route() has to get right. */
interface HttpTestApi {
  'POST /api/__test/things': { req: Thing; res: { thing: { name: string; by: number } } };
  'GET /api/__test/things': { req: { limit?: number; q?: string }; res: { things: never[]; echo: { limit?: number; q?: string } } };
  'GET /api/__test/projects/:projectId': { req: Empty; res: { project: { id: number | null; myRole: ProjectRole | null } } };
  'DELETE /api/__test/files/:fileId': { req: Empty; res: { deletedIds: number[] } };
  'GET /api/__test/admin': { req: Empty; res: { users: never[] } };
  'GET /api/__test/public': { req: Empty; res: { signedIn: boolean } };
  'POST /api/__test/public': { req: Empty; res: { ok: true } };
  'POST /api/__test/upload': { req: FormData; res: { filename: string; size: number } };
  'GET /api/__test/plain': { req: Empty; res: { ok: true } };
}

const empty = z.strictObject({});
const sample = testRoutes<HttpTestApi>({
  'POST /api/__test/things': z.strictObject({
    name: z.string().min(1).max(64),
    slug: z.string().regex(/^[a-z0-9-]{1,32}$/),
    visibility: z.enum(['public', 'private']),
  }),
  'GET /api/__test/things': z.strictObject({ limit: z.coerce.number().int().min(1).max(100).optional(), q: z.string().max(200).optional() }),
  'GET /api/__test/projects/:projectId': empty,
  'DELETE /api/__test/files/:fileId': empty,
  'GET /api/__test/admin': empty,
  'GET /api/__test/public': empty,
  'POST /api/__test/public': empty,
  'POST /api/__test/upload': z.instanceof(FormData),
  'GET /api/__test/plain': empty,
});

/** The JSON samples (also mounted on the bare apps of the static and CORS tests). */
function mountSamples(app: App): void {
  sample(app, 'POST /api/__test/things', { perm: {} }, ({ body, session }) => {
    if (body.name === 'boom') throw new Error('kaput');
    if (body.name === 'slow-down') throw new HttpError('rate_limited', '太快了', { retryAfterMs: 2500 });
    return { thing: { name: body.name, by: session.userId } };
  });
  sample(app, 'GET /api/__test/things', { perm: {} }, ({ body }) => ({ things: [], echo: body }));
  sample(app, 'GET /api/__test/projects/:projectId', { perm: { project: 'project.read' } },
    ({ projectId, projectRole }) => ({ project: { id: projectId, myRole: projectRole } }));
  sample(app, 'DELETE /api/__test/files/:fileId', { perm: { project: 'file.write' } },
    ({ projectId, params }) => ({ deletedIds: [params.fileId, projectId!] }));
  sample(app, 'GET /api/__test/admin', { perm: { admin: true } }, () => ({ users: [] }));
  sample(app, 'GET /api/__test/public', { perm: { public: true } }, ({ session }) => ({ signedIn: session !== null }));
  sample(app, 'POST /api/__test/public', { perm: { public: true } }, () => ({ ok: true }));
  sample(app, 'POST /api/__test/upload', { perm: {} }, ({ body }) => {
    const file = body.get('file') as File;
    return { filename: file.name, size: file.size };
  });
}

let s: TestServer;
let alice: TestUser;
let fileDir: string;
const FILE_BYTES = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const compile = new FakeCompile();

beforeAll(async () => {
  fileDir = mkdtempSync(join(tmpdir(), 'labtex-http-'));
  writeFileSync(join(fileDir, 'output.pdf'), FILE_BYTES);
  s = await startTestServer({
    overrides: { compile },
    mount: app => {
      mountSamples(app);
      // A binary route the way WP3/WP4 write theirs.
      app.get('/api/__test/file', c => sendFile(c.req.raw, join(fileDir, 'output.pdf'), {
        contentType: 'application/pdf', etag: '"b1-output.pdf"', cacheControl: 'private, max-age=31536000, immutable',
      }));
      // Worker-written artifacts: one link only, and the real directory must stay inside builds/.
      app.get('/api/__test/artifact', c => sendFile(c.req.raw, join(fileDir, 'builds', c.req.query('p') ?? ''), {
        contentType: 'application/pdf', singleLink: true, within: join(fileDir, 'builds'),
      }));
      app.get('/api/__test/user-content', c => sendBytes(c.req.raw, Buffer.from('<svg/>'), {
        contentType: 'image/svg+xml', filename: '图 "1".svg', userContent: true,
      }));
    },
  });
  alice = await s.createUser();
});

afterAll(async () => {
  await s?.close();
  rmSync(fileDir, { recursive: true, force: true });
});

const json = (body: unknown) => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

/** GET a sample route as `u` and return the parsed JSON (the samples are not in Api, so TestUser.api cannot type them). */
async function getJson(u: TestUser, path: string): Promise<any> {
  const res = await u.fetch(path);
  expect(res.status, path).toBe(200);
  return res.json();
}

describe('guards', () => {
  test('a mutation without the CSRF header → 403 forbidden', async () => {
    const res = await fetch(`${s.url}/api/__test/things`, {
      method: 'POST', headers: { Cookie: alice.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x', slug: 'x', visibility: 'public' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: 'forbidden', message: expect.stringContaining('X-Labtex-Csrf') } });
  });

  test('a foreign Origin → 403; the public origin passes', async () => {
    const bad = await alice.fetch('/api/__test/things', { headers: { Origin: 'https://evil.example' } });
    expect(bad.status).toBe(403);
    const good = await alice.fetch('/api/__test/things', { headers: { Origin: new URL(s.url).origin } });
    expect(good.status).toBe(200);
  });

  test('no session → 401; a public route sees the session when there is one', async () => {
    const res = await fetch(`${s.url}/api/__test/things`);
    expect(res.status).toBe(401);
    expect((await read(res)).error.code).toBe('unauthenticated');
    expect(await (await fetch(`${s.url}/api/__test/public`)).json()).toEqual({ signedIn: false });
    expect(await getJson(alice, '/api/__test/public')).toEqual({ signedIn: true });
  });

  test('admin-only route', async () => {
    const admin = await s.createUser({ siteRole: 'admin' });
    expect((await alice.fetch('/api/__test/admin')).status).toBe(403);
    expect(await getJson(admin, '/api/__test/admin')).toEqual({ users: [] });
  });

  test('a destroyed session is rejected by the very next request', async () => {
    const bob = await s.createUser();
    expect((await bob.fetch('/api/__test/things')).status).toBe(200);    // now cached in the LRU
    s.deps.sessions.destroy(bob.sessionId);
    expect((await bob.fetch('/api/__test/things')).status).toBe(401);
  });
});

describe('route()', () => {
  test('zod failure → 422 with the issues', async () => {
    const res = await alice.fetch('/api/__test/things', json({ name: '', slug: 'Bad Slug', visibility: 'public' }));
    expect(res.status).toBe(422);
    const body = await read(res);
    expect(body.error.code).toBe('invalid');
    expect(body.error.details.map((i: { path: string[] }) => i.path[0]).sort()).toEqual(['name', 'slug']);
  });

  test('malformed JSON, wrong content type, unknown keys → 422', async () => {
    const raw = await alice.fetch('/api/__test/things', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope' });
    expect(raw.status).toBe(422);
    const text = await alice.fetch('/api/__test/things', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' });
    expect(text.status).toBe(422);
    const extra = await alice.fetch('/api/__test/things', json({ name: 'a', slug: 'a', visibility: 'public', admin: true }));
    expect(extra.status).toBe(422);
  });

  test('valid JSON reaches the handler; GET validates the query string', async () => {
    const created = await alice.fetch('/api/__test/things', json({ name: 'lab', slug: 'lab', visibility: 'public' }));
    expect([created.status, created.headers.get('Cache-Control')]).toEqual([200, 'no-store']);
    expect(await created.json()).toEqual({ thing: { name: 'lab', by: alice.id } });
    expect(await getJson(alice, `/api/__test/things?limit=5&q=${encodeURIComponent('编译')}`)).toEqual({ things: [], echo: { limit: 5, q: '编译' } });
    expect((await alice.fetch('/api/__test/things?limit=500')).status).toBe(422);
    expect((await alice.fetch('/api/__test/things?extra=1')).status).toBe(422);
  });

  test('multipart bodies arrive as FormData', async () => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(3)], '图.png', { type: 'image/png' }));
    const res = await alice.fetch('/api/__test/upload', { method: 'POST', body: fd });
    expect(await res.json()).toEqual({ filename: '图.png', size: 3 });
  });

  test('bodies over the limit → 413, by Content-Length and while streaming (chunked)', async () => {
    const before = s.deps.settings.get().limits;
    s.deps.settings.patch({ limits: { maxTextFileMb: 1, maxUploadMb: 1 } }, 0);
    try {
      const big = JSON.stringify({ name: 'x'.repeat(3 * 1024 * 1024), slug: 'x', visibility: 'public' });
      const declared = await alice.fetch('/api/__test/things', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big });
      expect(declared.status).toBe(413);
      expect((await read(declared)).error.code).toBe('too_large');
      // No Content-Length: the server counts while reading and stops at the limit.
      for (const type of ['application/json', 'multipart/form-data; boundary=x']) {
        expect(await chunkedStatus('/api/__test/things', type, 40)).toBe(413);
      }
      // A public route (no session needed) is capped the same way.
      expect(await chunkedStatus('/api/__test/public', 'application/json', 40, false)).toBe(413);
    } finally {
      s.deps.settings.patch({ limits: before }, 0);
    }
  });

  test('malformed path parameters → 404 before any lookup', async () => {
    for (const id of ['abc', '0', '-1', '1.5', '99999999999999999']) {
      const res = await alice.fetch(`/api/__test/projects/${id}`);
      expect(res.status, id).toBe(404);
      expect((await read(res)).error.code).toBe('not_found');
    }
  });

  test('project perms: 404 without a role, 403 when too low; :fileId resolves to its project', async () => {
    const p = await s.createProject(alice, { files: { 'main.tex': 'x' } });
    const fileId = p.files[0]!.id;
    const viewer = await s.createUser();
    const stranger = await s.createUser();
    s.addProjectMember(p.id, viewer, 'viewer');
    expect(await getJson(alice, `/api/__test/projects/${p.id}`)).toEqual({ project: { id: p.id, myRole: 'owner' } });
    expect(await getJson(viewer, `/api/__test/projects/${p.id}`)).toEqual({ project: { id: p.id, myRole: 'viewer' } });
    expect((await stranger.fetch(`/api/__test/projects/${p.id}`)).status).toBe(404);
    expect((await viewer.fetch(`/api/__test/files/${fileId}`, { method: 'DELETE' })).status).toBe(403);
    expect((await stranger.fetch(`/api/__test/files/${fileId}`, { method: 'DELETE' })).status).toBe(404);
    expect((await alice.fetch('/api/__test/files/999999', { method: 'DELETE' })).status).toBe(404);
    const deleted = await alice.fetch(`/api/__test/files/${fileId}`, { method: 'DELETE' });
    expect(await deleted.json()).toEqual({ deletedIds: [fileId, p.id] });
  });

  test('errors: HttpError keeps its code (Retry-After for rate limits); anything else is a generic 500', async () => {
    const limited = await alice.fetch('/api/__test/things', json({ name: 'slow-down', slug: 'a', visibility: 'public' }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('3');
    const logged: string[] = [];
    const restore = setLogSink(l => logged.push(l));
    try {
      const boom = await alice.fetch('/api/__test/things', json({ name: 'boom', slug: 'a', visibility: 'public' }));
      expect(boom.status).toBe(500);
      expect(await boom.json()).toEqual({ error: { code: 'internal', message: '服务器内部错误' } });   // no internals leak
    } finally {
      restore();
    }
    expect(logged.join('\n')).toContain('kaput');                                                  // but the log has them
  });

  test('unknown /api paths → 404 in the §4.1 format; registering a key twice throws', async () => {
    const res = await alice.fetch('/api/definitely/not/here');
    expect(res.status).toBe(404);
    expect((await read(res)).error.code).toBe('not_found');
    // An Api key a module already registered (WP1's public info), and a sample registered by this file.
    expect(() => route(s.core.app, 'GET /api/public/info', { perm: { public: true } }, () => ({ groupName: '', version: '' })))
      .toThrow(/GET \/api\/public\/info registered twice/);
    expect(() => sample(s.core.app, 'GET /api/__test/public', { perm: { public: true } }, () => ({ signedIn: false })))
      .toThrow(/twice/);
    expect(() => sample(s.core.app, 'GET /api/__test/plain', { perm: { project: 'project.read' } }, () => ({ ok: true })))
      .toThrow(/perm\.project/);
  });

  test('test routes live under /api/__test/ only, by type and at run time', () => {
    // @ts-expect-error a key outside /api/__test/ is not a test route key
    const typed = () => testRoutes<{ 'GET /api/users': { req: Empty; res: Empty } }>({ 'GET /api/users': empty });
    expect(typed).toThrow('test route GET /api/users must live under /api/__test/');
    const untyped = { 'POST /api/channels': empty } as unknown as { 'POST /api/__test/x': typeof empty };
    expect(() => testRoutes<{ 'POST /api/__test/x': { req: Empty; res: Empty } }>(untyped)).toThrow(/must live under/);
  });
});

/**
 * POSTs `mib` MiB with Transfer-Encoding: chunked over a raw socket and returns the response status as
 * soon as the status line arrives (the server answers before the body is complete).
 */
function chunkedStatus(path: string, contentType: string, mib: number, withSession = true): Promise<number> {
  const { hostname, port } = new URL(s.url);
  return new Promise((resolve, reject) => {
    const sock = connect(Number(port), hostname);
    let head = '';
    let done = false;
    const finish = (status: number | Error) => {
      if (done) return;
      done = true;
      sock.destroy();
      if (status instanceof Error) reject(status);
      else resolve(status);
    };
    sock.on('data', d => {
      head += d.toString('latin1');
      const m = /^HTTP\/1\.1 (\d{3})/.exec(head);
      if (m) finish(Number(m[1]));
    });
    sock.on('error', err => finish(err));
    sock.on('close', () => finish(new Error(`connection closed without a response: ${head}`)));
    sock.on('connect', async () => {
      sock.write(`POST ${path} HTTP/1.1\r\nHost: ${hostname}\r\nContent-Type: ${contentType}\r\nX-Labtex-Csrf: 1\r\n` +
        `${withSession ? `Cookie: ${alice.cookie}\r\n` : ''}Transfer-Encoding: chunked\r\n\r\n`);
      const chunk = Buffer.alloc(1024 * 1024, 0x78);
      for (let i = 0; i < mib && !done; i++) {
        sock.write(`${chunk.length.toString(16)}\r\n`);
        sock.write(chunk);
        if (!sock.write('\r\n')) await new Promise(r => sock.once('drain', r));
      }
      if (!done) sock.write('0\r\n\r\n');
    });
  });
}

describe('/healthz', () => {
  test('200 with the worker state from the compile service', async () => {
    const down = await fetch(`${s.url}/healthz`);
    expect(down.status).toBe(200);
    expect(await down.json()).toEqual({ ok: true, worker: 'down', version: expect.any(String) });
    compile.worker = { slots: 2 } as never;
    expect((await read(await fetch(`${s.url}/healthz`))).worker).toBe('up');
    compile.worker = null;
  });
});

describe('binary responses (Range, ETag, user content)', () => {
  test('Range: bytes=0-99 → 206 with the first 100 bytes', async () => {
    const res = await alice.fetch('/api/__test/file', { headers: { Range: 'bytes=0-99' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('Content-Range')).toBe('bytes 0-99/1000');
    expect(res.headers.get('Content-Length')).toBe('100');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(FILE_BYTES.subarray(0, 100));
  });

  test('whole file, suffix range, open range, unsatisfiable, conditional', async () => {
    const full = await alice.fetch('/api/__test/file');
    expect(full.status).toBe(200);
    expect(full.headers.get('Accept-Ranges')).toBe('bytes');
    expect(full.headers.get('Cache-Control')).toBe('private, max-age=31536000, immutable');
    expect((await full.arrayBuffer()).byteLength).toBe(1000);

    const tail = await alice.fetch('/api/__test/file', { headers: { Range: 'bytes=-10' } });
    expect([tail.status, tail.headers.get('Content-Range')]).toEqual([206, 'bytes 990-999/1000']);
    await tail.arrayBuffer();
    const open = await alice.fetch('/api/__test/file', { headers: { Range: 'bytes=900-' } });
    expect([open.status, (await open.arrayBuffer()).byteLength]).toEqual([206, 100]);
    const bad = await alice.fetch('/api/__test/file', { headers: { Range: 'bytes=5000-6000' } });
    expect([bad.status, bad.headers.get('Content-Range')]).toEqual([416, 'bytes */1000']);
    const cached = await alice.fetch('/api/__test/file', { headers: { 'If-None-Match': '"b1-output.pdf"' } });
    expect(cached.status).toBe(304);
    const stale = await alice.fetch('/api/__test/file', { headers: { Range: 'bytes=0-9', 'If-Range': '"other"' } });
    expect(stale.status).toBe(200);
    await stale.arrayBuffer();
  });

  test('symlinks, hard links and symlinked directories are never served (404)', async () => {
    const builds = join(fileDir, 'builds');
    mkdirSync(join(builds, 'b1'), { recursive: true });
    mkdirSync(join(fileDir, 'private'), { recursive: true });
    writeFileSync(join(fileDir, 'private', 'secret'), 'TOPSECRET');
    writeFileSync(join(builds, 'b1', 'output.pdf'), '%PDF-ok');
    symlinkSync(join(fileDir, 'private', 'secret'), join(builds, 'b1', 'link.pdf'));
    linkSync(join(fileDir, 'private', 'secret'), join(builds, 'b1', 'hard.pdf'));
    symlinkSync(join(fileDir, 'private'), join(builds, 'b2'));
    writeFileSync(join(fileDir, 'private', 'output.pdf'), 'TOPSECRET');

    const ok = await alice.fetch('/api/__test/artifact?p=b1/output.pdf');
    expect([ok.status, await ok.text()]).toEqual([200, '%PDF-ok']);
    for (const p of ['b1/link.pdf', 'b1/hard.pdf', 'b2/output.pdf', 'b1', 'b1/missing.pdf']) {
      const res = await alice.fetch(`/api/__test/artifact?p=${encodeURIComponent(p)}`);
      expect([p, res.status]).toEqual([p, 404]);
      expect(await res.text()).not.toContain('TOPSECRET');
    }
  });

  test('user content of an unsafe type is forced to download and sandboxed', async () => {
    const res = await alice.fetch('/api/__test/user-content');
    expect(res.headers.get('Content-Disposition')).toBe(`attachment; filename="_ _1_.svg"; filename*=UTF-8''%E5%9B%BE%20%221%22.svg`);
    expect(res.headers.get('Content-Security-Policy')).toBe('sandbox');
    await res.arrayBuffer();
  });

  test('parseRange and contentDisposition', () => {
    expect(parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=10-5000', 1000)).toEqual({ start: 10, end: 999 });
    expect(parseRange('bytes=0-1,5-6', 1000)).toBeNull();          // multi-range: whole body
    expect(parseRange('items=0-1', 1000)).toBeNull();
    expect(parseRange('bytes=9-1', 1000)).toBeNull();
    expect(parseRange('bytes=-0', 1000)).toBe('unsatisfiable');
    expect(parseRange('bytes=0-', 0)).toBe('unsatisfiable');
    expect(contentDisposition('inline', 'main.pdf')).toBe(`inline; filename="main.pdf"; filename*=UTF-8''main.pdf`);
    expect(contentDisposition('attachment', 'a\\b"c\u0001.txt')).toBe(`attachment; filename="a_b_c_.txt"; filename*=UTF-8''a%5Cb%22c%01.txt`);
  });
});

describe('static files and the SPA fallback', () => {
  test('hashed assets are immutable, other paths get index.html, API paths never do', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'labtex-dist-'));
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>labtex</title>');
    writeFileSync(join(dist, 'assets', 'app-abc123.js'), 'console.log(1)');
    writeFileSync(join(dist, 'favicon.svg'), '<svg/>');
    try {
      const app = createApp({ ...s.deps, config: { ...s.deps.config, webDist: dist } });
      const asset = await app.request('/assets/app-abc123.js');
      expect(asset.status).toBe(200);
      expect(asset.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
      expect((await app.request('/assets/missing.js')).status).toBe(404);
      const fav = await app.request('/favicon.svg');
      expect([fav.status, fav.headers.get('Cache-Control')]).toEqual([200, 'no-cache']);
      for (const path of ['/', '/c/12', '/p/3/history']) {
        const page = await app.request(path);
        expect(page.status, path).toBe(200);
        expect(page.headers.get('Cache-Control')).toBe('no-cache');
        expect(await page.text()).toContain('<title>labtex</title>');
      }
      const api = await app.request('/api/nope');
      expect(api.status).toBe(404);
      expect((await read(api)).error.code).toBe('not_found');
      expect((await app.request('/collab')).status).toBe(404);
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });

  test('without a build, non-API paths explain themselves', async () => {
    const res = await fetch(`${s.url}/c/1`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('not built');
  });
});

describe('dev CORS', () => {
  test('only for devOrigins: credentials allowed, preflight answered', async () => {
    const dev = 'http://localhost:5173';
    const app = createApp({ ...s.deps, config: { ...s.deps.config, devOrigins: [dev] } }, { mount: mountSamples });
    const pre = await app.request('/api/__test/things', { method: 'OPTIONS', headers: { Origin: dev } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Origin')).toBe(dev);
    expect(pre.headers.get('Access-Control-Allow-Headers')).toContain('X-Labtex-Csrf');
    const res = await app.request('/healthz', { headers: { Origin: dev } });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();      // only /api
    const api = await app.request('/api/__test/things', { headers: { Origin: dev, Cookie: alice.cookie } });
    expect(api.status).toBe(200);
    expect(api.headers.get('Access-Control-Allow-Origin')).toBe(dev);
    expect(api.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  });
});
