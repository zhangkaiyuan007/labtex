// BlobStore (ARCH §2.3, §3.1): content-addressed files under $dataDir/blobs/<h0h1>/<h2h3>/<sha256hex>.
//
// - Written once, never modified: write a temp file in the target directory → fsync → chmod 0440 →
//   rename. Directories are 2750 (setgid, so files keep the labtex group the worker reads through).
//   core runs with umask 0077, so every mode is set explicitly with chmod.
// - Every put() of content that already exists refreshes the file's mtime, and a durable put also moves
//   the row's created_at forward. gc() only takes unreferenced blobs older than minAgeMs, so a blob that
//   was just put — and whose `files` / `message_attachments` row the caller is about to commit — survives
//   a concurrent gc() even when an old, unreferenced copy of the same bytes was already there.
// - durable = true (binary project files, attachments) upserts a `blobs` row; false (text snapshots for
//   compile jobs) only writes the file.
// - gc() removes unreferenced files older than minAgeMs and unreferenced `blobs` rows older than minAgeMs.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, open, readdir, readFile, rename, stat, unlink, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BlobStore, Db } from '../contracts.ts';
import { log } from '../log.ts';

const HASH_RE = /^[0-9a-f]{64}$/;
const DIR_MODE = 0o2750;
const FILE_MODE = 0o440;
const TMP_PREFIX = '.tmp-';

export function isBlobHash(v: string): boolean {
  return HASH_RE.test(v);
}

export function sha256hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export class FsBlobStore implements BlobStore {
  /** $dataDir/blobs */
  readonly root: string;
  readonly #db: Db;
  readonly #now: () => number;

  constructor(p: { dataDir: string; db: Db; now?: () => number }) {
    this.root = join(p.dataDir, 'blobs');
    this.#db = p.db;
    this.#now = p.now ?? Date.now;
  }

  /** Creates the root directory with its mode (startup; put() also creates missing directories). */
  async init(): Promise<void> {
    await this.#ensureDir(this.root);
  }

  async put(bytes: Uint8Array, opts: { mime?: string; durable?: boolean } = {}): Promise<{ hash: string; size: number }> {
    const hash = sha256hex(bytes);
    const size = bytes.byteLength;
    const dest = this.path(hash);
    const now = this.#now();

    if (!(await this.#touch(dest, now))) await this.#write(hash, dest, bytes);
    if (opts.durable) {
      this.#db.run(
        `INSERT INTO blobs(hash, size, mime, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(hash) DO UPDATE SET created_at = max(created_at, excluded.created_at), mime = coalesce(mime, excluded.mime)`,
        hash, size, opts.mime ?? null, now);
    }
    return { hash, size };
  }

  /** Refreshes an existing blob's mtime; false when there is no such file (never written, or just gc'd). */
  async #touch(dest: string, now: number): Promise<boolean> {
    try {
      const t = new Date(now);
      await utimes(dest, t, t);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  /** Temp file in the target directory → fsync → chmod 0440 → rename → fsync the directory. */
  async #write(hash: string, dest: string, bytes: Uint8Array): Promise<void> {
    const dir2 = dirname(dest);
    await this.#ensureDir(this.root);
    await this.#ensureDir(dirname(dir2));
    await this.#ensureDir(dir2);
    const tmp = join(dir2, `${TMP_PREFIX}${hash.slice(0, 16)}-${randomBytes(6).toString('hex')}`);
    try {
      const fh = await open(tmp, 'wx', 0o600);
      try {
        await fh.writeFile(bytes);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await chmod(tmp, FILE_MODE);
      // Two concurrent puts of the same content both end here; rename replaces identical bytes atomically.
      await rename(tmp, dest);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
    // Make the rename itself durable: a crash right after put() resolves must not lose the directory entry.
    try {
      const dh = await open(dir2, 'r');
      try {
        await dh.sync();
      } finally {
        await dh.close();
      }
    } catch (err) {
      log.warn('blob put: fsync of the directory failed', { dir: dir2, err });
    }
  }

  has(hash: string): boolean {
    return isBlobHash(hash) && existsSync(this.path(hash));
  }

  /** Absolute file path of a blob (it may not exist). Throws on anything that is not a sha256 hex string. */
  path(hash: string): string {
    if (!isBlobHash(hash)) throw new TypeError(`not a blob hash: ${JSON.stringify(hash)}`);
    return join(this.root, hash.slice(0, 2), hash.slice(2, 4), hash);
  }

  read(hash: string): Promise<Buffer> {
    return readFile(this.path(hash));
  }

  async gc(isReferenced: (hash: string) => boolean, minAgeMs: number): Promise<{ removed: number; bytes: number }> {
    const cutoff = this.#now() - minAgeMs;
    let removed = 0;
    let bytes = 0;

    for (const d1 of await listDir(this.root)) {
      const dir1 = join(this.root, d1);
      for (const d2 of await listDir(dir1)) {
        const dir2 = join(dir1, d2);
        for (const name of await listDir(dir2)) {
          const file = join(dir2, name);
          let st;
          try {
            st = await stat(file);
          } catch {
            continue;                                // removed concurrently
          }
          if (!st.isFile() || st.mtimeMs >= cutoff) continue;
          const orphanTmp = name.startsWith(TMP_PREFIX);   // a put() that crashed before its rename
          if (!orphanTmp && (!isBlobHash(name) || isReferenced(name))) continue;
          try {
            await unlink(file);
            removed++;
            bytes += st.size;
          } catch (err) {
            log.warn('blob gc: unlink failed', { file, err });
          }
        }
      }
    }

    // Rows go by the same rule: unreferenced and created before the cutoff.
    for (const row of this.#db.all<{ hash: string }>(`SELECT hash FROM blobs WHERE created_at < ?`, cutoff)) {
      if (isReferenced(row.hash)) continue;
      try {
        this.#db.run(`DELETE FROM blobs WHERE hash = ?`, row.hash);
      } catch (err) {
        // A foreign key still points at it: `isReferenced` disagrees with the schema. Keep the row.
        log.warn('blob gc: row still referenced', { hash: row.hash, err });
      }
    }
    return { removed, bytes };
  }

  async #ensureDir(dir: string): Promise<void> {
    if (existsSync(dir)) return;
    await mkdir(dir, { recursive: true });
    await chmod(dir, DIR_MODE);
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}
