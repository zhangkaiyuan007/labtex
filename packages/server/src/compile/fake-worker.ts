// WorkerPort in process (ARCH §6.1, §6.15): what core's tests and the e2e harness run instead of the Rust
// worker. It behaves like the worker from core's side of the protocol — reads the inputs from blobsDir by
// hash, writes the artifacts into buildsDir/<outDir>, keeps a per-project "warm directory" state (cold
// starts, filesWritten, memoize externs) and a format cache keyed like §6.11 — but the engine is the fake
// one of fake-engine.ts. Directives in the main file (`%!fake delay=800`, `outcome=…`, `error=…`, `fmt=…`,
// `oom`, `memoize=N`) script the outcome.
//
// Like the worker it refuses a second job for the same project (409, a scheduler bug) and more jobs than
// it has slots (503). Tests can hold jobs (`gate`), take the worker down (`down`) and read every request.

import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { basename, isReservedPath, mainDirOf, type Compiler } from '@labtex/shared';
import {
  WORKER_PROTOCOL, type FormatRequest, type FormatResult, type JobRequest, type JobResult, type WorkerHealth,
} from '@labtex/shared/worker-protocol';
import type { WorkerPort } from '../contracts.ts';
import {
  FAKE_ENGINE_IMPL, fakeLog, fakePages, fakePdf, fakeSynctexGz, loadsMemoize, manifestDigest12, parseDirectives, splitPreamble,
} from './fake-engine.ts';
import { WorkerError } from './worker-client.ts';

const FORMAT_FAILED_TTL_MS = 24 * 3600_000;     // a failed dump is not retried for a day (§6.11)
const FORMAT_DUMP_MS = 20;

interface WarmState {
  files: Map<string, string>;   // path → hash
  compiler: Compiler; mainPath: string; memoize: boolean;
  mainText: string;
  externs: number;              // memoize externs already extracted
}

export interface FakeWorkerOptions {
  /** $dataDir/blobs */
  blobsDir: string;
  /** $dataDir/builds */
  buildsDir: string;
  slots?: number;
  now?: () => number;
}

type Artifact = JobResult['artifacts'][number];

export class FakeWorker implements WorkerPort {
  /** Health probes fail and jobs are refused while true. */
  down = false;
  slots: number;
  /** Every JobRequest, in arrival order. */
  readonly jobs: JobRequest[] = [];
  readonly formats: FormatRequest[] = [];
  readonly dropped: number[] = [];
  /** Awaited before each job runs (tests hold jobs with it). */
  gate: ((req: JobRequest) => Promise<void>) | null = null;
  readonly #o: FakeWorkerOptions;
  readonly #now: () => number;
  readonly #startedAt: number;
  readonly #warm = new Map<number, WarmState>();
  readonly #formatCache = new Map<string, { status: 'ok' | 'failed'; at: number }>();
  readonly #running = new Set<number>();
  #formatBusy = 0;

  constructor(o: FakeWorkerOptions) {
    this.#o = o;
    this.slots = o.slots ?? 4;
    this.#now = o.now ?? Date.now;
    this.#startedAt = this.#now();
  }

  async health(): Promise<WorkerHealth> {
    if (this.down) throw new WorkerError(null, 'fake worker is down');
    return {
      protocol: WORKER_PROTOCOL, workerId: 'fake-inproc', version: '0.0.0-fake', startedAt: this.#startedAt,
      engine: 'fake', engineImpl: FAKE_ENGINE_IMPL, rcHash: '-', compilers: ['pdflatex', 'xelatex', 'lualatex'],
      formatDump: ['pdflatex', 'xelatex'], slots: this.slots, busy: this.#running.size, formatBusy: this.#formatBusy,
      sandbox: 'none', limiter: 'rlimit', warmProjects: this.#warm.size, workRootFreeMb: 8192, maxWarmProjects: 64, maxProjectWorkMb: 1024,
    };
  }

  async run(req: JobRequest, signal: AbortSignal): Promise<JobResult> {
    if (this.down) throw new WorkerError(null, 'fake worker is down');
    if (this.#running.has(req.projectId)) throw new WorkerError(409, `project ${req.projectId} already has a job`);
    if (this.#running.size + this.#formatBusy >= this.slots) throw new WorkerError(503, 'busy');
    this.jobs.push(req);
    this.#running.add(req.projectId);
    try {
      if (this.gate) await this.gate(req);
      return await this.#run(req, signal);
    } finally {
      this.#running.delete(req.projectId);
    }
  }

  async format(req: FormatRequest, signal: AbortSignal): Promise<FormatResult> {
    if (this.down) throw new WorkerError(null, 'fake worker is down');
    this.formats.push(req);
    this.#formatBusy++;
    const started = this.#now();
    const result = (status: FormatResult['status'], logTail = ''): FormatResult =>
      ({ protocol: WORKER_PROTOCOL, key: req.key, status, durationMs: Math.max(0, this.#now() - started), logTail });
    try {
      const warm = this.#warm.get(req.projectId);
      if (!warm || warm.mainPath !== req.mainPath) return result('stale');
      const split = splitPreamble(warm.mainText, req.compiler);
      if (split.state !== 'ok') return result('unsupported');
      if (split.baseKey !== req.key) return result('stale');
      if (!(await sleep(FORMAT_DUMP_MS, signal))) return result('failed', 'cancelled');
      if (parseDirectives(warm.mainText).fmt === 'fail') {
        this.#formatCache.set(req.key, { status: 'failed', at: this.#now() });
        return result('failed', '! fake-tex: dump failed as requested (%!fake fmt=fail)');
      }
      this.#formatCache.set(req.key, { status: 'ok', at: this.#now() });
      return result('ok');
    } finally {
      this.#formatBusy--;
    }
  }

  async dropProject(projectId: number): Promise<void> {
    if (this.down) throw new WorkerError(null, 'fake worker is down');
    this.dropped.push(projectId);
    this.#warm.delete(projectId);
  }

  async #run(req: JobRequest, signal: AbortSignal): Promise<JobResult> {
    const started = this.#now();
    const base = (): JobResult => ({
      protocol: WORKER_PROTOCOL, jobId: req.jobId, status: 'finished', reason: null, exitCode: null, hasPdf: false, artifacts: [],
      coldStart: false, memoize: null, format: { state: 'disabled', key: null, hint: null }, scan: { errors: 0, warnings: 0, passes: 0 },
      timings: { syncMs: 0, engineMs: 0, collectMs: 0, totalMs: 0, filesWritten: 0, cpuMs: null, memPeakMb: null }, stdoutTail: '', error: null,
    });
    const finish = (r: JobResult): JobResult => {
      const total = Math.max(0, this.#now() - started);
      r.timings = { ...r.timings, engineMs: total, totalMs: total };
      return r;
    };

    // ---- prepare: inputs from blobsDir, warm-state bookkeeping (§6.7) ----
    // Like the worker (crates/labtex-worker/src/paths.rs check_not_reserved), a reserved name refuses the job.
    const mainDir = mainDirOf(req.mainPath);
    const reserved = req.manifest.find(m => isReservedPath(m.path, mainDir, { allowProjectLatexmkrc: req.allowProjectLatexmkrc }));
    if (reserved) return finish({ ...base(), status: 'error', reason: 'bad_path', error: `${reserved.path} is a reserved name` });
    const main = req.manifest.find(m => m.path === req.mainPath);
    let mainText = '';
    for (const m of req.manifest) {
      const p = join(this.#o.blobsDir, m.hash.slice(0, 2), m.hash.slice(2, 4), m.hash);
      try {
        if (m === main) mainText = await readFile(p, 'utf8');
        else await access(p);
      } catch {
        return finish({ ...base(), status: 'error', reason: 'blob_missing', error: `blob ${m.hash} not found for ${m.path}` });
      }
    }
    if (!main) return finish({ ...base(), status: 'error', reason: 'bad_path', error: `main file ${req.mainPath} is not in the manifest` });

    const prev = this.#warm.get(req.projectId);
    const cold = !prev || prev.compiler !== req.compiler || prev.mainPath !== req.mainPath || prev.memoize !== req.memoize;
    let filesWritten = 0;
    for (const m of req.manifest) if (cold || prev?.files.get(m.path) !== m.hash) filesWritten++;
    const warm: WarmState = {
      files: new Map(req.manifest.map(m => [m.path, m.hash])), compiler: req.compiler, mainPath: req.mainPath, memoize: req.memoize,
      mainText, externs: prev?.externs ?? 0,   // *.memo.dir/ survives a cold start (§6.7); dropProject clears it
    };
    this.#warm.set(req.projectId, warm);
    const syncMs = 0;
    const d = parseDirectives(mainText);

    // ---- format cache (§6.11) ----
    let format: JobResult['format'];
    let usedFormat = false;
    if (req.formatPolicy === 'off') {
      format = { state: 'disabled', key: null, hint: req.includeOnly?.length ? 'include_only' : 'policy_off' };
    } else {
      const split = splitPreamble(mainText, req.compiler);
      if (split.state !== 'ok') {
        format = { state: split.state, key: null, hint: split.hint };
      } else {
        const cached = this.#formatCache.get(split.baseKey);
        if (cached?.status === 'ok' && d.fmt === 'badfmt') {
          // The format is broken: fall back to a run without it in the same job and remember the failure.
          this.#formatCache.set(split.baseKey, { status: 'failed', at: this.#now() });
          format = { state: 'fallback', key: split.baseKey, hint: null };
        } else if (cached?.status === 'ok') {
          format = { state: 'used', key: split.baseKey, hint: null };
          usedFormat = true;
        } else if (cached?.status === 'failed' && this.#now() - cached.at < FORMAT_FAILED_TTL_MS) {
          format = { state: 'failed', key: split.baseKey, hint: null };
        } else {
          format = { state: 'missing', key: split.baseKey, hint: null };
        }
      }
    }

    // ---- the "engine" ----
    const delay = d.delayMs ?? (req.stage === 'fast' ? 50 : 150);
    const timedOut = d.outcome === 'timeout' || delay >= req.limits.timeoutMs;
    const completed = await sleep(timedOut ? req.limits.timeoutMs : delay, signal);
    const common = { coldStart: cold, format, timings: { ...base().timings, syncMs, filesWritten } };
    if (!completed) return finish({ ...base(), ...common, status: 'cancelled', reason: 'killed' });
    if (timedOut) return finish({ ...base(), ...common, status: 'timeout' });

    const outDir = join(this.#o.buildsDir, req.outDir);
    await mkdir(outDir, { recursive: true, mode: 0o770 });
    const mainBase = basename(req.mainPath);
    const memoize = req.memoize
      ? { injected: !loadsMemoize(mainText), extracted: Math.max(0, (d.memoize ?? 0) - warm.externs), error: null }
      : null;
    if (memoize) warm.externs = Math.max(warm.externs, d.memoize ?? 0);
    const scan = { errors: d.errors.length, warnings: d.warnings.length, passes: req.stage === 'full' ? 2 : 1 };
    const logOf = (pdf: { pages: number; bytes: number } | null, truncated = false) =>
      fakeLog({ mainBase, mainText, directives: d, compiler: req.compiler, stage: req.stage, pdf, usedFormat, truncated });

    if (d.oom || d.outcome === 'crash' || d.outcome === 'failed') {
      await writeFile(join(outDir, 'output.log'), logOf(null, d.oom || d.outcome === 'crash'));
      return finish({
        ...base(), ...common, memoize, scan, artifacts: ['output.log'],
        reason: d.oom ? 'oom' : null, exitCode: d.oom ? null : d.outcome === 'crash' ? 139 : 1,
      });
    }

    const pages = fakePages(mainText);
    const pdf = fakePdf(pages, manifestDigest12(req.manifest), req.stage);
    const files: Array<[Artifact, Uint8Array | string]> = [
      ['output.pdf', pdf],
      ['output.log', logOf({ pages: pages.length, bytes: pdf.byteLength })],
      ['output.synctex.gz', fakeSynctexGz(req.mainPath, mainText)],
      ['output.aux', '\\relax \n'],
    ];
    for (const [name, bytes] of files) await writeFile(join(outDir, name), bytes);
    return finish({
      ...base(), ...common, memoize, scan, hasPdf: true, artifacts: files.map(([n]) => n), exitCode: d.errors.length ? 1 : 0,
    });
  }
}

/** Resolves true after `ms`, or false as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
