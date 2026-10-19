import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { FsBlobStore, isBlobHash, sha256hex } from './blobs.ts';

let dir: string;
let db: SqliteDb;
let clock: number;
let store: FsBlobStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'labtex-blobs-'));
  db = openDb(':memory:');
  migrate(db);
  clock = Date.now();
  store = new FsBlobStore({ dataDir: dir, db, now: () => clock });
  await store.init();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const bytes = (s: string) => new TextEncoder().encode(s);
const rows = () => db.all<{ hash: string; size: number; mime: string | null }>('SELECT hash, size, mime FROM blobs');

describe('put / read', () => {
  test('content-addressed path, 0440 files in 2750 directories', async () => {
    const { hash, size } = await store.put(bytes('hello'), { durable: true, mime: 'text/plain' });
    expect(hash).toBe(sha256hex('hello'));
    expect(size).toBe(5);
    const path = store.path(hash);
    expect(path).toBe(join(dir, 'blobs', hash.slice(0, 2), hash.slice(2, 4), hash));
    expect(statSync(path).mode & 0o7777).toBe(0o440);
    for (const d of [join(dir, 'blobs'), join(dir, 'blobs', hash.slice(0, 2)), join(dir, 'blobs', hash.slice(0, 2), hash.slice(2, 4))]) {
      expect(statSync(d).mode & 0o7777).toBe(0o2750);
    }
    expect((await store.read(hash)).toString()).toBe('hello');
    expect(store.has(hash)).toBe(true);
    expect(rows()).toEqual([{ hash, size: 5, mime: 'text/plain' }]);
    // No temp files left behind.
    expect(readdirSync(join(dir, 'blobs', hash.slice(0, 2), hash.slice(2, 4)))).toEqual([hash]);
  });

  test('non-durable puts write no row; repeating one refreshes the mtime', async () => {
    const { hash } = await store.put(bytes('snapshot'));
    expect(rows()).toEqual([]);
    const old = new Date(clock - 3_600_000);
    utimesSync(store.path(hash), old, old);
    clock += 10;
    await store.put(bytes('snapshot'));
    expect(Math.abs(statSync(store.path(hash)).mtimeMs - clock)).toBeLessThan(1000);
    await store.put(bytes('snapshot'), { durable: true });           // later promoted to durable: row appears
    expect(rows()).toHaveLength(1);
  });

  test('a durable re-put of an old, unreferenced blob refreshes it, so gc() right after keeps it', async () => {
    const { hash } = await store.put(bytes('figure.png'), { durable: true, mime: 'image/png' });
    clock += 2 * 86_400_000;                                          // two days later, nothing refers to it
    const old = new Date(clock - 2 * 86_400_000);
    utimesSync(store.path(hash), old, old);
    await store.put(bytes('figure.png'), { durable: true });          // uploaded again; the caller has not committed yet
    expect(Math.abs(statSync(store.path(hash)).mtimeMs - clock)).toBeLessThan(1000);
    expect(db.get<{ created_at: number; mime: string }>('SELECT created_at, mime FROM blobs')).toEqual({ created_at: clock, mime: 'image/png' });
    expect(await store.gc(() => false, 86_400_000)).toEqual({ removed: 0, bytes: 0 });
    expect(store.has(hash)).toBe(true);
    expect(rows()).toHaveLength(1);
  });

  test('a blob removed behind the store is written again', async () => {
    const { hash } = await store.put(bytes('gone'));
    rmSync(store.path(hash));
    await store.put(bytes('gone'));
    expect((await store.read(hash)).toString()).toBe('gone');
  });

  test('concurrent puts of the same bytes', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => store.put(bytes('same'), { durable: true })));
    expect(new Set(results.map(r => r.hash)).size).toBe(1);
    expect(rows()).toHaveLength(1);
  });

  test('hash validation', () => {
    expect(isBlobHash('a'.repeat(64))).toBe(true);
    expect(isBlobHash('A'.repeat(64))).toBe(false);
    expect(store.has('../../etc/passwd')).toBe(false);
    expect(() => store.path('../x')).toThrow(TypeError);
  });
});

describe('gc', () => {
  test('removes unreferenced old files and rows, keeps referenced or recent ones, and old temp files', async () => {
    const keep = await store.put(bytes('referenced'), { durable: true });
    const drop = await store.put(bytes('orphan'), { durable: true });
    const fresh = await store.put(bytes('fresh'));
    const old = new Date(clock - 2 * 86_400_000);
    for (const h of [keep.hash, drop.hash]) utimesSync(store.path(h), old, old);
    db.run('UPDATE blobs SET created_at = ?', clock - 2 * 86_400_000);
    const tmp = join(dir, 'blobs', keep.hash.slice(0, 2), keep.hash.slice(2, 4), `.tmp-${keep.hash.slice(0, 16)}-dead`);
    writeFileSync(tmp, 'partial');
    utimesSync(tmp, old, old);

    const r = await store.gc(h => h === keep.hash, 86_400_000);
    expect(r.removed).toBe(2);
    expect(r.bytes).toBe('orphan'.length + 'partial'.length);
    expect(store.has(keep.hash)).toBe(true);
    expect(store.has(drop.hash)).toBe(false);
    expect(store.has(fresh.hash)).toBe(true);                           // unreferenced but too young
    expect(rows().map(x => x.hash)).toEqual([keep.hash]);
  });
});
