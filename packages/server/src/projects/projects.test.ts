// Projects over HTTP (ARCH §4.4 #48–57, §9.5 #18, §11 WP3 acceptance): creation and its limits, lists,
// settings with their per-field permissions, channel moves, deletion and the recycle bin, members, GC.

import { fileDoc, HttpError, presenceDoc } from '@labtex/shared';
import { afterEach, describe, expect, test } from 'vitest';
import type { Deps } from '../contracts.ts';
import { insertChannel } from '../testing/factories.ts';
import { FakeCompile, FakeHistory } from '../testing/fakes.ts';
import { startTestServer, waitFor, type StartTestServerOptions, type TestServer } from '../testing/server.ts';
import { runGc } from './gc.ts';
import { DbChannels } from './test-channels.ts';

let servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.reverse()) await s.close();
  servers = [];
});

interface Harness { s: TestServer; channels: DbChannels; compile: FakeCompile; history: FakeHistory }

async function harness(opts: Omit<StartTestServerOptions, 'overrides' | 'mount'> = {}): Promise<Harness> {
  let deps: Deps | undefined;
  const channels = new DbChannels(() => deps!);
  const compile = new FakeCompile();
  const history = new FakeHistory();
  const s = await startTestServer({
    ...opts,
    overrides: { channels, compile, history },
    mount: (_a, d) => {
      deps = d;
    },
  });
  servers.push(s);
  return { s, channels, compile, history };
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

describe('POST /api/projects', () => {
  test('templates: files, main file, compiler, paper topic and the creation card', async () => {
    const { s, channels, history } = await harness();
    const a = await s.createUser();
    const ch = await s.createChannel(a);
    const ev = await s.events(a);
    await ev.next('hello');
    const { project } = await a.api('POST /api/projects', {}, { name: '主稿 v3', channelId: ch.id, template: 'article-zh' });
    // ARCH §7.2: a new paper starts its history with an 'import' snapshot by its creator.
    await waitFor(() => history.snapshots.some(x => x.projectId === project.id));
    expect(history.snapshots.filter(x => x.projectId === project.id).map(x => [x.trigger, x.opts?.by])).toEqual([['import', a.id]]);
    expect(project).toMatchObject({ name: '主稿 v3', channelId: ch.id, myRole: 'owner', ownerId: a.id, archived: false });
    expect(project.settings.compiler).toBe('xelatex');
    const main = project.files.find(f => f.path === 'main.tex')!;
    expect(project.settings.mainFileId).toBe(main.id);
    const text = s.deps.docs.getText(main.id);
    expect(text.split('\n').slice(0, 4)).toEqual(['\\documentclass{article}', '\\usepackage{amsmath}', '\\usepackage{graphicx}', '\\usepackage[UTF8]{ctex}']);
    expect(project.topicId).toBeGreaterThan(0);
    expect(channels.callsOf('ensureProjectTopic')).toEqual([[project.id, ch.id, '主稿 v3', a.id]]);
    expect(channels.callsOf('postSystem')).toEqual([[project.topicId, { type: 'project_created', projectId: project.id, by: a.id, template: 'article-zh' }, undefined]]);
    const up = await ev.next('project.upsert');
    expect(up.project).toMatchObject({ id: project.id, topicId: project.topicId });
    // The other templates use the site default compiler.
    s.deps.settings.patch({ compile: { defaultCompiler: 'lualatex' } }, 0);
    const blank = (await a.api('POST /api/projects', {}, { name: 'b', channelId: ch.id, template: 'blank' })).project;
    expect(blank.settings.compiler).toBe('lualatex');
    // A line of body text, so the first build has a page (an empty body is "No pages of output.").
    expect(s.deps.docs.getText(blank.files[0]!.id)).toBe('\\documentclass{article}\n\\begin{document}\n\n% 从这里开始写。\nHello, \\LaTeX!\n\n\\end{document}\n');
    ev.close();
  });

  test('guests may not; the channel must allow posting; maxProjectsPerUser = 1 refuses the second', async () => {
    const { s } = await harness({ settings: { limits: { maxProjectsPerUser: 1 } } });
    const [a, g, other] = [await s.createUser(), await s.createUser({ siteRole: 'guest' }), await s.createUser()];
    const ch = await s.createChannel(a, { visibility: 'public' });
    s.addChannelMember(ch.id, g);
    expect((await rejects(g.api('POST /api/projects', {}, { name: 'x', channelId: ch.id }))).code).toBe('forbidden');
    // A public channel the user did not join: readable, not postable.
    expect((await rejects(other.api('POST /api/projects', {}, { name: 'x', channelId: ch.id }))).code).toBe('forbidden');
    await a.api('POST /api/projects', {}, { name: 'one', channelId: ch.id });
    const err = await rejects(a.api('POST /api/projects', {}, { name: 'two', channelId: ch.id }));
    expect(err.code).toBe('limit_reached');
    // channelId is required (422 from the schema).
    const res = await a.fetch('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'x' }), headers: { 'Content-Type': 'application/json' } });
    expect(res.status).toBe(422);
  });
});

describe('GET /api/projects', () => {
  test('live, archived and recycle-bin lists', async () => {
    const { s } = await harness();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const ch = await s.createChannel(a);
    s.addChannelMember(ch.id, b);   // derives editor on papers of the channel
    const p1 = (await a.api('POST /api/projects', {}, { name: 'p1', channelId: ch.id })).project;
    const p2 = (await a.api('POST /api/projects', {}, { name: 'p2', channelId: ch.id })).project;
    const p3 = (await a.api('POST /api/projects', {}, { name: 'p3', channelId: ch.id })).project;
    await a.api('PATCH /api/projects/:projectId', { projectId: p2.id }, { archived: true });
    await a.api('DELETE /api/projects/:projectId', { projectId: p3.id }, { confirmName: 'p3' });
    const ids = (r: { projects: Array<{ id: number }> }) => r.projects.map(p => p.id).sort();
    expect(ids(await b.api('GET /api/projects', {}, {}))).toEqual([p1.id]);
    expect((await b.api('GET /api/projects', {}, {})).projects[0]!.myRole).toBe('editor');
    expect(ids(await b.api('GET /api/projects', {}, { archived: '1' }))).toEqual([p2.id]);
    expect(ids(await b.api('GET /api/projects', {}, { deleted: '1' }))).toEqual([]);   // not the owner
    const bin = await a.api('GET /api/projects', {}, { deleted: '1' });
    expect(bin.projects).toEqual([expect.objectContaining({ id: p3.id, deletedAt: expect.any(Number) })]);
  });
});

describe('PATCH /api/projects/:projectId', () => {
  test('rename: topic follows, project_renamed line, project.upsert; settings: project.settings with includeOnlyBy', async () => {
    const { s, channels } = await harness();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const ch = await s.createChannel(a);
    const p = (await a.api('POST /api/projects', {}, { name: 'old', channelId: ch.id })).project;
    s.addProjectMember(p.id, b, 'editor');
    const ev = await s.events(b);
    await ev.next('hello');
    await a.api('PATCH /api/projects/:projectId', { projectId: p.id }, { name: 'new' });
    expect(channels.callsOf('renameProjectTopic')).toEqual([[p.id, 'new']]);
    expect(s.deps.db.get<{ title: string }>(`SELECT title FROM topics WHERE id = ?`, p.topicId)!.title).toBe('new');
    expect(channels.callsOf('postSystem').at(-1)).toEqual([p.topicId, { type: 'project_renamed', projectId: p.id, from: 'old', to: 'new', by: a.id }, undefined]);
    expect((await ev.next('project.upsert')).project.name).toBe('new');
    const { project } = await b.api('PATCH /api/projects/:projectId', { projectId: p.id }, { includeOnly: ['ch1.tex'], fastPass: false });
    expect(project.settings).toMatchObject({ includeOnly: ['ch1.tex'], includeOnlyBy: b.id, fastPass: false });
    const st = await ev.next('project.settings');
    expect(st).toMatchObject({ projectId: p.id, by: b.id, settings: { includeOnly: ['ch1.tex'], includeOnlyBy: b.id } });
    // An editor may not rename.
    expect((await rejects(b.api('PATCH /api/projects/:projectId', { projectId: p.id }, { name: 'x' }))).code).toBe('forbidden');
    ev.close();
  });

  test('validations: compiler allowed, timeout bound, main file is a text file; reserved names in the new main dir → 409', async () => {
    const { s } = await harness();
    const a = await s.createUser();
    s.deps.settings.patch({ compile: { allowedCompilers: ['pdflatex', 'xelatex'] } }, 0);
    const p = await s.createProject(a, {
      files: { 'main.tex': 'x', 'paper/main.tex': 'y', 'paper/output.log': 'old log', 'fig.png': new Uint8Array([1]) },
    });
    const id = (path: string) => p.files.find(f => f.path === path)!.id;
    const patch = (body: Parameters<typeof a.api<'PATCH /api/projects/:projectId'>>[2]) =>
      a.api('PATCH /api/projects/:projectId', { projectId: p.id }, body);
    expect((await rejects(patch({ compiler: 'lualatex' }))).code).toBe('invalid');
    expect((await rejects(patch({ compileTimeoutMs: 1_800_001 }))).code).toBe('invalid');
    expect((await patch({ compileTimeoutMs: 600_000 })).project.settings.compileTimeoutMs).toBe(600_000);
    expect((await rejects(patch({ mainFileId: id('fig.png') }))).code).toBe('invalid');
    const conflict = await rejects(patch({ mainFileId: id('paper/main.tex') }));
    expect(conflict.code).toBe('conflict');
    expect(conflict.details).toEqual({ files: ['paper/output.log'] });
    // shell-escape 'full' needs the admin switch, and then only the owner.
    expect((await rejects(patch({ shellEscape: 'full' }))).code).toBe('forbidden');
    s.deps.settings.patch({ compile: { allowFullShellEscape: true } }, 0);
    expect((await patch({ shellEscape: 'full' })).project.settings.shellEscape).toBe('full');
  });

  test('§9.5 #18 channel move: topic and messages move in the same transaction; who lost access is told and disconnected', async () => {
    const { s, channels } = await harness();
    const [a, m1, m2] = [await s.createUser(), await s.createUser(), await s.createUser()];
    const ch1 = await s.createChannel(a);
    const ch2 = await s.createChannel(a);
    s.addChannelMember(ch1.id, m1);   // derives editor in ch1 only
    s.addChannelMember(ch2.id, m2);
    const p = (await a.api('POST /api/projects', {}, { name: 'mv', channelId: ch1.id })).project;
    const msg = s.deps.messages.insert({ container: { kind: 'topic', topicId: p.topicId }, authorId: a.id, kind: 'text', body: 'hi' });
    const fid = p.files[0]!.id;
    const M1 = await s.connectDoc(m1, fileDoc(fid));
    const ev1 = await s.events(m1);
    await ev1.next('hello');
    let refused = '';
    M1.provider.on('authenticationFailed', ({ reason }: { reason: string }) => (refused = reason));
    await a.api('PATCH /api/projects/:projectId', { projectId: p.id }, { channelId: ch2.id });
    expect(channels.callsOf('moveProjectTopic')).toEqual([[p.id, ch2.id, a.id]]);
    expect(s.deps.db.get<{ channel_id: number }>(`SELECT channel_id FROM topics WHERE id = ?`, p.topicId)!.channel_id).toBe(ch2.id);
    expect(s.deps.db.get<{ channel_id: number }>(`SELECT channel_id FROM messages WHERE id = ?`, msg.id)!.channel_id).toBe(ch2.id);
    expect(await ev1.next('project.removed')).toEqual({ type: 'project.removed', projectId: p.id, reason: 'access_revoked' });
    await waitFor(() => refused === 'forbidden', 10_000, 'm1 reconnected and was refused');
    expect(s.deps.access.projectRole(m2.id, p.id)).toBe('editor');
    expect(s.deps.access.projectRole(m1.id, p.id)).toBeNull();
    ev1.close();
  });

  test('§9.5 #18 with the real channels module: the paper topic, its messages and a topic_moved line in each channel', async () => {
    const s = await startTestServer();   // WP2's ChannelService, no fakes
    servers.push(s);
    const [a, m1] = [await s.createUser(), await s.createUser()];
    const ch1 = await s.createChannel(a);
    const ch2 = await s.createChannel(a);
    s.addChannelMember(ch1.id, m1);
    const p = (await a.api('POST /api/projects', {}, { name: 'mv', channelId: ch1.id, template: 'article' })).project;
    const topic = () => s.deps.db.get<{ channel_id: number; kind: string }>(`SELECT channel_id, kind FROM topics WHERE id = ?`, p.topicId)!;
    expect(topic()).toEqual({ channel_id: ch1.id, kind: 'paper' });
    const created = s.deps.db.all<{ system: string }>(`SELECT system FROM messages WHERE topic_id = ? AND kind = 'system'`, p.topicId)
      .map(r => JSON.parse(r.system) as { type: string });
    expect(created.map(e => e.type)).toContain('project_created');
    const msg = (await a.api('POST /api/topics/:topicId/messages', { topicId: p.topicId }, { body: 'hello', clientNonce: 'n-1' })).message;
    const M1 = await s.connectDoc(m1, fileDoc(p.files.find(f => f.path === 'main.tex')!.id));
    let refused = '';
    M1.provider.on('authenticationFailed', ({ reason }: { reason: string }) => (refused = reason));

    await a.api('PATCH /api/projects/:projectId', { projectId: p.id }, { channelId: ch2.id });
    expect(topic().channel_id).toBe(ch2.id);
    expect(s.deps.db.get<{ channel_id: number }>(`SELECT channel_id FROM messages WHERE id = ?`, msg.id)!.channel_id).toBe(ch2.id);
    const moved = s.deps.db.all<{ channel_id: number; system: string }>(
      `SELECT channel_id, system FROM messages WHERE kind = 'system' AND json_extract(system, '$.type') = 'topic_moved'`);
    expect(moved.map(r => r.channel_id).sort()).toEqual([ch1.id, ch2.id].sort());
    for (const r of moved) expect(JSON.parse(r.system)).toMatchObject({ topicId: p.topicId, fromChannelId: ch1.id, toChannelId: ch2.id, by: a.id });
    expect((await a.api('GET /api/projects/:projectId', { projectId: p.id })).project.channelId).toBe(ch2.id);
    await waitFor(() => refused === 'forbidden', 10_000, 'm1 reconnected and was refused');
  });

  test('a failure while moving the topic undoes the whole change', async () => {
    const { s, channels } = await harness();
    const a = await s.createUser();
    const ch1 = await s.createChannel(a);
    const ch2 = await s.createChannel(a);
    const p = (await a.api('POST /api/projects', {}, { name: 'mv', channelId: ch1.id })).project;
    channels.moveProjectTopic = () => {
      throw new HttpError('conflict', 'nope');
    };
    expect((await rejects(a.api('PATCH /api/projects/:projectId', { projectId: p.id }, { channelId: ch2.id, name: 'renamed' }))).code).toBe('conflict');
    const row = s.deps.projects.get(p.id)!;
    expect(row).toMatchObject({ channelId: ch1.id, name: 'mv' });
  });

  test('channel role none: channel members lose the paper', async () => {
    const { s } = await harness();
    const [a, m] = [await s.createUser(), await s.createUser()];
    const ch = await s.createChannel(a);
    s.addChannelMember(ch.id, m);
    const p = (await a.api('POST /api/projects', {}, { name: 'x', channelId: ch.id })).project;
    expect(s.deps.access.projectRole(m.id, p.id)).toBe('editor');
    const ev = await s.events(m);
    await ev.next('hello');
    await a.api('PATCH /api/projects/:projectId', { projectId: p.id }, { channelRole: 'none' });
    expect((await ev.next('project.removed')).reason).toBe('access_revoked');
    expect(s.deps.access.projectRole(m.id, p.id)).toBeNull();
    ev.close();
  });
});

describe('delete, recycle bin, GC', () => {
  test('soft delete with the name confirmed; the owner restores; GC purges after 7 days and keeps the chat', async () => {
    const { s, compile, history } = await harness();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const ch = await s.createChannel(a);
    const p = (await a.api('POST /api/projects', {}, { name: 'gone', channelId: ch.id })).project;
    s.addProjectMember(p.id, b, 'editor');
    const evB = await s.events(b);
    await evB.next('hello');
    expect((await rejects(a.api('DELETE /api/projects/:projectId', { projectId: p.id }, { confirmName: 'wrong' }))).code).toBe('invalid');
    await a.api('DELETE /api/projects/:projectId', { projectId: p.id }, { confirmName: 'gone' });
    expect(await evB.next('project.removed')).toMatchObject({ projectId: p.id, reason: 'deleted' });
    expect((await rejects(b.api('GET /api/projects/:projectId', { projectId: p.id }))).code).toBe('not_found');
    expect((await rejects(b.api('POST /api/projects/:projectId/undelete', { projectId: p.id }))).code).toBe('not_found');
    await a.api('POST /api/projects/:projectId/undelete', { projectId: p.id });
    expect((await b.api('GET /api/projects/:projectId', { projectId: p.id })).project.name).toBe('gone');
    evB.close();

    await a.api('DELETE /api/projects/:projectId', { projectId: p.id }, { confirmName: 'gone' });
    const msg = s.deps.messages.insert({ container: { kind: 'topic', topicId: p.topicId }, authorId: a.id, kind: 'text', body: 'keep me' });
    expect((await runGc(s.deps)).projectsPurged).toBe(0);   // within 7 days
    expect((await runGc(s.deps, Date.now() + 8 * 86_400_000)).projectsPurged).toBe(1);
    expect(compile.purged).toEqual([p.id]);
    expect(history.purged).toEqual([p.id]);
    expect(s.deps.db.get(`SELECT 1 AS x FROM projects WHERE id = ?`, p.id)).toBeUndefined();
    expect(s.deps.db.get(`SELECT 1 AS x FROM files WHERE project_id = ?`, p.id)).toBeUndefined();
    expect(s.deps.db.get<{ kind: string; project_id: number | null }>(`SELECT kind, project_id FROM topics WHERE id = ?`, p.topicId))
      .toEqual({ kind: 'discussion', project_id: null });
    expect(s.deps.messages.get(msg.id)?.body).toBe('keep me');
  });

  test('GC: unbound attachments, unreferenced blobs, expired sessions, old compiles rows', async () => {
    const { s } = await harness();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x', 'keep.png': new Uint8Array([1, 2, 3]) } });
    const orphan = await s.deps.blobs.put(new Uint8Array([9, 9, 9]), { durable: true });
    const day = 86_400_000;
    const later = Date.now() + 2 * day;
    s.deps.db.run(`INSERT INTO message_attachments(blob_hash, filename, mime, size, uploaded_by, created_at) VALUES (?, 'o.bin', 'x/y', 3, ?, ?)`,
      orphan.hash, a.id, Date.now() - 2 * day);
    s.deps.db.run(`UPDATE sessions SET expires_at = ? WHERE id = ?`, Date.now() - 1, s.newSession(a).sessionId);
    for (let i = 0; i < 502; i++) {
      s.deps.db.run(`INSERT INTO compiles(project_id, build_id, cache_key, stage, trigger, engine, compiler, main_path, format_state, outcome,
        has_pdf, queued_at, started_at, finished_at) VALUES (?, ?, 'k', 'fast', 'auto', 'fake-1', 'pdflatex', 'main.tex', 'disabled', 'ok', 1, 0, 0, 0)`,
        p.id, `b${i}`);
    }
    // Make the blob files old enough for the 24 h rule.
    const { utimesSync } = await import('node:fs');
    const old = new Date(Date.now() - 2 * day);
    utimesSync(s.deps.blobs.path(orphan.hash), old, old);
    s.deps.db.run(`UPDATE blobs SET created_at = ?`, Date.now() - 2 * day);
    const r = await runGc(s.deps, later);
    expect(r.attachmentsRemoved).toBe(1);
    expect(r.blobsRemoved).toBeGreaterThanOrEqual(1);
    expect(s.deps.blobs.has(orphan.hash)).toBe(false);
    const keep = p.files.find(f => f.path === 'keep.png')!.contentHash!;
    expect(s.deps.blobs.has(keep)).toBe(true);
    expect(r.sessionsRemoved).toBe(1);
    expect(r.compilesRemoved).toBe(2);
  });

  test('GC: the attachments of a deleted message go, and their blob with them (final review #9)', async () => {
    const { s } = await harness();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    const day = 86_400_000;
    const put = async (bytes: number[]) => (await s.deps.blobs.put(new Uint8Array(bytes), { durable: true })).hash;
    const [gone, live, shared] = [await put([1, 1, 1]), await put([2, 2, 2]), await put([3, 3, 3])];
    const post = (body: string) => s.deps.messages.insert({ container: { kind: 'topic', topicId: p.topicId }, authorId: a.id, kind: 'text', body });
    const attach = (messageId: number, hash: string) => s.deps.db.run(
      `INSERT INTO message_attachments(message_id, blob_hash, filename, mime, size, uploaded_by, created_at) VALUES (?, ?, 'f.png', 'image/png', 3, ?, ?)`,
      messageId, hash, a.id, Date.now() - 2 * day);
    const [m1, m2, m3] = [post('oops'), post('keep'), post('also keep')];
    attach(m1.id, gone);
    attach(m1.id, shared);
    attach(m2.id, live);
    attach(m3.id, shared);    // the same file posted again in a message that stays
    s.deps.messages.update(m1.id, { deletedAt: Date.now() });
    const { utimesSync } = await import('node:fs');
    const old = new Date(Date.now() - 2 * day);
    for (const h of [gone, live, shared]) utimesSync(s.deps.blobs.path(h), old, old);
    s.deps.db.run(`UPDATE blobs SET created_at = ?`, Date.now() - 2 * day);
    const r = await runGc(s.deps, Date.now());
    expect(r.attachmentsRemoved).toBe(2);
    expect(s.deps.db.all(`SELECT message_id FROM message_attachments ORDER BY id`)).toEqual([{ message_id: m2.id }, { message_id: m3.id }]);
    expect(s.deps.blobs.has(gone)).toBe(false);
    expect(s.deps.blobs.has(live)).toBe(true);
    expect(s.deps.blobs.has(shared)).toBe(true);
  });
});

describe('members', () => {
  test('PUT sets the role (also down), is limited by maxCollaboratorsPerProject, and posts member_joined once', async () => {
    const { s, channels } = await harness({ settings: { limits: { maxCollaboratorsPerProject: 2 } } });
    const [a, b, c, d] = [await s.createUser(), await s.createUser(), await s.createUser(), await s.createUser()];
    const ch = await s.createChannel(a);
    const p = (await a.api('POST /api/projects', {}, { name: 'x', channelId: ch.id })).project;
    const put = (uid: number, role: 'editor' | 'commenter' | 'viewer') =>
      a.api('PUT /api/projects/:projectId/members/:userId', { projectId: p.id, userId: uid }, { role });
    await put(b.id, 'editor');
    await put(b.id, 'viewer');   // down: the owner manages roles
    expect(s.deps.access.projectRole(b.id, p.id)).toBe('viewer');
    await put(c.id, 'commenter');
    const err = await rejects(put(d.id, 'viewer'));
    expect(err.code).toBe('limit_reached');
    expect(err.details).toEqual({ limit: 2 });
    expect(channels.callsOf('postSystem').filter(([, e]) => e.type === 'member_joined')).toHaveLength(2);
    expect((await rejects(put(a.id, 'viewer'))).code).toBe('conflict');   // the owner's role only changes by transfer
    const detail = (await a.api('GET /api/projects/:projectId', { projectId: p.id })).project;
    expect(detail.members).toEqual([
      { userId: a.id, role: 'owner', source: 'explicit' },
      { userId: c.id, role: 'commenter', source: 'explicit' },
      { userId: b.id, role: 'viewer', source: 'explicit' },
    ]);
  });

  test('ProjectService.addMember only raises', async () => {
    const { s } = await harness();
    const [a, b] = [await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    s.deps.projects.addMember(p.id, b.id, 'editor', a.id);
    s.deps.projects.addMember(p.id, b.id, 'viewer', a.id);
    expect(s.deps.access.projectRole(b.id, p.id)).toBe('editor');
    s.deps.projects.addMember(p.id, a.id, 'viewer', a.id);   // the owner stays owner
    expect(s.deps.access.projectRole(a.id, p.id)).toBe('owner');
  });

  test('leaving yourself, removing others, the owner cannot leave; transfer demotes the old owner to editor', async () => {
    const { s } = await harness();
    const [a, b, c] = [await s.createUser(), await s.createUser(), await s.createUser()];
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    s.addProjectMember(p.id, b, 'editor');
    s.addProjectMember(p.id, c, 'viewer');
    const evC = await s.events(c);
    await evC.next('hello');
    expect((await rejects(b.api('DELETE /api/projects/:projectId/members/:userId', { projectId: p.id, userId: c.id }))).code).toBe('forbidden');
    await c.api('DELETE /api/projects/:projectId/members/:userId', { projectId: p.id, userId: c.id });
    expect(await evC.next('project.member')).toMatchObject({ userId: c.id, role: null });
    expect((await evC.next('project.removed')).reason).toBe('access_revoked');
    expect((await rejects(a.api('DELETE /api/projects/:projectId/members/:userId', { projectId: p.id, userId: a.id }))).code).toBe('conflict');
    const { project } = await a.api('POST /api/projects/:projectId/transfer', { projectId: p.id }, { userId: b.id });
    expect(project.ownerId).toBe(b.id);
    expect(project.myRole).toBe('editor');
    expect(s.deps.access.projectRole(b.id, p.id)).toBe('owner');
    evC.close();
  });
});

describe('ProjectService', () => {
  test('get, topicIdOf, pathOf', async () => {
    const { s } = await harness();
    const a = await s.createUser();
    const ch = insertChannel(s.deps.db, a.id);
    s.deps.access.invalidate({ channelId: ch.id });
    const p = (await a.api('POST /api/projects', {}, { name: 'svc', channelId: ch.id, template: 'blank' })).project;
    expect(s.deps.projects.get(p.id)).toMatchObject({ id: p.id, name: 'svc', channelId: ch.id, mainFileId: p.settings.mainFileId });
    expect(s.deps.projects.topicIdOf(p.id)).toBe(p.topicId);
    expect(s.deps.projects.pathOf(p.files[0]!.id)).toEqual({ projectId: p.id, path: 'main.tex', kind: 'text' });
    expect(s.deps.projects.get(999)).toBeNull();
    expect(s.deps.projects.pathOf(999)).toBeNull();
  });

  test('the presence document of a deleted project refuses connections', async () => {
    const { s } = await harness();
    const a = await s.createUser();
    const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
    await a.api('DELETE /api/projects/:projectId', { projectId: p.id }, { confirmName: p.name });
    await expect(s.connectDoc(a, presenceDoc(p.id))).rejects.toThrow(/forbidden/);
  });
});

