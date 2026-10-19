// The port-0 start of labtex-worker (worker-process.ts): finding the bound address in the worker's JSON log.

import { spawn } from 'node:child_process';
import { describe, expect, test } from 'vitest';
import { workerListenAddress, workerListening } from './worker-process.ts';

const line = (fields: Record<string, unknown>) => JSON.stringify({ timestamp: 't', level: 'INFO', fields, target: 'labtex_worker::api' });

describe('workerListenAddress', () => {
  test('reads the listening line the worker writes, and nothing else', () => {
    expect(workerListenAddress(line({ message: 'labtex-worker listening', listen: '127.0.0.1:41234', slots: 2 }))).toBe('127.0.0.1:41234');
    expect(workerListenAddress(line({ message: 'labtex-worker listening', listen: '[::1]:5000' }))).toBe('[::1]:5000');
    for (const other of [
      line({ message: 'job finished', listen: '127.0.0.1:1' }),
      line({ message: 'labtex-worker listening', listen: '127.0.0.1:0' }),     // not bound yet: never a usable port
      line({ message: 'labtex-worker listening' }),
      line({ message: 'labtex-worker listening', listen: 'http://127.0.0.1:80/x' }),
      'labtex-worker listening 127.0.0.1:1234', '', 'null', '{',
    ]) {
      expect(workerListenAddress(other), other).toBeNull();
    }
  });
});

/** A stand-in worker: prints `lines` on stdout, then stays up (or exits with `exitCode`). */
function fakeWorker(lines: string[], exitCode?: number) {
  const script = `for (const l of ${JSON.stringify(lines)}) console.log(l); ${exitCode === undefined ? 'setInterval(() => {}, 1000);' : `process.exit(${exitCode});`}`;
  return spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
}

describe('workerListening', () => {
  test('resolves with the URL of the address the worker bound; every line is passed on', async () => {
    const child = fakeWorker(['{"fields":{"message":"starting"}}', line({ message: 'labtex-worker listening', listen: '127.0.0.1:45678' }), 'after']);
    const seen: string[] = [];
    try {
      expect(await workerListening(child, { timeoutMs: 10_000, onLine: l => seen.push(l) })).toBe('http://127.0.0.1:45678');
      await new Promise(r => setTimeout(r, 100));
      expect(seen).toHaveLength(3);
      expect(seen.at(-1)).toBe('after');
    } finally {
      child.kill('SIGKILL');
    }
  });

  test('rejects when the worker exits first, or does not listen in time', async () => {
    const exits = fakeWorker(['{"fields":{"message":"config error"}}'], 2);
    await expect(workerListening(exits, { timeoutMs: 10_000, diagnostics: () => 'bad config' }))
      .rejects.toThrow(/labtex-worker exited \(2\) before it listened: bad config/);
    const silent = fakeWorker([]);
    try {
      await expect(workerListening(silent, { timeoutMs: 200 })).rejects.toThrow(/did not listen within 200 ms/);
    } finally {
      silent.kill('SIGKILL');
    }
  });
});
