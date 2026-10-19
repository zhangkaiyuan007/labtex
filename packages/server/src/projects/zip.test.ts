// Zip import and export (ARCH §4.4 #50, #63; §11 WP3 acceptance): the archive checks of zip-format.ts on
// hand-made and hand-broken archives (symbolic links, compression ratios, lying central directories,
// overlapping entries, nested bombs), then the HTTP round trip — import a paper, export it, import the
// export — and the refusals, which never leave a half-made paper behind.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, type FileEntry } from '@labtex/shared';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { afterEach, describe, expect, test } from 'vitest';
import type { Deps } from '../contracts.ts';
import { sha256hex } from '../storage/blobs.ts';
import { FakeHistory } from '../testing/fakes.ts';
import { startTestServer, type StartTestServerOptions, type TestServer, type TestUser } from '../testing/server.ts';
import { planImport, pickMainPath } from './import.ts';
import { DbChannels } from './test-channels.ts';
import { prose, zerosZip } from './zip-testing.ts';
import {
  checkEntries, inflateEntry, inspectNested, RATIO_MIN_BYTES, readCentralDirectory, ZIP_MAX_RATIO, ZipError, type ZipLimits,
} from './zip-format.ts';

const MIB = 1024 * 1024;
const LIMITS: ZipLimits = { maxEntries: 50, maxEntryBytes: 4 * MIB, maxTotalBytes: 40 * MIB, maxRatio: ZIP_MAX_RATIO, ratioMinBytes: RATIO_MIN_BYTES };
const REPO = join(import.meta.dirname, '..', '..', '..', '..');

// ------------------------------------------------------------------------------------------- builders

/** Offsets of the central directory records (to break them on purpose). */
function centralRecords(buf: Uint8Array): Array<{ at: number; name: string }> {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = buf.length - 22;
  while (v.getUint32(eocd, true) !== 0x06054b50) eocd--;
  const count = v.getUint16(eocd + 10, true);
  let at = v.getUint32(eocd + 16, true);
  const out: Array<{ at: number; name: string }> = [];
  for (let i = 0; i < count; i++) {
    const nameLen = v.getUint16(at + 28, true);
    out.push({ at, name: new TextDecoder().decode(buf.subarray(at + 46, at + 46 + nameLen)) });
    at += 46 + nameLen + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
  }
  return out;
}

function setU32(buf: Uint8Array, at: number, value: number): void {
  new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(at, value, true);
}

/** Every file entry inflated (what an import reads), with a fresh budget. */
function inflateAll(buf: Uint8Array, limits = LIMITS): Map<string, Uint8Array> {
  const entries = readCentralDirectory(buf);
  checkEntries(buf, entries, limits);
  const budget = { remaining: limits.maxTotalBytes };
  const out = new Map<string, Uint8Array>();
  for (const e of entries) {
    if (e.isDir) continue;
    const bytes = inflateEntry(buf, e, limits, budget);
    inspectNested(bytes, limits, budget);
    out.set(e.name, bytes);
  }
  return out;
}

function zipError(fn: () => unknown): ZipError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ZipError) return err;
    throw err;
  }
  throw new Error('expected a ZipError');
}

// ------------------------------------------------------------------------------------ zip-format.ts

describe('reading archives', () => {
  test('names (UTF-8, backslashes kept for the planner), directories, stored and deflated entries', () => {
    const buf = zipSync({
      'paper/': [new Uint8Array(0), {}],
      'paper/main.tex': [strToU8('\\documentclass{article}'), { level: 6 }],
      'paper/图/a.png': [new Uint8Array([1, 2, 3]), { level: 0 }],
    } as Zippable);
    const entries = readCentralDirectory(buf);
    expect(entries.map(e => [e.name, e.isDir])).toEqual([['paper/', true], ['paper/main.tex', false], ['paper/图/a.png', false]]);
    const files = inflateAll(buf);
    expect(new TextDecoder().decode(files.get('paper/main.tex'))).toBe('\\documentclass{article}');
    expect([...files.get('paper/图/a.png')!]).toEqual([1, 2, 3]);
  });

  test('symbolic links are refused (external attributes file type 0xA000)', () => {
    const buf = zipSync({
      'main.tex': strToU8('x'),
      'evil': [strToU8('/etc/passwd'), { os: 3, attrs: (0o120777 << 16) >>> 0 }],
    } as Zippable);
    const err = zipError(() => checkEntries(buf, readCentralDirectory(buf), LIMITS));
    expect(err.details).toMatchObject({ problem: 'symlink', path: 'evil' });
  });

  test('a compression ratio above 100 is refused beyond 64 KiB; a small file of zeros is no bomb', () => {
    expect(() => inflateAll(zipSync({ 'small.dat': new Uint8Array(RATIO_MIN_BYTES) }))).not.toThrow();
    const bomb = zipSync({ 'zeros.dat': [new Uint8Array(2 * MIB), { level: 9 }] } as Zippable);
    const err = zipError(() => checkEntries(bomb, readCentralDirectory(bomb), LIMITS));
    expect(err.details).toMatchObject({ problem: 'ratio' });
    // Prose stays far below the ratio.
    expect(() => inflateAll(zipSync({ 'a.tex': strToU8(prose(2 * MIB)) }))).not.toThrow();
  });

  test('declared sizes: an entry above the limit, a total above 10 × the upload limit, too many files', () => {
    const big = zerosZip('big.dat', 5 * MIB);
    expect(zipError(() => checkEntries(big, readCentralDirectory(big), { ...LIMITS, maxRatio: 1e9 })).code).toBe('too_large');
    const many = zipSync(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}.txt`, strToU8(prose(1 * MIB, i))])));
    expect(zipError(() => checkEntries(many, readCentralDirectory(many), { ...LIMITS, maxTotalBytes: 5 * MIB })).code).toBe('too_large');
    const files = zipSync(Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f${i}.txt`, strToU8('x')])));
    const err = zipError(() => checkEntries(files, readCentralDirectory(files), { ...LIMITS, maxEntries: 3 }));
    expect(err.code).toBe('too_large');
    expect(err.details).toMatchObject({ files: 4, maxFiles: 3 });
  });

  test('directory entries are capped like files; an archive declaring more records than both is refused unparsed', () => {
    const dirs = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${i}/`, [new Uint8Array(0), {}]]));
    const many = zipSync({ 'main.tex': strToU8('x'), ...dirs(4) } as Zippable);
    const err = zipError(() => checkEntries(many, readCentralDirectory(many), { ...LIMITS, maxEntries: 3 }));
    expect(err.code).toBe('too_large');
    expect(err.details).toMatchObject({ folders: 4, maxFolders: 3 });
    expect(err.message).toMatch(/文件夹超过 3 个/);
    expect(() => checkEntries(many, readCentralDirectory(many), { ...LIMITS, maxEntries: 4 })).not.toThrow();
    // The declared record count is checked before a single record is read.
    const flood = zipSync(dirs(120) as Zippable);
    const early = zipError(() => readCentralDirectory(flood, 100));
    expect(early.code).toBe('too_large');
    expect(early.details).toMatchObject({ entries: 120, maxEntries: 100 });
    // A nested archive that declares too many records is a bomb too.
    const outer = zipSync({ 'main.tex': strToU8('x'), 'in.zip': [flood, { level: 0 }] } as Zippable);
    expect(zipError(() => inflateAll(outer, { ...LIMITS, maxEntries: 50 })).details).toMatchObject({ problem: 'nested' });
  });

  test('a central directory that lies about the size: inflation stops at the declared size', () => {
    // 32 MiB of zeros declared as 60 KiB: below the ratio threshold and every limit, so only the real
    // byte count can catch it.
    const buf = zerosZip('liar.dat', 32 * MIB);
    const [rec] = centralRecords(buf);
    setU32(buf, rec!.at + 24, 60 * 1024);
    const entries = readCentralDirectory(buf);
    expect(() => checkEntries(buf, entries, LIMITS)).not.toThrow();
    const err = zipError(() => inflateEntry(buf, entries[0]!, LIMITS, { remaining: LIMITS.maxTotalBytes }));
    expect(err.details).toMatchObject({ problem: 'size' });
    // Prose claimed smaller than it is.
    const text = zipSync({ 'a.tex': strToU8(prose(600 * 1024)) });
    setU32(text, centralRecords(text)[0]!.at + 24, 1000);
    expect(zipError(() => inflateAll(text)).details).toMatchObject({ problem: 'size' });
  });

  test('the real bytes count against the total budget across entries', () => {
    const buf = zipSync(Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`f${i}.txt`, strToU8(prose(1 * MIB, i))])));
    const entries = readCentralDirectory(buf);
    const budget = { remaining: 2.5 * MIB };
    inflateEntry(buf, entries[0]!, LIMITS, budget);
    inflateEntry(buf, entries[1]!, LIMITS, budget);
    expect(zipError(() => inflateEntry(buf, entries[2]!, LIMITS, budget)).code).toBe('too_large');
  });

  test('overlapping entries (one compressed stream behind many names) are refused', () => {
    const buf = zipSync({ 'a.tex': strToU8(prose(100_000)), 'b.tex': strToU8(prose(100_000, 2)) });
    const [a, b] = centralRecords(buf);
    const localA = new DataView(buf.buffer).getUint32(a!.at + 42, true);
    setU32(buf, b!.at + 42, localA);
    expect(zipError(() => checkEntries(buf, readCentralDirectory(buf), LIMITS)).details).toMatchObject({ problem: 'overlap' });
  });

  test('corrupt archives: wrong CRC, not a zip at all', () => {
    const buf = zipSync({ 'a.tex': strToU8('hello world') });
    setU32(buf, centralRecords(buf)[0]!.at + 16, 1234);
    expect(zipError(() => inflateAll(buf)).message).toMatch(/校验失败/);
    expect(zipError(() => readCentralDirectory(strToU8('PK but not really a zip archive, long enough to look'))).code).toBe('invalid');
  });

  test('nested bombs ("42.zip"): a zip inside is stored, never extracted, but its bombs are found', () => {
    const leaf = zerosZip('zeros.dat', 64 * MIB);                                  // ratio ≈ 1000
    const inner = zipSync({ 'a.zip': [leaf, { level: 0 }], 'b.zip': [leaf, { level: 0 }] } as Zippable);
    const middle = zipSync({ 'inner.zip': [inner, { level: 0 }] } as Zippable);
    const outer = zipSync({ 'main.tex': strToU8('x'), 'data/archive.zip': [middle, { level: 0 }] } as Zippable);
    const err = zipError(() => inflateAll(outer));
    expect(err.details).toMatchObject({ problem: 'nested' });
    // An honest zip inside is fine (and stays a binary file).
    const honest = zipSync({ 'main.tex': strToU8('x'), 'code.zip': [zipSync({ 'run.py': strToU8('print(1)') }), { level: 0 }] } as Zippable);
    expect([...inflateAll(honest).keys()]).toEqual(['main.tex', 'code.zip']);
  });
});

describe('planning an import', () => {
  const entry = (index: number, name: string) => ({
    index, name, isDir: name.endsWith('/'), method: 8, flags: 0, crc32: 0, compressedSize: 0, uncompressedSize: 0, localOffset: 0, externalAttrs: 0,
  });

  test('one top folder is stripped; Mac junk is skipped; backslashes become slashes; empty folders stay', () => {
    const plan = planImport([
      entry(0, 'paper/'), entry(1, 'paper/main.tex'), entry(2, 'paper\\chapters\\intro.tex'), entry(3, 'paper/data/'),
      entry(4, '__MACOSX/paper/._main.tex'), entry(5, 'paper/.DS_Store'),
    ]);
    expect(plan.files).toEqual([{ index: 1, path: 'main.tex' }, { index: 2, path: 'chapters/intro.tex' }]);
    expect(plan.folders).toEqual(['data']);
  });

  test('a git working copy: its repository is skipped (git could not keep it), the paper is imported', () => {
    const plan = planImport([
      entry(0, 'paper/'), entry(1, 'paper/.git/'), entry(2, 'paper/.git/HEAD'), entry(3, 'paper/.git/objects/ab/cdef'),
      entry(4, 'paper/main.tex'), entry(5, 'paper/.gitignore'), entry(6, 'paper/sub/.git'), entry(7, 'paper/sub/a.tex'),
      entry(8, 'paper/.GIT/x'), entry(9, 'paper/git~1/y'),
    ]);
    expect(plan.files).toEqual([{ index: 4, path: 'main.tex' }, { index: 5, path: '.gitignore' }, { index: 7, path: 'sub/a.tex' }]);
    expect(plan.folders).toEqual([]);
    // Only the repository goes: an archive of nothing but .git/ imports nothing rather than failing on its paths.
    expect(planImport([entry(0, '.git/HEAD')])).toEqual({ files: [], folders: [] });
  });

  test('zip-slip, absolute paths, reserved and duplicate names are refused', () => {
    expect(() => planImport([entry(0, 'main.tex'), entry(1, '../evil.tex')])).toThrow(HttpError);
    expect(() => planImport([entry(0, '/etc/passwd')])).toThrow(HttpError);
    expect(() => planImport([entry(0, 'a/.labtex/x')])).toThrow(/保留/);
    expect(() => planImport([entry(0, 'a.tex'), entry(1, 'a.tex')])).toThrow(/重复/);
    expect(() => planImport([entry(0, 'a'), entry(1, 'a/b.tex')])).toThrow(/既是文件又是文件夹/);
  });

  test('folders the tree needs — explicit and implied by paths — are capped by maxFolders', () => {
    const deep = [entry(0, 'a/b/c/d/x.tex'), entry(1, 'e/')];
    expect(() => planImport(deep, { maxFolders: 5 })).not.toThrow();
    const err = (() => {
      try {
        planImport(deep, { maxFolders: 4 });
      } catch (e) {
        return e as HttpError;
      }
      throw new Error('expected a refusal');
    })();
    expect(err.code).toBe('too_large');
    expect(err.details).toMatchObject({ folders: 5, maxFolders: 4 });
  });

  test('the main file: main.tex at the top, else the shallowest \\documentclass, else the shallowest .tex', () => {
    expect(pickMainPath([{ path: 'x/main.tex', hasDocumentclass: true }, { path: 'main.tex', hasDocumentclass: false }])).toBe('main.tex');
    expect(pickMainPath([{ path: 'a/b/doc.tex', hasDocumentclass: true }, { path: 'a/paper.tex', hasDocumentclass: true }, { path: 'z.tex', hasDocumentclass: false }])).toBe('a/paper.tex');
    expect(pickMainPath([{ path: 'b/x.tex', hasDocumentclass: false }, { path: 'a.tex', hasDocumentclass: false }])).toBe('a.tex');
    expect(pickMainPath([])).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------- HTTP

let servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.reverse()) await s.close();
  servers = [];
});

async function harness(opts: Omit<StartTestServerOptions, 'overrides' | 'mount'> = {}) {
  let deps: Deps | undefined;
  const channels = new DbChannels(() => deps!);
  const history = new FakeHistory();
  const s = await startTestServer({ ...opts, overrides: { channels, history }, mount: (_a, d) => { deps = d; } });
  servers.push(s);
  return { s, channels, history };
}

async function importZip(u: TestUser, channelId: number, zip: Uint8Array, name = 'paper.zip'): Promise<{ status: number; body: unknown }> {
  const fd = new FormData();
  fd.set('file', new File([zip as Uint8Array<ArrayBuffer>], name, { type: 'application/zip' }));
  fd.set('channelId', String(channelId));
  const res = await u.fetch('/api/projects/import', { method: 'POST', body: fd });
  return { status: res.status, body: await res.json() };
}

function projectCount(s: TestServer): number {
  return s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM projects`)!.n;
}

const tree = (files: readonly FileEntry[]) => files.map(f => [f.path, f.kind, f.kind === 'folder' ? null : f.contentHash]);

describe('POST /api/projects/import and GET /api/projects/:id/zip', () => {
  test('import a paper, export it, import the export: the same tree with the same bytes', async () => {
    const { s, channels, history } = await harness();
    const a = await s.createUser();
    const ch = await s.createChannel(a);
    const main = readFileSync(join(REPO, 'fixtures/tex/multi-file/main.tex'));
    const intro = readFileSync(join(REPO, 'fixtures/tex/multi-file/chapters/intro.tex'));
    const eps = readFileSync(join(REPO, 'fixtures/tex/eps/figures/plot.eps'));
    const png = new Uint8Array(4096).map((_, i) => (i * 37 + 11) & 0xff);
    const zip = zipSync({
      'multi-file/': [new Uint8Array(0), {}],
      'multi-file/main.tex': main,
      'multi-file/chapters/intro.tex': intro,
      'multi-file/figures/plot.eps': eps,
      'multi-file/figures/plot.png': [png, { level: 0 }],
      'multi-file/data/': [new Uint8Array(0), {}],
      '__MACOSX/multi-file/._main.tex': strToU8('junk'),
    } as Zippable);
    const r = await importZip(a, ch.id, zip, '多文件论文.zip');
    expect(r.status).toBe(200);
    const p = (r.body as { project: import('@labtex/shared').ProjectDetail }).project;
    expect(p.name).toBe('多文件论文');
    expect(p.files.map(f => [f.path, f.kind])).toEqual([
      ['chapters', 'folder'], ['chapters/intro.tex', 'text'], ['data', 'folder'], ['figures', 'folder'],
      ['figures/plot.eps', 'binary'], ['figures/plot.png', 'binary'], ['main.tex', 'text'],
    ]);
    expect(p.settings.mainFileId).toBe(p.files.find(f => f.path === 'main.tex')!.id);
    expect(p.files.find(f => f.path === 'chapters/intro.tex')!.contentHash).toBe(sha256hex(intro));
    expect(s.deps.docs.getText(p.files.find(f => f.path === 'main.tex')!.id)).toBe(main.toString('utf8'));
    expect(p.topicId).toBeGreaterThan(0);
    expect(channels.calls.some(c => c.method === 'postSystem' && (c.args[1] as { type: string }).type === 'project_created')).toBe(true);
    expect(history.snapshots.some(x => x.projectId === p.id && x.trigger === 'import')).toBe(true);

    const res = await a.fetch(`/api/projects/${p.id}/zip`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toContain("filename*=UTF-8''%E5%A4%9A");
    const exported = new Uint8Array(await res.arrayBuffer());
    const files = inflateAll(exported);
    expect([...files.keys()].sort()).toEqual(['chapters/intro.tex', 'figures/plot.eps', 'figures/plot.png', 'main.tex']);
    expect(Buffer.from(files.get('figures/plot.png')!).equals(Buffer.from(png))).toBe(true);
    expect(readCentralDirectory(exported).filter(e => e.isDir).map(e => e.name)).toEqual(['data/']);

    const again = await importZip(a, ch.id, exported, 'copy.zip');
    expect(again.status).toBe(200);
    const q = (again.body as { project: import('@labtex/shared').ProjectDetail }).project;
    expect(tree(q.files)).toEqual(tree(p.files));
    // The same image twice is one blob row.
    const pngHash = p.files.find(f => f.path === 'figures/plot.png')!.contentHash!;
    expect(s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM blobs WHERE hash = ?`, pngHash)!.n).toBe(1);
  });

  test('refusals leave nothing behind: symlink, zip-slip, reserved names, ratio and nested bombs, too many files, guests', async () => {
    const { s } = await harness({ settings: { limits: { maxImportFiles: 3, maxUploadMb: 4 } } });
    const [a, g] = [await s.createUser(), await s.createUser({ siteRole: 'guest' })];
    const ch = await s.createChannel(a);
    const before = projectCount(s);
    const cases: Array<[string, Uint8Array, number, string | RegExp]> = [
      ['symlink', zipSync({ 'main.tex': strToU8('x'), 'link': [strToU8('/etc'), { os: 3, attrs: (0o120777 << 16) >>> 0 }] } as Zippable), 422, /符号链接/],
      ['zip-slip', zipSync({ 'main.tex': strToU8('x'), '../evil.tex': strToU8('y') }), 422, /路径不合法/],
      ['reserved', zipSync({ 'main.tex': strToU8('x'), 'output.pdf': strToU8('%PDF') }), 422, /保留/],
      ['ratio', zipSync({ 'main.tex': strToU8('x'), 'zeros.dat': [new Uint8Array(3 * MIB), { level: 9 }] } as Zippable), 422, /压缩比/],
      ['nested', zipSync({ 'main.tex': strToU8('x'), 'in.zip': [zipSync({ 'z.dat': [new Uint8Array(8 * MIB), { level: 9 }] } as Zippable), { level: 0 }] } as Zippable), 422, /嵌套/],
      ['count', zipSync(Object.fromEntries(['a', 'b', 'c', 'd'].map(n => [`${n}.tex`, strToU8(n)]))), 413, /超过 3 个/],
      ['folders', zipSync({ 'main.tex': strToU8('x'), ...Object.fromEntries(['a/', 'b/', 'c/', 'd/'].map(d => [d, [new Uint8Array(0), {}]])) } as Zippable), 413, /文件夹超过 3 个/],
      ['implied folders', zipSync({ 'top/b/c/d/e/main.tex': strToU8('x') }), 413, /文件夹超过 3 个/],
      ['empty', zipSync({ 'only/': [new Uint8Array(0), {}] } as Zippable), 422, /没有文件/],
      ['not a zip', strToU8('this is not an archive at all, just some text'), 422, /不是 zip/],
    ];
    for (const [what, zip, status, message] of cases) {
      const r = await importZip(a, ch.id, zip);
      expect([what, r.status]).toEqual([what, status]);
      expect((r.body as { error: { message: string } }).error.message).toMatch(message);
    }
    const tooBig = await importZip(a, ch.id, zipSync({ 'main.tex': [strToU8(prose(5 * MIB)), { level: 0 }] } as Zippable));
    expect(tooBig.status).toBe(413);
    expect((await importZip(g, ch.id, zipSync({ 'main.tex': strToU8('x') }))).status).toBe(403);
    expect(projectCount(s)).toBe(before);
    expect(s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM files`)!.n).toBe(0);
  });

  test('maxProjectsPerUser holds for imports started together: one paper, the others limit_reached, no leftovers', async () => {
    const { s } = await harness({ settings: { limits: { maxProjectsPerUser: 1 } } });
    const a = await s.createUser();
    const ch = await s.createChannel(a);
    const zip = zipSync({ 'main.tex': strToU8('\\documentclass{article}'), 'fig.png': [new Uint8Array(2048).fill(7), { level: 0 }] } as Zippable);
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => importZip(a, ch.id, zip, `p${i}.zip`)));
    expect(results.map(r => r.status).sort()).toEqual([200, 403, 403, 403, 403]);
    for (const r of results.filter(x => x.status === 403)) expect((r.body as { error: { code: string } }).error.code).toBe('limit_reached');
    expect(projectCount(s)).toBe(1);
    expect(s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM projects WHERE created_by = ? AND deleted_at IS NULL`, a.id)!.n).toBe(1);
    // A template paper afterwards is refused as well.
    const t = await a.fetch('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x', channelId: ch.id }) });
    expect(t.status).toBe(403);
  });

  test('an import that never finished is no paper: not in the recycle bin, not restorable, purged after an hour', async () => {
    const { s } = await harness();
    const a = await s.createUser();
    const ch = await s.createChannel(a);
    const { insertProjectRow, FileInserter } = await import('./create.ts');
    const id = insertProjectRow(s.deps, { name: 'half', channelId: ch.id, ownerId: a.id, compiler: 'pdflatex', hidden: true });
    new FileInserter(s.deps, id, a.id).text('main.tex', 'x');
    expect((await a.api('GET /api/projects', {}, { deleted: '1' })).projects).toEqual([]);
    await expect(a.api('POST /api/projects/:projectId/undelete', { projectId: id }, {})).rejects.toMatchObject({ code: 'not_found' });
    const { runGc } = await import('./gc.ts');
    expect((await runGc(s.deps)).projectsPurged).toBe(0);
    expect((await runGc(s.deps, Date.now() + 2 * 3_600_000)).projectsPurged).toBe(1);
    expect(projectCount(s)).toBe(0);
  });
});
