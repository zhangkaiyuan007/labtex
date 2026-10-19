// Main-thread side of zip import / export (ARCH §11 WP3). The work happens in a worker thread
// (zip-worker.ts), one per operation; the archive's buffer is transferred, not copied.

import { isMarkedAsUntransferable, Worker } from 'node:worker_threads';
import { HttpError } from '@labtex/shared';
import type { ZipEntry, ZipLimits } from './zip-format.ts';
import type { ZipRequest, ZipResponse } from './zip-worker.ts';

const WORKER_URL = new URL('./zip-worker.ts', import.meta.url);

type Pending = { resolve(r: ZipResponse & { ok: true }): void; reject(e: Error): void };

/**
 * An ArrayBuffer holding exactly `bytes` that may be transferred to the worker: the view's own buffer when it
 * covers all of it, a copy otherwise. Node Buffers often sit in a shared pool, which is marked untransferable
 * (postMessage would throw DataCloneError), and a view on a larger buffer would hand over unrelated memory.
 */
function transferable(bytes: Uint8Array): ArrayBuffer {
  const buf = bytes.buffer;
  if (buf instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === buf.byteLength && !isMarkedAsUntransferable(buf)) return buf;
  return new Uint8Array(bytes).buffer;
}

/** A worker thread speaking the zip-worker.ts protocol. */
class ZipWorker {
  readonly #worker = new Worker(WORKER_URL);
  readonly #pending = new Map<number, Pending>();
  #seq = 0;
  #dead: Error | null = null;

  constructor() {
    this.#worker.on('message', (res: ZipResponse) => {
      const p = this.#pending.get(res.id);
      if (!p) return;
      this.#pending.delete(res.id);
      if (res.ok) p.resolve(res);
      else p.reject(res.error.code === 'internal' ? new Error(res.error.message) : new HttpError(res.error.code, res.error.message, res.error.details));
    });
    const fail = (err: Error) => {
      this.#dead = err;
      for (const p of this.#pending.values()) p.reject(err);
      this.#pending.clear();
    };
    this.#worker.on('error', fail);
    this.#worker.on('exit', code => fail(new Error(`zip worker exited (${code})`)));
  }

  call(req: Omit<ZipRequest, 'id'>, transfer: ArrayBuffer[] = []): Promise<ZipResponse & { ok: true }> {
    if (this.#dead) return Promise.reject(this.#dead);
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#worker.postMessage({ ...req, id } as ZipRequest, transfer);
    });
  }

  close(): void {
    void this.#worker.terminate();
  }
}

export interface ZipReader {
  /** Every entry of the archive, checked against the limits (directories included). */
  readonly entries: readonly ZipEntry[];
  /** Inflates entry `index` (real bytes counted against the limits). */
  read(index: number): Promise<Uint8Array>;
  close(): void;
}

/**
 * Opens an archive for import. `zip` is transferred to the worker when it can be (its buffer is then detached).
 * Throws HttpError 422 / 413 for archives the limits refuse.
 */
export async function openZip(zip: Uint8Array, limits: ZipLimits): Promise<ZipReader> {
  const w = new ZipWorker();
  try {
    const own = transferable(zip);
    const { entries } = await w.call({ op: 'open', zip: own, limits } as Omit<ZipRequest, 'id'>, [own]);
    return {
      entries: entries!,
      async read(index) {
        const { bytes, length } = await w.call({ op: 'read', index } as Omit<ZipRequest, 'id'>);
        return new Uint8Array(bytes!, 0, length);
      },
      close: () => w.close(),
    };
  } catch (err) {
    w.close();
    throw err;
  }
}

/** Builds a zip of `files` (paths as given, deflate level 6). The inputs are transferred when they can be. */
export async function buildZip(files: Array<{ path: string; bytes: Uint8Array; mtime: number }>): Promise<Uint8Array> {
  const w = new ZipWorker();
  try {
    const payload = files.map(f => ({
      path: f.path,
      data: transferable(f.bytes),
      mtime: f.mtime,
    }));
    const { zip } = await w.call({ op: 'build', files: payload } as Omit<ZipRequest, 'id'>, [...new Set(payload.map(p => p.data))]);
    return new Uint8Array(zip!);
  } finally {
    w.close();
  }
}
