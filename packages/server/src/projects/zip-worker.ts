// Worker thread for zip import and export (ARCH §11 WP3: inflating and deflating never block core's event
// loop). The main thread talks to it through projects/zip.ts:
//
//   { id, op: 'open', zip, limits }  → { id, ok, entries }   the archive (transferred) is kept for 'read'
//   { id, op: 'read', index }        → { id, ok, bytes, length }  one inflated entry: the first `length` bytes
//                                                                   of `bytes` (transferred back)
//   { id, op: 'build', files }       → { id, ok, zip }       a new archive of the given files
//
// Entries are pulled one at a time, so memory holds the archive plus one entry, never the whole content.

import { isMarkedAsUntransferable, parentPort } from 'node:worker_threads';
import { zipSync, type Zippable } from 'fflate';
import {
  checkEntries, inflateEntry, inspectNested, maxRecordsOf, readCentralDirectory, ZipError, type ZipEntry, type ZipLimits,
} from './zip-format.ts';

export type ZipRequest =
  | { id: number; op: 'open'; zip: ArrayBuffer; limits: ZipLimits }
  | { id: number; op: 'read'; index: number }
  | { id: number; op: 'build'; files: Array<{ path: string; data: ArrayBuffer; mtime: number }> };

export type ZipResponse =
  | { id: number; ok: true; entries?: ZipEntry[]; bytes?: ArrayBuffer; length?: number; zip?: ArrayBuffer }
  | { id: number; ok: false; error: { code: 'invalid' | 'too_large' | 'internal'; message: string; details?: Record<string, unknown> } };

let archive: Uint8Array | null = null;
let entries: ZipEntry[] = [];
let limits: ZipLimits | null = null;
const budget = { remaining: 0 };

function handle(req: ZipRequest): { res: ZipResponse; transfer: ArrayBuffer[] } {
  switch (req.op) {
    case 'open': {
      archive = new Uint8Array(req.zip);
      limits = req.limits;
      entries = readCentralDirectory(archive, maxRecordsOf(limits));
      checkEntries(archive, entries, limits);
      budget.remaining = limits.maxTotalBytes;
      return { res: { id: req.id, ok: true, entries }, transfer: [] };
    }
    case 'read': {
      const e = entries[req.index];
      if (!archive || !limits || !e) throw new Error(`no entry ${req.index}`);
      const out = inflateEntry(archive, e, limits, budget);
      inspectNested(out, limits, budget);
      // The whole backing buffer goes back (inflateEntry's may be a byte longer than the content); a small
      // output lives in Node's shared Buffer pool, which cannot be transferred, and is copied instead.
      const own = out.byteOffset === 0 && out.buffer instanceof ArrayBuffer && !isMarkedAsUntransferable(out.buffer);
      const bytes = own ? out.buffer as ArrayBuffer : new Uint8Array(out).buffer;   // a copy (Buffer#slice is a view)
      return { res: { id: req.id, ok: true, bytes, length: out.byteLength }, transfer: [bytes] };
    }
    case 'build': {
      const files: Zippable = {};
      for (const f of req.files) files[f.path] = [new Uint8Array(f.data), { mtime: f.mtime }];
      const zip = zipSync(files, { level: 6 });
      return { res: { id: req.id, ok: true, zip: zip.buffer }, transfer: [zip.buffer] };
    }
  }
}

parentPort?.on('message', (req: ZipRequest) => {
  try {
    const { res, transfer } = handle(req);
    parentPort!.postMessage(res, transfer);
  } catch (err) {
    const error = err instanceof ZipError
      ? { code: err.code, message: err.message, details: err.details }
      : { code: 'internal' as const, message: err instanceof Error ? err.message : String(err) };
    parentPort!.postMessage({ id: req.id, ok: false, error } satisfies ZipResponse);
  }
});
