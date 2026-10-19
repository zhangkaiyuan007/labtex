// WorkerPort over HTTP to the Rust labtex-worker on 127.0.0.1:3101 (ARCH §6.6), and the health monitor
// both WorkerPorts are watched with.
//
// Requests use node:http rather than fetch: a job request stays open for the whole compile (up to
// maxProjectTimeoutMs, 30 min), longer than fetch's built-in 300 s header timeout. The client gives a job
// `limits.timeoutMs + 30 s` (WORKER_JOB_TIMEOUT_GRACE_MS). Aborting a job posts /v1/jobs/:jobId/cancel and
// keeps waiting for the worker's JobResult{status:'cancelled'}; if that does not arrive within
// CANCEL_GRACE_MS the request is dropped and run() rejects.

import * as http from 'node:http';
import { HttpError, WORKER_HEALTH_FAILURES_DOWN, WORKER_HEALTH_INTERVAL_MS, WORKER_JOB_TIMEOUT_GRACE_MS } from '@labtex/shared';
import {
  FormatResultSchema, JobResultSchema, WorkerHealthSchema,
  type FormatRequest, type FormatResult, type JobRequest, type JobResult, type WorkerHealth,
} from '@labtex/shared/worker-protocol';
import type { z } from 'zod';
import type { WorkerPort } from '../contracts.ts';
import { log } from '../log.ts';

export const HEALTH_TIMEOUT_MS = 3000;
export const CANCEL_GRACE_MS = 10_000;
const SMALL_REQUEST_TIMEOUT_MS = 10_000;

/** A failed worker call. `status` is the HTTP status, or null when the worker could not be reached. */
export class WorkerError extends Error {
  override readonly name = 'WorkerError';
  readonly status: number | null;
  constructor(status: number | null, message: string) {
    super(message);
    this.status = status;
  }
}

export interface HttpWorkerOptions {
  /** e.g. http://127.0.0.1:3101 */
  url: string;
  /** Bearer secret (worker.secret); null only for a worker started with --insecure-dev. */
  secret: string | null;
  /** How long a cancelled job may take to answer before the request is dropped (default CANCEL_GRACE_MS). */
  cancelGraceMs?: number;
}

interface Reply { status: number; body: string }

export class HttpWorkerPort implements WorkerPort {
  readonly #base: URL;
  readonly #secret: string | null;
  readonly #cancelGraceMs: number;

  constructor(o: HttpWorkerOptions) {
    this.#base = new URL(o.url);
    this.#secret = o.secret;
    this.#cancelGraceMs = o.cancelGraceMs ?? CANCEL_GRACE_MS;
  }

  async health(): Promise<WorkerHealth> {
    const r = await this.#request('GET', '/v1/health', undefined, HEALTH_TIMEOUT_MS);
    return this.#parse(r, WorkerHealthSchema, 'health');
  }

  async run(req: JobRequest, signal: AbortSignal): Promise<JobResult> {
    const r = await this.#cancellable('/v1/jobs', req, req.limits.timeoutMs + WORKER_JOB_TIMEOUT_GRACE_MS, signal,
      () => `/v1/jobs/${encodeURIComponent(req.jobId)}/cancel`);
    return this.#parse(r, JobResultSchema, 'job');
  }

  async format(req: FormatRequest, signal: AbortSignal): Promise<FormatResult> {
    const r = await this.#cancellable('/v1/formats', req, req.limits.timeoutMs + WORKER_JOB_TIMEOUT_GRACE_MS, signal,
      () => `/v1/formats/${req.projectId}/cancel`);
    return this.#parse(r, FormatResultSchema, 'format');
  }

  async dropProject(projectId: number): Promise<void> {
    const r = await this.#request('DELETE', `/v1/projects/${projectId}`, undefined, SMALL_REQUEST_TIMEOUT_MS);
    if (r.status !== 204 && r.status !== 200) throw new WorkerError(r.status, `DELETE /v1/projects/${projectId}: ${r.body.slice(0, 200)}`);
  }

  /** A long POST that `signal` cancels through the worker's cancel endpoint instead of by dropping the connection. */
  async #cancellable(path: string, body: unknown, timeoutMs: number, signal: AbortSignal, cancelPath: () => string): Promise<Reply> {
    // Cancelled before it was sent: never start it (a cancel could overtake the request on the worker).
    if (signal.aborted) throw new WorkerError(null, `${path}: cancelled before it was sent`);
    const hard = new AbortController();
    let grace: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      this.#request('POST', cancelPath(), undefined, SMALL_REQUEST_TIMEOUT_MS).catch(err => {
        log.warn('compile: worker cancel request failed', { path: cancelPath(), err });
      });
      grace = setTimeout(() => hard.abort(new WorkerError(null, 'the worker did not answer after cancel')), this.#cancelGraceMs);
      grace.unref();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.#request('POST', path, body, timeoutMs, hard.signal);
    } finally {
      signal.removeEventListener('abort', onAbort);
      clearTimeout(grace);
    }
  }

  #parse<T>(r: Reply, schema: z.ZodType<T>, what: string): T {
    if (r.status === 503) throw new WorkerError(503, 'worker busy');
    if (r.status < 200 || r.status >= 300) throw new WorkerError(r.status, `${what}: HTTP ${r.status} ${r.body.slice(0, 200)}`);
    let json: unknown;
    try {
      json = JSON.parse(r.body);
    } catch {
      throw new WorkerError(r.status, `${what}: response is not JSON`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new WorkerError(r.status, `${what}: response does not match the protocol: ${parsed.error.message.slice(0, 300)}`);
    return parsed.data;
  }

  #request(method: string, path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const headers: Record<string, string> = {};
      if (this.#secret !== null) headers.Authorization = `Bearer ${this.#secret}`;
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(payload.byteLength);
      }
      const req = http.request(new URL(path, this.#base), { method, headers, agent: false }, res => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', err => {
          clearTimeout(timer);
          reject(new WorkerError(null, `${method} ${path}: ${err.message}`));
        });
      });
      const fail = (err: unknown) => {
        clearTimeout(timer);
        req.destroy();
        reject(err instanceof WorkerError ? err : new WorkerError(null, `${method} ${path}: ${(err as Error).message}`));
      };
      const timer = setTimeout(() => fail(new WorkerError(null, `${method} ${path}: no answer within ${timeoutMs} ms`)), timeoutMs);
      timer.unref();
      req.on('error', fail);
      if (signal) {
        if (signal.aborted) fail(signal.reason);
        else signal.addEventListener('abort', () => fail(signal.reason), { once: true });
      }
      req.end(payload);
    });
  }
}

// ---------------------------------------------------------------------------------------------------
// Health monitor
// ---------------------------------------------------------------------------------------------------

export interface WorkerMonitorOptions {
  intervalMs?: number;
  failuresDown?: number;
  /** up/down transitions (the first successful probe counts as down → up). */
  onChange(up: boolean, health: WorkerHealth | null): void;
  /** Every successful probe (slot counts can change while up). */
  onHealth?(health: WorkerHealth): void;
}

/**
 * Probes the worker every 5 s (§6.6). Two failures in a row take it down; one success brings it up. Until
 * the first probe answers the worker counts as down; `ready()` resolves once that first probe is done.
 */
export class WorkerMonitor {
  #up = false;
  #health: WorkerHealth | null = null;
  #failures = 0;
  #timer: ReturnType<typeof setInterval> | null = null;
  #probing: Promise<void> | null = null;
  #stopped = false;
  readonly #ready: Promise<void>;
  #markReady!: () => void;
  readonly port: WorkerPort;
  readonly o: WorkerMonitorOptions;

  constructor(port: WorkerPort, o: WorkerMonitorOptions) {
    this.port = port;
    this.o = o;
    this.#ready = new Promise(resolve => {
      this.#markReady = resolve;
    });
  }

  get up(): boolean {
    return this.#up;
  }

  /** The last health report while up; null while down. */
  get health(): WorkerHealth | null {
    return this.#up ? this.#health : null;
  }

  ready(): Promise<void> {
    return this.#ready;
  }

  start(): void {
    void this.probe();
    this.#timer = setInterval(() => void this.probe(), this.o.intervalMs ?? WORKER_HEALTH_INTERVAL_MS);
    this.#timer.unref();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#markReady();
  }

  /** One probe now (also after a failed job call); concurrent callers share it. */
  probe(): Promise<void> {
    this.#probing ??= this.#probe().finally(() => {
      this.#probing = null;
      this.#markReady();
    });
    return this.#probing;
  }

  async #probe(): Promise<void> {
    let health: WorkerHealth;
    try {
      health = await this.port.health();
    } catch (err) {
      if (this.#stopped) return;
      this.#failures++;
      if (this.#up && this.#failures >= (this.o.failuresDown ?? WORKER_HEALTH_FAILURES_DOWN)) {
        this.#up = false;
        log.warn('compile: worker is down', { err });
        this.#notify(false, null);
      }
      return;
    }
    if (this.#stopped) return;
    this.#failures = 0;
    this.#health = health;
    if (!this.#up) {
      this.#up = true;
      log.info('compile: worker is up', { engineImpl: health.engineImpl, slots: health.slots });
      this.#notify(true, health);
    }
    try {
      this.o.onHealth?.(health);
    } catch (err) {
      log.error('compile: onHealth failed', { err });
    }
  }

  #notify(up: boolean, health: WorkerHealth | null): void {
    try {
      this.o.onChange(up, health);
    } catch (err) {
      log.error('compile: worker status handler failed', { err });
    }
  }
}

/** 503 `unavailable` for manual compiles while the worker is down (§4.1, §6.5). */
export function workerDownError(): HttpError {
  return new HttpError('unavailable', '编译服务暂时不可用，请稍后再试');
}
