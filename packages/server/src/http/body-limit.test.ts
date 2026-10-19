// Request body limits over real HTTP: http.maxBodyBytes for every handler (route() or raw), by
// Content-Length and by counting chunked bodies while they stream; per-route caps still apply below it.
// The route() cases go to the real POST /api/auth/login (WP1): its body is read and validated before the
// handler (and its rate limiter) runs, so the caps and the 422 are route()'s own behaviour.

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as http from 'node:http';
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startTestServer, type TestServer } from '../testing/server.ts';
import { bodyLimit, formatByteLimit } from './body-limit.ts';

const KIB = 1024;
const MIB = 1024 * 1024;
const LIMIT = MIB;

let s: TestServer;
let rawCalls = 0;

beforeAll(async () => {
  s = await startTestServer({
    http: { maxBodyBytes: LIMIT },
    mount: app => {
      // Raw handlers, the way a module writes one when route() does not fit (zip import, git, …).
      app.post('/api/__test/raw', async c => {
        rawCalls++;
        const bytes = new Uint8Array(await c.req.arrayBuffer());
        return c.json({ size: bytes.byteLength, sha: createHash('sha256').update(bytes).digest('hex') });
      });
      app.post('/api/__test/form', async c => {
        const form = await c.req.formData();
        return c.json({ keys: [...form.keys()] });
      });
      // A handler that swallows the read error must not turn the 413 into something else.
      app.post('/api/__test/swallow', async c => {
        try {
          await c.req.text();
        } catch {
          return c.json({ error: { code: 'invalid', message: 'unreadable' } }, 422);
        }
        return c.json({ ok: true });
      });
      // A route that tightens the limit for itself.
      app.post('/api/__test/small', bodyLimit(64 * KIB), async c => c.json({ size: (await c.req.arrayBuffer()).byteLength }));
    },
  });
});

afterAll(async () => {
  await s?.close();
});

interface Upload { total: number; chunked?: boolean; contentType?: string }

/**
 * POSTs `total` bytes of 'a' in 64 KiB writes, either chunked (no Content-Length) or with an exact
 * Content-Length, and stops sending as soon as a response arrives (the server answers 413 mid-upload).
 */
function upload(path: string, u: Upload): Promise<{ status: number; body: any }> {
  const { hostname, port } = new URL(s.url);
  const headers: Record<string, string> = { 'Content-Type': u.contentType ?? 'application/octet-stream', 'X-Labtex-Csrf': '1' };
  if (!u.chunked) headers['Content-Length'] = String(u.total);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: hostname, port: Number(port), path, method: 'POST', headers });
    let responded = false;
    const response = new Promise<void>(r => req.once('response', () => r()));
    req.once('response', res => {
      responded = true;
      const chunks: Buffer[] = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        req.destroy();
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null });
      });
      res.on('error', reject);
    });
    req.on('error', err => {
      if (!responded) reject(err);                    // after the response a reset is expected
    });
    void (async () => {
      const block = Buffer.alloc(64 * KIB, 0x61);
      for (let sent = 0; sent < u.total && !responded;) {
        const n = Math.min(block.length, u.total - sent);
        sent += n;
        if (!req.write(block.subarray(0, n))) await Promise.race([once(req, 'drain'), response]);
      }
      if (!responded) req.end();
    })().catch(() => {});
  });
}

const sha = (n: number) => createHash('sha256').update(Buffer.alloc(n, 0x61)).digest('hex');

describe('http.maxBodyBytes (every handler)', () => {
  test('chunked bodies under the limit arrive intact', async () => {
    for (const total of [0, 1, 512 * KIB, LIMIT]) {
      expect(await upload('/api/__test/raw', { total, chunked: true }), String(total)).toEqual({ status: 200, body: { size: total, sha: sha(total) } });
    }
  });

  test('a chunked body over the limit is cut off with 413 while streaming', async () => {
    const res = await upload('/api/__test/raw', { total: 8 * MIB, chunked: true });
    expect(res).toEqual({
      status: 413,
      body: { error: { code: 'too_large', message: '请求体超过 1 MB 的上限', details: { maxBytes: LIMIT } } },
    });
    expect((await upload('/api/__test/raw', { total: LIMIT + 1, chunked: true })).status).toBe(413);
    // The server is still fine afterwards.
    expect((await fetch(`${s.url}/healthz`)).status).toBe(200);
  });

  test('a Content-Length over the limit is refused before the handler runs', async () => {
    const before = rawCalls;
    const res = await upload('/api/__test/raw', { total: 2 * MIB });
    expect([res.status, res.body.error.code]).toEqual([413, 'too_large']);
    expect(rawCalls).toBe(before);
    expect(await upload('/api/__test/raw', { total: 1000 })).toEqual({ status: 200, body: { size: 1000, sha: sha(1000) } });
  });

  test('formData() readers and handlers that swallow the error still answer 413', async () => {
    expect((await upload('/api/__test/form', { total: 3 * MIB, chunked: true, contentType: 'multipart/form-data; boundary=x' })).status).toBe(413);
    expect((await upload('/api/__test/swallow', { total: 3 * MIB, chunked: true })).status).toBe(413);
    expect(await upload('/api/__test/swallow', { total: 10, chunked: true })).toEqual({ status: 200, body: { ok: true } });
  });

  test('route(): the global limit applies when it is below the per-route cap', async () => {
    // JSON cap = maxTextFileMb (4) + 1 MiB = 5 MiB > 1 MiB.
    const res = await upload('/api/auth/login', { total: 2 * MIB, chunked: true, contentType: 'application/json' });
    expect([res.status, res.body.error.message, res.body.error.details]).toEqual([413, '请求体超过 1 MB 的上限', { maxBytes: LIMIT }]);
    const declared = await upload('/api/auth/login', { total: 2 * MIB, contentType: 'application/json' });
    expect(declared.status).toBe(413);
  });

  test('a route can tighten the limit for itself', async () => {
    expect(await upload('/api/__test/small', { total: 64 * KIB, chunked: true })).toEqual({ status: 200, body: { size: 64 * KIB } });
    const res = await upload('/api/__test/small', { total: 200 * KIB, chunked: true });
    expect([res.status, res.body.error.message]).toEqual([413, '请求体超过 64 KB 的上限']);
  });

  test('GET requests are untouched', async () => {
    expect((await fetch(`${s.url}/healthz`)).status).toBe(200);
  });

  test('keep-alive survives refused, cut-off and capped bodies that the client sent in full', async () => {
    // Raw HTTP/1.1 on one socket: each request is sent in full, its response read, then the next one goes
    // out on the same connection. A connection the server gave up on fails the next step.
    const head = (path: string, headers: Record<string, string>) =>
      `POST ${path} HTTP/1.1\r\nHost: x\r\nX-Labtex-Csrf: 1\r\n` +
      Object.entries({ 'Content-Type': 'application/octet-stream', ...headers }).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n';
    const fixed = (path: string, n: number, headers: Record<string, string> = {}) =>
      Buffer.concat([Buffer.from(head(path, { 'Content-Length': String(n), ...headers })), Buffer.alloc(n, 0x61)]);
    const chunked = (path: string, n: number) => {
      const parts = [Buffer.from(head(path, { 'Transfer-Encoding': 'chunked' }))];
      for (let left = n; left > 0; left -= 256 * KIB) {
        const size = Math.min(left, 256 * KIB);
        parts.push(Buffer.from(`${size.toString(16)}\r\n`), Buffer.alloc(size, 0x61), Buffer.from('\r\n'));
      }
      parts.push(Buffer.from('0\r\n\r\n'));
      return Buffer.concat(parts);
    };
    const steps: Array<[Buffer, number]> = [
      [fixed('/api/__test/raw', 100), 200],
      [chunked('/api/__test/raw', 3 * MIB), 413],                                   // cut off at 1 MiB, rest discarded
      [fixed('/api/__test/raw', 2 * MIB), 413],                                     // refused by Content-Length, never read
      [fixed('/api/__test/raw', 100, { 'X-Labtex-Csrf': '0' }), 403],               // refused before anything reads it
      [fixed('/api/__test/small', 300 * KIB), 413],                                 // the route's own tighter cap
      [fixed('/api/auth/login', 900 * KIB, { 'Content-Type': 'application/json' }), 422],   // route() reads it all: not JSON
      [fixed('/api/auth/login', 6 * MIB, { 'Content-Type': 'application/json' }), 413],     // over the global limit
      [fixed('/api/__test/raw', 100), 200],
    ];
    const { hostname, port } = new URL(s.url);
    const sock = connect(Number(port), hostname);
    await once(sock, 'connect');
    let buf = Buffer.alloc(0);
    let closed = false;
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
    });
    sock.on('close', () => {
      closed = true;
    });
    /** The next complete response (all of ours carry Content-Length); its status. */
    const nextStatus = async (): Promise<number> => {
      for (;;) {
        const end = buf.indexOf('\r\n\r\n');
        if (end !== -1) {
          const headText = buf.subarray(0, end).toString('latin1');
          const len = Number(/\r\ncontent-length: (\d+)/i.exec(headText)?.[1] ?? 0);
          if (buf.length >= end + 4 + len) {
            buf = buf.subarray(end + 4 + len);
            return Number(/^HTTP\/1\.1 (\d{3})/.exec(headText)![1]);
          }
        }
        if (closed) throw new Error('the server closed the connection');
        await Promise.race([once(sock, 'data'), once(sock, 'close')]);
      }
    };
    try {
      const statuses: number[] = [];
      for (const [request] of steps) {
        sock.write(request);
        statuses.push(await nextStatus());
      }
      expect(statuses).toEqual(steps.map(([, status]) => status));
      expect(closed).toBe(false);
    } finally {
      sock.destroy();
    }
  });
});

describe('route() per-route caps below the global limit', () => {
  test('multipart is capped at maxUploadMb + 1 MiB and says so', async () => {
    const big = await startTestServer({ settings: { limits: { maxUploadMb: 1, maxTextFileMb: 1 } } });
    try {
      const { hostname, port } = new URL(big.url);
      const res = await new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = http.request({
          host: hostname, port: Number(port), path: '/api/auth/login', method: 'POST',
          headers: { 'Content-Type': 'multipart/form-data; boundary=x', 'X-Labtex-Csrf': '1', 'Content-Length': String(3 * MIB) },
        });
        req.once('response', r => {
          const chunks: Buffer[] = [];
          r.on('data', d => chunks.push(d));
          r.on('end', () => {
            req.destroy();
            resolve({ status: r.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          });
        });
        req.on('error', reject);
        req.flushHeaders();
      });
      expect([res.status, res.body.error.message, res.body.error.details]).toEqual([413, '上传超过 1 MB 的上限', { maxBytes: MIB }]);
    } finally {
      await big.close();
    }
  });
});

test('formatByteLimit', () => {
  expect(formatByteLimit(100 * MIB)).toBe('100 MB');
  expect(formatByteLimit(1.5 * MIB)).toBe('1.5 MB');
  expect(formatByteLimit(64 * KIB)).toBe('64 KB');
  expect(formatByteLimit(1000)).toBe('1 KB');
});
