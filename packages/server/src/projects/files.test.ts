// Files over HTTP (ARCH §4.4 #58–62, #97, #99; §11 WP3 acceptance): creating, uploading, moving and deleting,
// path rules and reserved names, quotas, the raw endpoint's headers, project search, attachments into papers.

import { statSync } from 'node:fs';
import { fileDoc, HttpError, PROJECT_SEARCH_MAX_HITS, type FileTreeChange } from '@labtex/shared';
import { afterEach, describe, expect, test } from 'vitest';
import type { Deps } from '../contracts.ts';
import { startTestServer, waitFor, type StartTestServerOptions, type TestServer, type TestUser } from '../testing/server.ts';
import { previewOf, PREVIEW_BEFORE, PREVIEW_MAX } from './search.ts';
import { DbChannels } from './test-channels.ts';

let servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.reverse()) await s.close();
  servers = [];
});

async function server(opts: Omit<StartTestServerOptions, 'overrides' | 'mount'> = {}): Promise<TestServer> {
  let deps: Deps | undefined;
  const s = await startTestServer({ ...opts, overrides: { channels: new DbChannels(() => deps!) }, mount: (_a, d) => (deps = d) });
  servers.push(s);
  return s;
}

async function rejects(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return err;
    throw err;
  }
  throw new Error('expected the call to fail');
}

function upload(u: TestUser, projectId: number, name: string, bytes: Uint8Array | string, fields: Record<string, string> = {}) {
  const fd = new FormData();
  fd.set('file', new File([typeof bytes === 'string' ? bytes : bytes.slice()], name));
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return u.api('POST /api/projects/:projectId/upload', { projectId }, fd);
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

describe('creating files and folders', () => {
  test('text files get a document, folders their parents; duplicates conflict; filetree.changed reaches the project', async () => {
    const s = await server();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    s.addProjectMember(p.id, b, 'viewer');
    const ev = await s.events(b);
    await ev.next('hello');
    const { file } = await a.api('POST /api/projects/:projectId/files', { projectId: p.id }, { path: 'sec/a/intro.tex', kind: 'text', text: 'Intro' });
    expect(file).toMatchObject({ path: 'sec/a/intro.tex', kind: 'text', size: 5 });
    const changes: FileTreeChange[] = (await ev.next('filetree.changed')).changes;
    expect(changes.map(c => c.op === 'add' && c.file.path)).toEqual(['sec', 'sec/a', 'sec/a/intro.tex']);
    const B = await s.connectDoc(b, fileDoc(file.id));
    expect(B.text.toString()).toBe('Intro');
    const folder = await a.api('POST /api/projects/:projectId/files', { projectId: p.id }, { path: 'figures', kind: 'folder' });
    expect(folder.file).toMatchObject({ path: 'figures', kind: 'folder' });
    expect((await rejects(a.api('POST /api/projects/:projectId/files', { projectId: p.id }, { path: 'sec/a/intro.tex', kind: 'text' }))).code).toBe('conflict');
    expect((await rejects(a.api('POST /api/projects/:projectId/files', { projectId: p.id }, { path: 'main.tex/x.tex', kind: 'text' }))).code).toBe('conflict');
    ev.close();
  });

  test('path rules: .., .labtex*, <mainDir>/output.*, latexmkrc are refused; output.* elsewhere is fine', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'paper/main.tex': 'x' }, mainPath: 'paper/main.tex' });
    const create = (path: string) => a.api('POST /api/projects/:projectId/files', { projectId: p.id }, { path, kind: 'text' });
    for (const bad of ['../x.tex', 'a/../b.tex', '.labtex-main.tex', 'sub/.labtexrc', 'paper/output.pdf', 'paper/output.d/x.tex', 'paper/latexmkrc']) {
      const err = await rejects(create(bad));
      expect(err.code, bad).toBe('invalid');
    }
    await create('output.tex');            // not the main file's directory
    await create('paper/sub/output.tex');  // below it, not in it
    s.deps.settings.patch({ compile: { allowProjectLatexmkrc: true } }, 0);
    await create('paper/latexmkrc');
  });

  test('quotas: maxFilesPerProject, maxProjectMb, maxTextFileMb', async () => {
    const s = await server({ settings: { limits: { maxFilesPerProject: 2, maxProjectMb: 1, maxTextFileMb: 1 } } });
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    const big = 'y'.repeat(1024 * 1024 + 1);
    expect((await rejects(a.api('POST /api/projects/:projectId/files', { projectId: p.id }, { path: 'big.tex', kind: 'text', text: big }))).code).toBe('too_large');
    await a.api('POST /api/projects/:projectId/files', { projectId: p.id }, { path: 'two.tex', kind: 'text', text: 'z' });
    expect((await rejects(a.api('POST /api/projects/:projectId/files', { projectId: p.id }, { path: 'three.tex', kind: 'text' }))).code).toBe('limit_reached');
    expect((await rejects(upload(a, p.id, 'big.png', new Uint8Array(1024 * 1024 + 10), { overwrite: '1' }))).code).toBe('limit_reached');
  });
});

describe('upload', () => {
  test('binary into a folder, the same image twice is one blob (0440); text uploads become documents', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    const r1 = await upload(a, p.id, 'a.png', PNG, { dir: 'figures' });
    expect(r1).toMatchObject({ replaced: false, file: { path: 'figures/a.png', kind: 'binary', size: PNG.length } });
    const r2 = await upload(a, p.id, 'b.png', PNG, { dir: 'figures' });
    expect(r2.file.contentHash).toBe(r1.file.contentHash);
    expect(s.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM blobs WHERE hash = ?`, r1.file.contentHash!)!.n).toBe(1);
    expect(statSync(s.deps.blobs.path(r1.file.contentHash!)).mode & 0o777).toBe(0o440);
    const t = await upload(a, p.id, 'refs.bib', '@book{x, title={T}}');
    expect(t.file.kind).toBe('text');
    expect(s.deps.docs.getText(t.file.id)).toBe('@book{x, title={T}}');
    // Not valid UTF-8 → binary, even with a text extension.
    const bin = await upload(a, p.id, 'weird.tex', new Uint8Array([0xff, 0xfe, 0x00]));
    expect(bin.file.kind).toBe('binary');
  });

  test('an existing name needs overwrite=1; text overwrite keeps the document and its anchors', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'keep this. old middle. keep that.' } });
    const main = p.files[0]!;
    expect((await rejects(upload(a, p.id, 'main.tex', 'new'))).code).toBe('conflict');
    const A = await s.connectDoc(a, fileDoc(main.id));
    const r = await upload(a, p.id, 'main.tex', 'keep this. NEW middle. keep that.', { overwrite: '1' });
    expect(r).toMatchObject({ replaced: true, file: { id: main.id, kind: 'text' } });
    await waitFor(() => A.text.toString() === 'keep this. NEW middle. keep that.');
    const png = await upload(a, p.id, 'x.png', PNG);
    const again = await upload(a, p.id, 'x.png', new Uint8Array([1, 2, 3]), { overwrite: '1' });
    expect(again.file.id).toBe(png.file.id);
    expect(again.file.size).toBe(3);
  });

  test('the main file is never replaced by a binary: upload and attachment overwrites are refused (409)', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'main', 'sub/x.tex': 'x' } });
    const main = p.files.find(f => f.path === 'main.tex')!;
    // A NUL byte, GBK bytes (not UTF-8): both classify as binary.
    for (const bytes of [new Uint8Array([0x5c, 0x00, 0x41]), new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])]) {
      const err = await rejects(upload(a, p.id, 'main.tex', bytes, { overwrite: '1' }));
      expect(err.code).toBe('conflict');
      expect(err.details).toMatchObject({ path: 'main.tex', problem: 'main_file' });
    }
    const blob = await s.deps.blobs.put(new Uint8Array([0xff, 0x00]), { durable: true });
    const att = s.deps.db.run(
      `INSERT INTO message_attachments(message_id, blob_hash, filename, mime, size, uploaded_by, created_at) VALUES (NULL, ?, 'main.tex', 'text/x-tex', 2, ?, ?)`,
      blob.hash, a.id, Date.now()).lastInsertRowid;
    const err = await rejects(a.api('POST /api/projects/:projectId/files/from-attachment', { projectId: p.id }, { attachmentId: att, path: 'main.tex', overwrite: true }));
    expect(err.code).toBe('conflict');
    const row = s.deps.db.get<{ main_file_id: number | null }>(`SELECT main_file_id FROM projects WHERE id = ?`, p.id)!;
    expect(row.main_file_id).toBe(main.id);
    expect(s.deps.docs.getText(main.id)).toBe('main');
    // Any other text file may become a binary (under a new id).
    const other = p.files.find(f => f.path === 'sub/x.tex')!;
    const r = await upload(a, p.id, 'x.tex', new Uint8Array([0x00, 0x01]), { dir: 'sub', overwrite: '1' });
    expect(r.file).toMatchObject({ path: 'sub/x.tex', kind: 'binary' });
    expect(r.file.id).toBeGreaterThan(other.id);
  });

  test('control characters in the file name: 422; above maxUploadMb: 413', async () => {
    const s = await server({ settings: { limits: { maxUploadMb: 1 } } });
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    expect((await rejects(upload(a, p.id, 'a\rb.png', PNG))).code).toBe('invalid');
    const res = await (async () => {
      const fd = new FormData();
      fd.set('file', new File([new Uint8Array(1024 * 1024 + 100)], 'big.bin'));
      return a.fetch(`/api/projects/${p.id}/upload`, { method: 'POST', body: fd });
    })();
    expect(res.status).toBe(413);
  });
});

describe('moving and deleting', () => {
  test('rename, move into a new folder, move a folder with everything below it', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'm', 'ch/one.tex': '1', 'ch/two.tex': '2' } });
    const id = (path: string) => p.files.find(f => f.path === path)!.id;
    const moved = await a.api('PATCH /api/files/:fileId', { fileId: id('ch/one.tex') }, { path: 'parts/first.tex' });
    expect(moved.files.map(f => f.path)).toEqual(['parts', 'parts/first.tex']);
    const folder = await a.api('PATCH /api/files/:fileId', { fileId: id('ch') }, { path: 'chapters' });
    expect(folder.files.map(f => f.path).sort()).toEqual(['chapters', 'chapters/two.tex']);
    expect((await rejects(a.api('PATCH /api/files/:fileId', { fileId: id('ch') }, { path: 'chapters/inner' }))).code).toBe('invalid');
    expect((await rejects(a.api('PATCH /api/files/:fileId', { fileId: id('main.tex') }, { path: 'chapters/two.tex' }))).code).toBe('conflict');
    expect(s.deps.docs.getText(id('ch/one.tex'))).toBe('1');   // same document, new path
  });

  test('moving the main file into a directory with output.* conflicts', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'm', 'old/output.log': 'x' } });
    const err = await rejects(a.api('PATCH /api/files/:fileId', { fileId: p.files.find(f => f.path === 'main.tex')!.id }, { path: 'old/main.tex' }));
    expect(err.code).toBe('conflict');
    expect(err.details).toEqual({ files: ['old/output.log'] });
  });

  test('delete: the main file and a folder holding it are protected; a folder takes its subtree; open editors are closed', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'paper/main.tex': 'm', 'paper/x.tex': 'x', 'other/a.tex': 'a', 'other/b/c.tex': 'c' }, mainPath: 'paper/main.tex' });
    const id = (path: string) => p.files.find(f => f.path === path)!.id;
    expect((await rejects(a.api('DELETE /api/files/:fileId', { fileId: id('paper/main.tex') }))).code).toBe('conflict');
    expect((await rejects(a.api('DELETE /api/files/:fileId', { fileId: id('paper') }))).code).toBe('conflict');
    const C = await s.connectDoc(a, fileDoc(id('other/b/c.tex')));
    let closed = false;
    C.provider.on('close', () => (closed = true));
    const { deletedIds } = await a.api('DELETE /api/files/:fileId', { fileId: id('other') });
    expect(deletedIds.sort()).toEqual([id('other'), id('other/a.tex'), id('other/b'), id('other/b/c.tex')].sort());
    await waitFor(() => closed);
    expect(s.deps.db.get(`SELECT 1 AS x FROM doc_state WHERE file_id = ?`, id('other/a.tex'))).toBeUndefined();
  });
});

describe('file ids', () => {
  test('are never handed out again: not after deleting the newest file, not in another project', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'main' } });
    const q = await s.createProject(a, { files: { 'main.tex': 'other paper' } });
    const create = (projectId: number, path: string) =>
      a.api('POST /api/projects/:projectId/files', { projectId }, { path, kind: 'text', text: path }).then(r => r.file);
    const b = await create(p.id, 'b.tex');
    await a.api('DELETE /api/files/:fileId', { fileId: b.id });
    const c = await create(p.id, 'c.tex');
    expect(c.id).toBeGreaterThan(b.id);
    await a.api('DELETE /api/files/:fileId', { fileId: c.id });
    const d = await create(q.id, 'notes.tex');
    expect(d.id).toBeGreaterThan(c.id);
    // Folders and replacements draw from the same sequence.
    const folder = (await a.api('POST /api/projects/:projectId/files', { projectId: q.id }, { path: 'figs', kind: 'folder' })).file;
    expect(folder.id).toBeGreaterThan(d.id);
    // A new file's edits are stored normally (it does not inherit the deleted id's store guard).
    const D = await s.connectDoc(a, fileDoc(d.id));
    D.text.insert(D.text.length, ' edited');
    D.destroy();
    await waitFor(() => s.deps.db.get<{ text: string }>(`SELECT text FROM doc_state WHERE file_id = ?`, d.id)!.text === 'notes.tex edited');
  });
});

describe('GET /api/files/:fileId/raw', () => {
  test('headers: inline png, sandboxed svg and text, Range, ETag; 404 for outsiders and folders', async () => {
    const s = await server();
    const [a, o] = [await s.createUser(), await s.createUser()];
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const p = await s.createProject(a, { files: { 'main.tex': 'Hello raw', 'f/a.png': PNG, 'f/x.svg': svg } });
    const id = (path: string) => p.files.find(f => f.path === path)!.id;
    const png = await a.fetch(`/api/files/${id('f/a.png')}/raw`);
    expect(png.status).toBe(200);
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(png.headers.get('x-content-type-options')).toBe('nosniff');
    expect(png.headers.get('content-security-policy')).toBeNull();
    expect(new Uint8Array(await png.arrayBuffer())).toEqual(PNG);
    const etag = png.headers.get('etag')!;
    expect((await a.fetch(`/api/files/${id('f/a.png')}/raw`, { headers: { 'If-None-Match': etag } })).status).toBe(304);
    const part = await a.fetch(`/api/files/${id('f/a.png')}/raw`, { headers: { Range: 'bytes=0-3' } });
    expect(part.status).toBe(206);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(PNG.slice(0, 4));
    const sv = await a.fetch(`/api/files/${id('f/x.svg')}/raw`);
    expect(sv.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(sv.headers.get('content-security-policy')).toBe('sandbox');
    await sv.body?.cancel();
    const txt = await a.fetch(`/api/files/${id('main.tex')}/raw`);
    expect(await txt.text()).toBe('Hello raw');
    expect((await o.fetch(`/api/files/${id('main.tex')}/raw`)).status).toBe(404);
    expect((await a.fetch(`/api/files/${id('f')}/raw`)).status).toBe(404);
    expect((await a.fetch(`/api/files/007/raw`)).status).toBe(404);
    const anon = await fetch(`${s.url}/api/files/${id('main.tex')}/raw`);
    expect(anon.status).toBe(401);
  });
});

describe('GET /api/projects/:projectId/search', () => {
  test('literal, case-insensitive by default, regex characters are plain text, sorted by path and line', async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, {
      files: { 'main.tex': 'Foo bar\nfoo (x+y)*\n', 'b/a.tex': 'nothing\nFOO', 'img.png': PNG },
    });
    const r = await a.api('GET /api/projects/:projectId/search', { projectId: p.id }, { q: 'foo' });
    expect(r.truncated).toBe(false);
    expect(r.hits.map(h => [h.path, h.line, h.column])).toEqual([['b/a.tex', 2, 1], ['main.tex', 1, 1], ['main.tex', 2, 1]]);
    const cs = await a.api('GET /api/projects/:projectId/search', { projectId: p.id }, { q: 'foo', caseSensitive: '1' });
    expect(cs.hits.map(h => [h.path, h.line])).toEqual([['main.tex', 2]]);
    const re = await a.api('GET /api/projects/:projectId/search', { projectId: p.id }, { q: '(x+y)*' });
    expect(re.hits).toEqual([{ fileId: p.files.find(f => f.path === 'main.tex')!.id, path: 'main.tex', line: 2, column: 5, preview: 'foo (x+y)*' }]);
    // Reads the live document, not the last store.
    const A = await s.connectDoc(a, fileDoc(p.files.find(f => f.path === 'main.tex')!.id));
    A.text.insert(0, 'needle ');
    await waitFor(() => A.provider.unsyncedChanges === 0);
    expect((await a.api('GET /api/projects/:projectId/search', { projectId: p.id }, { q: 'needle' })).hits).toHaveLength(1);
  });

  test('a long line is cut to a window that starts a fixed distance before the hit', () => {
    const line = `${'a'.repeat(300)}NEEDLE${'b'.repeat(300)}`;
    const mid = previewOf(line, 300);
    expect(mid.startsWith('…') && mid.endsWith('…')).toBe(true);
    expect(mid.slice(1 + PREVIEW_BEFORE, 1 + PREVIEW_BEFORE + 6)).toBe('NEEDLE');
    // Near the end of the line too (the window is just shorter), and at the start (no '…').
    const end = previewOf(`${'a'.repeat(300)}NEEDLE`, 300);
    expect(end).toBe(`…${'a'.repeat(PREVIEW_BEFORE)}NEEDLE`);
    expect(previewOf(line, 10)).toBe(`${line.slice(0, PREVIEW_MAX)}…`);
    expect(previewOf('short NEEDLE', 6)).toBe('short NEEDLE');
  });

  test(`at most ${PROJECT_SEARCH_MAX_HITS} hits, then truncated`, async () => {
    const s = await server();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'ab\n'.repeat(1500), 'x.tex': 'ab\n'.repeat(1500) } });
    const r = await a.api('GET /api/projects/:projectId/search', { projectId: p.id }, { q: 'ab' });
    expect(r.hits).toHaveLength(PROJECT_SEARCH_MAX_HITS);
    expect(r.truncated).toBe(true);
  });
});

describe('POST /api/projects/:projectId/files/from-attachment', () => {
  async function attachment(s: TestServer, u: TestUser, bytes: Uint8Array, filename: string, topicId: number | null) {
    const blob = await s.deps.blobs.put(bytes, { durable: true });
    let messageId: number | null = null;
    if (topicId !== null) messageId = s.deps.messages.insert({ container: { kind: 'topic', topicId }, authorId: u.id, kind: 'text', body: 'see file' }).id;
    return s.deps.db.run(
      `INSERT INTO message_attachments(message_id, blob_hash, filename, mime, size, uploaded_by, created_at) VALUES (?, ?, ?, 'image/png', ?, ?, ?)`,
      messageId, blob.hash, filename, bytes.length, u.id, Date.now()).lastInsertRowid;
  }

  test('a binary attachment becomes a file on the same blob; text becomes a document; readers only', async () => {
    const s = await server();
    const [a, b, o] = [await s.createUser(), await s.createUser(), await s.createUser()];
    const ch = await s.createChannel(a, { visibility: 'private' });
    const p = (await a.api('POST /api/projects', {}, { name: 'x', channelId: ch.id })).project;
    s.addProjectMember(p.id, b, 'editor');
    const att = await attachment(s, a, PNG, 'shot.png', p.topicId);
    const r = await b.api('POST /api/projects/:projectId/files/from-attachment', { projectId: p.id }, { attachmentId: att, path: 'figures/shot.png' });
    expect(r).toMatchObject({ replaced: false, file: { path: 'figures/shot.png', kind: 'binary', size: PNG.length } });
    const blobHash = s.deps.db.get<{ blob_hash: string }>(`SELECT blob_hash FROM message_attachments WHERE id = ?`, att)!.blob_hash;
    expect(r.file.contentHash).toBe(blobHash);
    expect((await rejects(b.api('POST /api/projects/:projectId/files/from-attachment', { projectId: p.id }, { attachmentId: att, path: 'figures/shot.png' }))).code).toBe('conflict');
    const again = await b.api('POST /api/projects/:projectId/files/from-attachment', { projectId: p.id }, { attachmentId: att, path: 'figures/shot.png', overwrite: true });
    expect(again.replaced).toBe(true);
    const textAtt = await attachment(s, a, new TextEncoder().encode('\\section{A}'), 'a.tex', p.topicId);
    const t = await b.api('POST /api/projects/:projectId/files/from-attachment', { projectId: p.id }, { attachmentId: textAtt, path: 'a.tex' });
    expect(t.file.kind).toBe('text');
    expect(s.deps.docs.getText(t.file.id)).toBe('\\section{A}');
    // Someone else's unsent attachment, or one in a topic the caller cannot read: 404.
    const unsent = await attachment(s, o, PNG, 'mine.png', null);
    expect((await rejects(a.api('POST /api/projects/:projectId/files/from-attachment', { projectId: p.id }, { attachmentId: unsent, path: 'm.png' }))).code).toBe('not_found');
    const och = await s.createChannel(o, { visibility: 'private' });
    const other = await s.createProject(o, { channelId: och.id, files: { 'main.tex': 'x' } });
    const hidden = await attachment(s, o, PNG, 'h.png', s.deps.projects.topicIdOf(other.id));
    expect((await rejects(a.api('POST /api/projects/:projectId/files/from-attachment', { projectId: p.id }, { attachmentId: hidden, path: 'h.png' }))).code).toBe('not_found');
  });
});
