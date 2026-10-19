// Small filesystem helpers shared by backup, restore and verify.

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, fsyncSync, openSync, closeSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HASH_RE = /^[0-9a-f]{64}$/;
const SHARD_RE = /^[0-9a-f]{2}$/;

/** sha256 hex of a file, streamed. */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('data', chunk => h.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

/** Content-addressed path of a blob under a blobs/ root (§3.1): <root>/<h0h1>/<h2h3>/<hash>. */
export function blobPath(root: string, hash: string): string {
  return join(root, hash.slice(0, 2), hash.slice(2, 4), hash);
}

/**
 * Every blob file under a blobs/ root laid out as §3.1, skipping BlobStore's temp files and anything else that
 * does not sit at its content address.
 */
export function* walkBlobs(root: string): Generator<{ hash: string; path: string }> {
  if (!existsSync(root)) return;
  for (const a of readdirSync(root, { withFileTypes: true })) {
    if (!a.isDirectory() || !SHARD_RE.test(a.name)) continue;
    for (const b of readdirSync(join(root, a.name), { withFileTypes: true })) {
      if (!b.isDirectory() || !SHARD_RE.test(b.name)) continue;
      for (const f of readdirSync(join(root, a.name, b.name), { withFileTypes: true })) {
        if (!f.isFile() || !HASH_RE.test(f.name)) continue;
        if (f.name.slice(0, 2) !== a.name || f.name.slice(2, 4) !== b.name) continue;
        yield { hash: f.name, path: join(root, a.name, b.name, f.name) };
      }
    }
  }
}

/** Writes `text` to `path` atomically: temp file in the same directory → fsync → rename. */
export function writeFileAtomic(path: string, text: string, mode = 0o600): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode });
  const fd = openSync(tmp, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/** True when `dir` is missing or has no entries. */
export function isEmptyDir(dir: string): boolean {
  return !existsSync(dir) || readdirSync(dir).length === 0;
}

/** Bytes for humans: 1536 → '1.5 KiB'. */
export function formatBytes(n: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return i === 0 ? `${n} B` : `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}
