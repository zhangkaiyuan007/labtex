// Starting labtex-worker for tests and the e2e harness (e2e/harness/server.mjs) on port 0: with
// `listen: "127.0.0.1:0"` the kernel picks a free port when the worker binds, and the worker names the address it
// bound in its "labtex-worker listening" log line (crates/labtex-worker/src/api.rs, JSON lines on stdout). No
// "find a free port, then hand it over" step that another process on this shared machine could win in between.

import type { ChildProcess } from 'node:child_process';

/** The address (`127.0.0.1:41234`) in a "labtex-worker listening" JSON log line; null for any other line. */
export function workerListenAddress(line: string): string | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  const fields = (v as { fields?: { message?: unknown; listen?: unknown } } | null)?.fields;
  if (fields?.message !== 'labtex-worker listening' || typeof fields.listen !== 'string') return null;
  return /^[^\s/]+:[1-9]\d*$/.test(fields.listen) ? fields.listen : null;
}

export interface WorkerListeningOptions {
  timeoutMs: number;
  /** Every stdout line, before and after the listening one (e.g. to forward the log). */
  onLine?: (line: string) => void;
  /** Appended to the error when the worker exits or times out first (its stderr, say). */
  diagnostics?: () => string;
}

/**
 * Follows `child`'s stdout until the worker logs where it listens, and resolves with `http://<address>`. Rejects
 * when the worker exits or `timeoutMs` passes first. stdout keeps being read afterwards, so the worker never
 * blocks on a full pipe.
 */
export function workerListening(child: ChildProcess, opts: WorkerListeningOptions): Promise<string> {
  const stdout = child.stdout;
  if (!stdout) return Promise.reject(new Error('workerListening needs the worker\'s stdout as a pipe'));
  return new Promise((resolve, reject) => {
    let buf = '';
    let settled = false;
    const done = (err: Error | null, url?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      if (err) reject(err);
      else resolve(url!);
    };
    const detail = () => {
      const d = opts.diagnostics?.() ?? '';
      return d === '' ? '' : `: ${d}`;
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      done(new Error(`labtex-worker exited (${signal ?? code}) before it listened${detail()}`));
    const timer = setTimeout(() => done(new Error(`labtex-worker did not listen within ${opts.timeoutMs} ms${detail()}`)), opts.timeoutMs);
    child.once('exit', onExit);
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        opts.onLine?.(line);
        const address = settled ? null : workerListenAddress(line);
        if (address) done(null, `http://${address}`);
      }
    });
  });
}
