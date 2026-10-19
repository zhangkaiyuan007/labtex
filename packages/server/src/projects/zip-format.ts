// ZIP reading for project import (ARCH §11 WP3): the central directory is parsed and checked before a
// single byte is inflated, and the inflation itself counts real bytes, because a central directory can lie.
//
// Rejected (ZipError, shown to the user):
//   - more file entries than limits.maxImportFiles, or more directory entries than that (each becomes a
//     `files` row too); a central directory that claims more than both together is refused before parsing;
//   - a declared total above 10 × maxUploadMb, an entry above maxUploadMb;
//   - an entry whose declared compression ratio exceeds 100, once it is larger than RATIO_MIN_BYTES — a tiny
//     file of zeros is no bomb (inflation never goes past the declared size, so the real ratio is bounded too);
//   - entries whose data overlap (the "overlapping files" bomb), symbolic links (external attributes'
//     file type 0xA000), encryption, compression methods other than stored / deflate;
//   - an inflated size or CRC-32 that differs from the central directory.
// Pure functions over a Uint8Array: the worker thread (zip-worker.ts) runs them, the tests call them
// directly. node:zlib inflates (into a buffer of bounded size, see inflateEntry) and supplies crc32.

import { crc32, inflateRawSync } from 'node:zlib';

export interface ZipLimits {
  /** File entries; directory entries are capped at the same number, separately. */
  maxEntries: number;
  /** One entry, inflated. */
  maxEntryBytes: number;
  /** All entries together, inflated. */
  maxTotalBytes: number;
  /** inflated / compressed above this is refused … */
  maxRatio: number;
  /** … for entries larger than this. */
  ratioMinBytes: number;
}

export const ZIP_MAX_RATIO = 100;
export const RATIO_MIN_BYTES = 64 * 1024;

export class ZipError extends Error {
  override readonly name = 'ZipError';
  readonly code: 'invalid' | 'too_large';
  readonly details: Record<string, unknown>;
  constructor(code: 'invalid' | 'too_large', message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export interface ZipEntry {
  index: number;
  /** Name as stored (decoded: UTF-8, Info-ZIP Unicode path, or GB18030 for legacy Windows archives). */
  name: string;
  isDir: boolean;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  externalAttrs: number;
}

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;

const corrupt = (what: string) => new ZipError('invalid', `压缩包已损坏或不是 zip 文件（${what}）`);

function u16(b: DataView, at: number): number {
  if (at + 2 > b.byteLength) throw corrupt('越界');
  return b.getUint16(at, true);
}
function u32(b: DataView, at: number): number {
  if (at + 4 > b.byteLength) throw corrupt('越界');
  return b.getUint32(at, true);
}
function u64(b: DataView, at: number): number {
  if (at + 8 > b.byteLength) throw corrupt('越界');
  const v = b.getBigUint64(at, true);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw corrupt('ZIP64 字段过大');
  return Number(v);
}

/**
 * Parses the central directory (with ZIP64 support). Throws ZipError for anything malformed, and (too_large)
 * when the directory declares more than `maxEntries` records — before a single one is parsed, so a 100 MB
 * archive of a million empty entries costs no more than reading its end record.
 */
export function readCentralDirectory(buf: Uint8Array, maxEntries = Number.POSITIVE_INFINITY): ZipEntry[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // The end-of-central-directory record: the last signature within the final 22 + 65535 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw corrupt('找不到目录');
  let count = u16(view, eocd + 10);
  let cdSize = u32(view, eocd + 12);
  let cdOffset = u32(view, eocd + 16);
  if (count === MAX16 || cdSize === MAX32 || cdOffset === MAX32) {
    const loc = eocd - 20;
    if (loc < 0 || u32(view, loc) !== SIG_ZIP64_LOCATOR) throw corrupt('ZIP64 定位记录');
    const z = u64(view, loc + 8);
    if (u32(view, z) !== SIG_ZIP64_EOCD) throw corrupt('ZIP64 目录记录');
    count = u64(view, z + 32);
    cdSize = u64(view, z + 40);
    cdOffset = u64(view, z + 48);
  }
  if (cdOffset + cdSize > buf.length) throw corrupt('目录越界');
  if (count > maxEntries) {
    throw new ZipError('too_large', `压缩包里的条目（文件和文件夹）超过 ${maxEntries} 个`, { entries: count, maxEntries });
  }

  const entries: ZipEntry[] = [];
  let at = cdOffset;
  for (let index = 0; index < count; index++) {
    if (u32(view, at) !== SIG_CENTRAL) throw corrupt('目录项');
    const flags = u16(view, at + 8);
    const method = u16(view, at + 10);
    const crc = u32(view, at + 16);
    let compressedSize = u32(view, at + 20);
    let uncompressedSize = u32(view, at + 24);
    const nameLen = u16(view, at + 28);
    const extraLen = u16(view, at + 30);
    const commentLen = u16(view, at + 32);
    const externalAttrs = u32(view, at + 38);
    let localOffset = u32(view, at + 42);
    const nameStart = at + 46;
    const extraStart = nameStart + nameLen;
    const next = extraStart + extraLen + commentLen;
    if (next > buf.length) throw corrupt('目录项越界');
    const rawName = buf.subarray(nameStart, extraStart);
    const extra = buf.subarray(extraStart, extraStart + extraLen);

    let unicodeName: string | null = null;
    forEachExtra(extra, (id, data) => {
      if (id === 0x0001) {
        // ZIP64: the 8-byte values present are those whose 32-bit field is 0xFFFFFFFF, in this order.
        const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
        let p = 0;
        if (uncompressedSize === MAX32) { uncompressedSize = u64(d, p); p += 8; }
        if (compressedSize === MAX32) { compressedSize = u64(d, p); p += 8; }
        if (localOffset === MAX32) { localOffset = u64(d, p); p += 8; }
      } else if (id === 0x7075 && data.length > 5 && data[0] === 1) {
        // Info-ZIP Unicode Path: version 1, CRC-32 of the raw name, then the UTF-8 name.
        const nameCrc = new DataView(data.buffer, data.byteOffset).getUint32(1, true);
        if (nameCrc === crc32(rawName)) unicodeName = decodeUtf8(data.subarray(5));
      }
    });

    const name = unicodeName ?? decodeName(rawName, (flags & 0x0800) !== 0);
    entries.push({
      index, name, isDir: name.endsWith('/'), method, flags, crc32: crc, compressedSize, uncompressedSize, localOffset, externalAttrs,
    });
    at = next;
  }
  return entries;
}

function forEachExtra(extra: Uint8Array, cb: (id: number, data: Uint8Array) => void): void {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  for (let p = 0; p + 4 <= extra.length; ) {
    const id = view.getUint16(p, true);
    const len = view.getUint16(p + 2, true);
    if (p + 4 + len > extra.length) return;   // a truncated extra block: ignore the rest
    cb(id, extra.subarray(p + 4, p + 4 + len));
    p += 4 + len;
  }
}

function decodeUtf8(b: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return null;
  }
}

/**
 * Entry names: UTF-8 when flagged; otherwise ASCII, or UTF-8 written without the flag (many tools), or —
 * the Windows "send to compressed folder" case in a Chinese locale — GB18030.
 */
function decodeName(raw: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag) return decodeUtf8(raw) ?? new TextDecoder('utf-8').decode(raw);
  if (raw.every(b => b < 0x80)) return new TextDecoder('latin1').decode(raw);
  return decodeUtf8(raw) ?? new TextDecoder('gb18030').decode(raw);
}

/** Most central directory records an archive may declare: files and directories, each up to maxEntries. */
export const maxRecordsOf = (limits: ZipLimits) => 2 * limits.maxEntries;

/** Checks the central directory against `limits` before anything is inflated. */
export function checkEntries(buf: Uint8Array, entries: readonly ZipEntry[], limits: ZipLimits): void {
  let files = 0;
  for (const e of entries) if (!e.isDir) files++;
  const dirs = entries.length - files;
  if (files > limits.maxEntries) {
    throw new ZipError('too_large', `压缩包里的文件超过 ${limits.maxEntries} 个`, { files, maxFiles: limits.maxEntries });
  }
  // Directory entries cost a `files` row each just like files (and a row in every GET of the project).
  if (dirs > limits.maxEntries) {
    throw new ZipError('too_large', `压缩包里的文件夹超过 ${limits.maxEntries} 个`, { folders: dirs, maxFolders: limits.maxEntries });
  }
  let total = 0;
  const ranges: Array<{ start: number; end: number; name: string }> = [];
  for (const e of entries) {
    if ((e.flags & 0x0001) !== 0) throw new ZipError('invalid', `压缩包里有加密的文件：${e.name}`, { path: e.name });
    // The file type in the high 16 bits of the external attributes (Unix st_mode): 0xA000 is a symlink.
    if (((e.externalAttrs >>> 16) & 0xf000) === 0xa000) {
      throw new ZipError('invalid', `压缩包里有符号链接：${e.name}`, { path: e.name, problem: 'symlink' });
    }
    if (e.isDir) continue;
    if (e.method !== 0 && e.method !== 8) {
      throw new ZipError('invalid', `不支持的压缩方式（${e.method}）：${e.name}`, { path: e.name });
    }
    if (e.uncompressedSize > limits.maxEntryBytes) {
      throw new ZipError('too_large', `文件 ${e.name} 解压后超过单个文件的上限`, { path: e.name, maxBytes: limits.maxEntryBytes });
    }
    if (ratioTooHigh(e.uncompressedSize, e.compressedSize, limits)) {
      throw new ZipError('invalid', `文件 ${e.name} 的压缩比异常（压缩包炸弹？）`, { path: e.name, problem: 'ratio' });
    }
    total += e.uncompressedSize;
    if (total > limits.maxTotalBytes) {
      throw new ZipError('too_large', '压缩包解压后的总大小超过上限', { maxBytes: limits.maxTotalBytes });
    }
    const start = dataStart(buf, e);
    ranges.push({ start, end: start + e.compressedSize, name: e.name });
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i]!.start < ranges[i - 1]!.end) {
      throw new ZipError('invalid', `压缩包里的文件数据互相重叠（压缩包炸弹？）：${ranges[i]!.name}`, { problem: 'overlap' });
    }
  }
}

function ratioTooHigh(inflated: number, compressed: number, limits: ZipLimits): boolean {
  return inflated > limits.ratioMinBytes && inflated > Math.max(compressed, 1) * limits.maxRatio;
}

/** Offset of an entry's compressed data (after its local header, whose lengths may differ from the central ones). */
export function dataStart(buf: Uint8Array, e: ZipEntry): number {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (u32(view, e.localOffset) !== SIG_LOCAL) throw corrupt(`本地文件头 ${e.name}`);
  const start = e.localOffset + 30 + u16(view, e.localOffset + 26) + u16(view, e.localOffset + 28);
  if (start + e.compressedSize > buf.length) throw corrupt(`文件数据越界 ${e.name}`);
  return start;
}

/**
 * Inflates one entry, counting real output: more than the declared size (or the per-entry limit, the
 * remaining total budget) aborts at once. `budget.remaining` is decreased by the output.
 *
 * Memory: zlib inflates straight into one buffer of the allowed size (+1 byte to notice an overrun) and
 * stops when it is full — the output is never assembled from pieces, so an entry costs its own size and a
 * lying one no more than the size it claimed. The returned view may sit on a buffer one byte longer.
 * Since the declared size has passed the ratio check, the real ratio cannot exceed it either.
 */
export function inflateEntry(buf: Uint8Array, e: ZipEntry, limits: ZipLimits, budget: { remaining: number }): Uint8Array {
  const start = dataStart(buf, e);
  const data = buf.subarray(start, start + e.compressedSize);
  const allowed = Math.min(e.uncompressedSize, limits.maxEntryBytes, budget.remaining);
  const overTotal = () => new ZipError('too_large', '压缩包解压后的总大小超过上限', { maxBytes: limits.maxTotalBytes });
  let out: Uint8Array;
  if (e.method === 0) {
    if (e.compressedSize !== e.uncompressedSize) throw corrupt(`存储大小不一致 ${e.name}`);
    if (e.uncompressedSize > allowed) throw overTotal();
    out = data.slice();
  } else {
    try {
      out = inflateRawSync(data, { maxOutputLength: Math.max(allowed, 1), chunkSize: Math.max(allowed + 1, ZLIB_MIN_CHUNK) });
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'ERR_BUFFER_TOO_LARGE') throw corrupt(`无法解压 ${e.name}`);
      // Stopped at `allowed`: either the entry lies about its size, or the limits would be exceeded.
      if (allowed < e.uncompressedSize) throw overTotal();
      throw new ZipError('invalid', `文件 ${e.name} 解压后比声明的大（压缩包炸弹？）`, { path: e.name, problem: 'size' });
    }
    if (out.length !== e.uncompressedSize) throw corrupt(`解压大小不一致 ${e.name}`);
  }
  if (crc32(out) !== e.crc32) throw corrupt(`校验失败 ${e.name}`);
  budget.remaining -= out.length;
  return out;
}

/** zlib's smallest output chunk. */
const ZLIB_MIN_CHUNK = 64;

/** Local file header signature at the start of a zip archive. */
export function looksLikeZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** How deep nested archives are opened when inspecting an entry that is itself a zip. */
export const NESTED_ZIP_DEPTH = 4;

/**
 * An imported file that is itself a zip is stored as a binary file, never extracted — but a nested bomb
 * ("42.zip") is still refused: its central directory, and those of the archives inside it, must pass the
 * same limits, and whatever has to be inflated to look deeper is counted against the same budget.
 * A file that only looks like a zip but does not parse as one is left alone.
 */
export function inspectNested(bytes: Uint8Array, limits: ZipLimits, budget: { remaining: number }, depth = 1): void {
  if (depth > NESTED_ZIP_DEPTH || !looksLikeZip(bytes)) return;
  const bomb = (why: string) => new ZipError('invalid', `压缩包里嵌套的压缩包${why}（压缩包炸弹？）`, { problem: 'nested' });
  let entries: ZipEntry[];
  try {
    entries = readCentralDirectory(bytes, maxRecordsOf(limits));
  } catch (err) {
    if (err instanceof ZipError && err.code === 'too_large') throw bomb('超过限制');
    return;
  }
  try {
    checkEntries(bytes, entries, limits);
  } catch (err) {
    if (err instanceof ZipError) throw bomb('超过限制');
    throw err;
  }
  for (const e of entries) {
    if (e.isDir || !/\.zip$/i.test(e.name)) continue;
    let inner: Uint8Array;
    try {
      inner = inflateEntry(bytes, e, limits, budget);
    } catch (err) {
      if (err instanceof ZipError) throw bomb(err.code === 'too_large' ? '解压后太大' : '异常');
      throw err;
    }
    inspectNested(inner, limits, budget, depth + 1);
  }
}
