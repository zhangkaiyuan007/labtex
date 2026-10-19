// A worker_threads helper for the CPU-heavy parsing that must not block core's event loop (ARCH §6.12,
// §6.14): logs over 1 MiB, SyncTeX files over 2 MiB, and SyncTeX prewarming. One thread, created on first
// use and unref'd so it never keeps the process alive; tasks are queued in it. A crashed thread fails its
// pending tasks and is replaced on the next call.

import { Worker } from 'node:worker_threads';
import type { CompileLogInput, CompileLogResult } from '@labtex/shared/latex';
import { log } from '../log.ts';
import type { SynctexData } from './synctex/parse.ts';
import { SynctexUnreadableError } from './synctex/read.ts';

export type ThreadTask =
  | { kind: 'synctex'; path: string }
  | { kind: 'log'; input: CompileLogInput };

export type ThreadReply =
  | { id: number; ok: true; kind: 'synctex'; data: SynctexData }
  | { id: number; ok: true; kind: 'log'; data: CompileLogResult }
  | { id: number; ok: false; error: string; /** a SynctexUnreadableError in the thread */ unreadable: boolean };

interface Waiting { resolve(v: unknown): void; reject(e: Error): void }

export class ThreadPool {
  #worker: Worker | null = null;
  #seq = 0;
  readonly #waiting = new Map<number, Waiting>();
  #closed = false;

  parseSynctex(path: string): Promise<SynctexData> {
    return this.#run({ kind: 'synctex', path }) as Promise<SynctexData>;
  }

  parseLog(input: CompileLogInput): Promise<CompileLogResult> {
    return this.#run({ kind: 'log', input }) as Promise<CompileLogResult>;
  }

  async close(): Promise<void> {
    this.#closed = true;
    const w = this.#worker;
    this.#worker = null;
    this.#failAll(new Error('thread pool closed'));
    if (w) await w.terminate();
  }

  #run(task: ThreadTask): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error('thread pool closed'));
    const id = ++this.#seq;
    const w = this.#ensure();
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      w.ref();
      w.postMessage({ id, task });
    });
  }

  #ensure(): Worker {
    if (this.#worker) return this.#worker;
    const w = new Worker(new URL('./thread-worker.ts', import.meta.url));
    w.unref();
    w.on('message', (msg: ThreadReply) => {
      const waiting = this.#waiting.get(msg.id);
      if (!waiting) return;
      this.#waiting.delete(msg.id);
      if (this.#waiting.size === 0) w.unref();
      if (msg.ok) waiting.resolve(msg.data);
      else waiting.reject(msg.unreadable ? new SynctexUnreadableError(msg.error) : new Error(msg.error));
    });
    w.on('error', err => {
      log.error('compile: parser thread failed', { err });
      if (this.#worker === w) this.#worker = null;
      this.#failAll(err instanceof Error ? err : new Error(String(err)));
    });
    w.on('exit', code => {
      if (this.#worker === w) this.#worker = null;
      if (this.#waiting.size) this.#failAll(new Error(`parser thread exited (${code})`));
    });
    this.#worker = w;
    return w;
  }

  #failAll(err: Error): void {
    const all = [...this.#waiting.values()];
    this.#waiting.clear();
    for (const w of all) w.reject(err);
  }
}
