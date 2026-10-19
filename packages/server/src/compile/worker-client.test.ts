// HttpWorkerPort and WorkerMonitor (ARCH §6.6) against a scripted HTTP server on 127.0.0.1:<random>.

import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FormatRequest, JobRequest, WorkerHealth } from '@labtex/shared/worker-protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { setLogLevel } from '../log.ts';
import type { WorkerPort } from '../contracts.ts';
import { HttpWorkerPort, WorkerError, WorkerMonitor } from './worker-client.ts';

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../../../../fixtures/protocol/${name}.json`, import.meta.url), 'utf8')) as T;
const JOB = fixture<JobRequest>('job-request.fast');
const FORMAT = fixture<FormatRequest>('format-request.pdflatex');

interface Seen { method: string; url: string; auth: string | undefined; body: string }
type Handler = (req: Seen, res: http.ServerResponse) => void;

let server: http.Server | undefined;
let seen: Seen[] = [];

async function serve(handler: Handler): Promise<string> {
  seen = [];
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const s = { method: req.method!, url: req.url!, auth: req.headers.authorization, body };
      seen.push(s);
      handler(s, res);
    });
  });
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>(r => (server ? server.close(() => r()) : r()));
  server = undefined;
});

describe('HttpWorkerPort', () => {
  test('health, a job, a format and dropProject: Bearer auth, JSON both ways, results validated', async () => {
    const url = await serve((req, res) => {
      if (req.url === '/v1/health') return json(res, 200, fixture('worker-health.fake'));
      if (req.url === '/v1/jobs') return json(res, 200, { ...fixture<object>('job-result.finished-ok'), jobId: JOB.jobId });
      if (req.url === '/v1/formats') return json(res, 200, fixture('format-result.ok'));
      if (req.method === 'DELETE') return void res.writeHead(204).end();
      json(res, 404, {});
    });
    const w = new HttpWorkerPort({ url, secret: 's3cret' });
    expect(await w.health()).toMatchObject({ engine: 'fake', slots: 2 });
    expect(await w.run(JOB, new AbortController().signal)).toMatchObject({ status: 'finished', jobId: JOB.jobId });
    expect(await w.format(FORMAT, new AbortController().signal)).toMatchObject({ status: 'ok' });
    await w.dropProject(12);
    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual(['GET /v1/health', 'POST /v1/jobs', 'POST /v1/formats', 'DELETE /v1/projects/12']);
    expect(seen.every(s => s.auth === 'Bearer s3cret')).toBe(true);
    expect(JSON.parse(seen[1]!.body)).toEqual(JOB);
  });

  test('503 busy, an HTTP error, a non-JSON body and a body that breaks the protocol all reject with WorkerError', async () => {
    let mode = 0;
    const url = await serve((_req, res) => {
      if (mode === 0) return json(res, 503, { error: 'busy' });
      if (mode === 1) return json(res, 409, { error: 'conflict' });
      if (mode === 2) return void res.writeHead(200).end('not json');
      json(res, 200, { protocol: 1, workerId: 'x' });
    });
    const w = new HttpWorkerPort({ url, secret: null });
    const errs: unknown[] = [];
    for (mode = 0; mode < 4; mode++) errs.push(await (mode === 3 ? w.health() : w.run(JOB, new AbortController().signal)).catch(e => e));
    expect(errs.map(e => (e as WorkerError).status)).toEqual([503, 409, 200, 200]);
    for (const e of errs) expect(e).toBeInstanceOf(WorkerError);
    expect(seen.every(s => s.auth === undefined)).toBe(true);
  });

  test('abort posts /cancel and still returns the worker’s cancelled result', async () => {
    let finish: (() => void) | undefined;
    const url = await serve((req, res) => {
      if (req.url === '/v1/jobs') {
        finish = () => json(res, 200, { ...fixture<object>('job-result.cancelled'), jobId: JOB.jobId });
        return;
      }
      if (req.url === `/v1/jobs/${JOB.jobId}/cancel`) {
        res.writeHead(204).end();
        finish?.();
      }
    });
    const w = new HttpWorkerPort({ url, secret: null });
    const ctrl = new AbortController();
    const p = w.run(JOB, ctrl.signal);
    await new Promise(r => setTimeout(r, 50));
    ctrl.abort();
    expect(await p).toMatchObject({ status: 'cancelled' });
    expect(seen.map(s => s.url)).toEqual(['/v1/jobs', `/v1/jobs/${JOB.jobId}/cancel`]);
  });

  test('a worker that ignores the cancel: the request is dropped after the grace period; a pre-aborted job is never sent', async () => {
    setLogLevel('silent');
    try {
      const url = await serve(req => {
        void req;                                       // never answers
      });
      const w = new HttpWorkerPort({ url, secret: null, cancelGraceMs: 100 });
      const ctrl = new AbortController();
      const p = w.run(JOB, ctrl.signal);
      await new Promise(r => setTimeout(r, 30));
      ctrl.abort();
      await expect(p).rejects.toBeInstanceOf(WorkerError);
      const sent = seen.length;
      const pre = new AbortController();
      pre.abort();
      await expect(w.format(FORMAT, pre.signal)).rejects.toThrow(/before it was sent/);
      expect(seen.length).toBe(sent);
    } finally {
      setLogLevel('error');
    }
  });

  test('an unreachable worker rejects with status null', async () => {
    const w = new HttpWorkerPort({ url: 'http://127.0.0.1:1', secret: null });
    const err = await w.health().catch(e => e);
    expect(err).toBeInstanceOf(WorkerError);
    expect((err as WorkerError).status).toBeNull();
  });
});

describe('WorkerMonitor', () => {
  test('down until the first success; two failures in a row take it down; every success reports health', async () => {
    setLogLevel('silent');
    let ok = true;
    let slots = 2;
    const port: WorkerPort = {
      health: async () => {
        if (!ok) throw new WorkerError(null, 'down');
        return { ...fixture<WorkerHealth>('worker-health.fake'), slots };
      },
      run: async () => { throw new Error('unused'); },
      format: async () => { throw new Error('unused'); },
      dropProject: async () => {},
    };
    const changes: Array<[boolean, number | null]> = [];
    const healths: number[] = [];
    const m = new WorkerMonitor(port, {
      intervalMs: 60_000,
      onChange: (up, h) => changes.push([up, h?.slots ?? null]),
      onHealth: h => healths.push(h.slots),
    });
    try {
      expect(m.up).toBe(false);
      m.start();
      await m.ready();
      expect([m.up, m.health?.slots]).toEqual([true, 2]);
      ok = false;
      await m.probe();
      expect(m.up).toBe(true);                          // one failure is not enough
      await m.probe();
      expect([m.up, m.health]).toEqual([false, null]);
      ok = true;
      slots = 3;
      await m.probe();
      await m.probe();
      expect(changes).toEqual([[true, 2], [false, null], [true, 3]]);
      expect(healths).toEqual([2, 3, 3]);
    } finally {
      m.stop();
      setLogLevel('error');
    }
  });
});
