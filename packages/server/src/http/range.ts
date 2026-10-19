// Binary responses (ARCH §4.1, §6.12): PDFs, raw project files, attachments, zips, history files.
// They are not in the Api table; their routes call sendFile() / sendBytes(), which handle:
//   - Range (a single `bytes=a-b`, `a-` or `-n`; anything else → the whole file, as RFC 9110 allows),
//     206 with Content-Range, 416 when unsatisfiable, If-Range;
//   - ETag / If-None-Match → 304;
//   - X-Content-Type-Options: nosniff on every response;
//   - user-uploaded content (`userContent: true`): anything but png/jpeg/gif/webp images and PDF is
//     forced to download and sandboxed (Content-Disposition: attachment + CSP: sandbox);
//   - Content-Disposition with an ASCII fallback and an RFC 5987 UTF-8 name.
// sendFile() never follows a symbolic link in the last path component and serves regular files only;
// files the worker wrote (builds/, §6.7, §6.12) can also be held to "one link" and to a root directory,
// so a symlinked or hard-linked artifact cannot make core serve labtex.db or worker.secret.

import { constants, createReadStream } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { dirname, sep } from 'node:path';
import { Readable } from 'node:stream';
import { HttpError } from '@labtex/shared';

export interface SendOptions {
  contentType: string;
  etag?: string;                                 // the full header value, quotes included: '"<buildId>-output.pdf"'
  cacheControl?: string;
  /** Suggested file name; with `disposition` (default 'inline') it becomes Content-Disposition. */
  filename?: string;
  disposition?: 'inline' | 'attachment';
  /** Uploaded by a user: apply the §4.1 download/sandbox rule for unsafe types. */
  userContent?: boolean;
  lastModified?: Date;
  /** sendFile: refuse a file with more than one hard link (worker-written artifacts, §6.7). */
  singleLink?: boolean;
  /** sendFile: the file's real directory must be this directory or below it (symlinked directories). */
  within?: string;
}

/** Types a browser may render inline from user uploads (§4.1). */
const SAFE_INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf']);

export function isSafeInlineType(contentType: string): boolean {
  return SAFE_INLINE_TYPES.has(contentType.split(';')[0]!.trim().toLowerCase());
}

/**
 * `Content-Disposition` per §4.1: `filename` is an ASCII fallback (non-printable-ASCII, `"` and `\`
 * become `_`), `filename*` carries the original UTF-8 name.
 */
export function contentDisposition(kind: 'inline' | 'attachment', filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(filename)}`;
}

function encodeRfc5987(s: string): string {
  return encodeURIComponent(s).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export type ByteRange = { start: number; end: number };

/**
 * Parses a Range header against a body of `size` bytes. null = ignore it and send everything (absent,
 * malformed, multi-range, or not in bytes); 'unsatisfiable' = 416.
 */
export function parseRange(header: string | null | undefined, size: number): ByteRange | 'unsatisfiable' | null {
  if (!header) return null;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return null;
  const [, a, b] = m as unknown as [string, string, string];
  if (a === '' && b === '') return null;
  if (a === '') {
    const n = Number(b);                         // suffix: the last n bytes
    if (n === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  const end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  if (b !== '' && Number(b) < start) return null; // invalid range spec: ignore the header
  if (start >= size) return 'unsatisfiable';
  return { start, end };
}

function baseHeaders(o: SendOptions): Headers {
  const h = new Headers({
    'Content-Type': o.contentType,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
  });
  if (o.etag) h.set('ETag', o.etag);
  if (o.cacheControl) h.set('Cache-Control', o.cacheControl);
  if (o.lastModified) h.set('Last-Modified', o.lastModified.toUTCString());
  let disposition = o.disposition;
  if (o.userContent && !isSafeInlineType(o.contentType)) {
    disposition = 'attachment';
    h.set('Content-Security-Policy', 'sandbox');
  }
  if (o.filename !== undefined) h.set('Content-Disposition', contentDisposition(disposition ?? 'inline', o.filename));
  else if (disposition === 'attachment') h.set('Content-Disposition', 'attachment');
  return h;
}

function etagMatches(header: string | null | undefined, etag: string | undefined): boolean {
  if (!header || !etag) return false;
  if (header.trim() === '*') return true;
  const bare = etag.replace(/^W\//, '');
  return header.split(',').some(t => t.trim().replace(/^W\//, '') === bare);
}

/** Decides status and range for a body of `size` bytes; the caller supplies the bytes. */
function plan(req: Request, size: number, o: SendOptions):
  { status: 200 | 206 | 304 | 416; range: ByteRange | null; headers: Headers } {
  const headers = baseHeaders(o);
  if (etagMatches(req.headers.get('If-None-Match'), o.etag)) return { status: 304, range: null, headers };

  let rangeHeader = req.headers.get('Range');
  const ifRange = req.headers.get('If-Range');
  if (rangeHeader && ifRange && !(o.etag && ifRange.trim() === o.etag)) rangeHeader = null; // representation changed
  const range = parseRange(rangeHeader, size);
  if (range === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${size}`);
    return { status: 416, range: null, headers };
  }
  if (range) {
    headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    headers.set('Content-Length', String(range.end - range.start + 1));
    return { status: 206, range, headers };
  }
  headers.set('Content-Length', String(size));
  return { status: 200, range: null, headers };
}

/**
 * Streams a file from disk. Throws HttpError 404 when it does not exist, is not a regular file, is a
 * symbolic link, or breaks the `singleLink` / `within` rules. The checks and the read use one file
 * descriptor, so the file cannot be swapped between them.
 */
export async function sendFile(req: Request, path: string, o: SendOptions): Promise<Response> {
  const notFound = () => new HttpError('not_found', '文件不存在');
  if (o.within !== undefined) {
    let dir: string;
    let root: string;
    try {
      [dir, root] = await Promise.all([realpath(dirname(path)), realpath(o.within)]);
    } catch {
      throw notFound();
    }
    if (dir !== root && !dir.startsWith(root.endsWith(sep) ? root : root + sep)) throw notFound();
  }
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw notFound();
  }
  let size: number;
  let mtime: Date;
  try {
    const st = await fh.stat();
    if (!st.isFile() || (o.singleLink && st.nlink !== 1)) throw new Error('not servable');
    size = st.size;
    mtime = st.mtime;
  } catch {
    await fh.close();
    throw notFound();
  }
  const p = plan(req, size, { lastModified: mtime, ...o });
  if (p.status === 304 || p.status === 416 || req.method === 'HEAD') {
    await fh.close();
    return new Response(null, { status: p.status, headers: p.headers });
  }
  // The stream owns the descriptor from here and closes it when done or cancelled.
  const stream = createReadStream('', { fd: fh, autoClose: true, ...(p.range ? { start: p.range.start, end: p.range.end } : {}) });
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status: p.status, headers: p.headers });
}

/** Sends bytes already in memory (generated zips, small blobs). */
export function sendBytes(req: Request, bytes: Uint8Array, o: SendOptions): Response {
  const p = plan(req, bytes.byteLength, o);
  if (p.status === 304 || p.status === 416 || req.method === 'HEAD') {
    return new Response(null, { status: p.status, headers: p.headers });
  }
  const body = p.range ? bytes.subarray(p.range.start, p.range.end + 1) : bytes;
  return new Response(body, { status: p.status, headers: p.headers });
}
