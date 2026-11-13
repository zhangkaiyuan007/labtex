import { createHash } from 'node:crypto';
import type { ServerEvent } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import { openDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { SqlMessageRepo } from '../db/repos/messages.ts';
import { insertChannel, insertUser } from './factories.ts';
import {
  FakeChannels, FakeCompile, FakeDocService, FakeEventHub, FakeHistory, FakeNetStats, FakePresence, FakeProjects, fakeServices,
} from './fakes.ts';
import { startTestServer } from './server.ts';

/** Response JSON for assertions (the DOM lib types it as unknown). */
const read = (res: Response): Promise<any> => res.json();

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('FakeDocService', () => {
  test('versions every change and snapshots consistently', async () => {
    const docs = new FakeDocService();
    const changes: unknown[] = [];
    docs.onProjectChanged(ev => changes.push(ev));
    const ids = docs.seed(1, { 'main.tex': 'a', 'img.png': new Uint8Array([1, 2]) });
    const v0 = docs.version;
    docs.edit(ids['main.tex']!, 'ab', 7);
    expect(docs.version).toBe(v0 + 1);
    expect(changes).toEqual([{ projectId: 1, fileId: ids['main.tex'], userId: 7, kind: 'edit', chars: 1, reason: 'edit' }]);

    const snap = docs.getProjectSnapshot(1);
    expect(snap.mainPath).toBe('main.tex');
    expect(snap.files.map(f => [f.path, f.kind, f.hash])).toEqual([
      ['img.png', 'binary', createHash('sha256').update(new Uint8Array([1, 2])).digest('hex')],
      ['main.tex', 'text', sha('ab')],
    ]);
    expect((await docs.readBytes(snap.files[1]!)).toString()).toBe('ab');

    expect(await docs.replaceText(ids['main.tex']!, 'ab', { userId: 1, reason: 'restore' })).toEqual({ changed: false });
    const entry = await docs.writeFile(1, 'sec/new.tex', { kind: 'text', text: 'n' }, { userId: 1, reason: 'tree' });
    expect(entry).toMatchObject({ path: 'sec/new.tex', kind: 'text', size: 1, contentHash: sha('n') });
    expect(await docs.deleteFile(entry.id, { userId: 1, reason: 'tree' })).toEqual([entry.id]);
    expect(docs.getProjectSnapshot(2).files).toEqual([]);
  });

  test('emitStored hands listeners a Y.Doc with the text', () => {
    const docs = new FakeDocService();
    const ids = docs.seed(3, { 'a.tex': 'hello' });
    let got = '';
    docs.onDocStored(ev => {
      got = ev.doc.getText('content').toString();
    });
    docs.emitStored(ids['a.tex']!);
    expect(got).toBe('hello');
  });
});

describe('FakeChannels', () => {
  test('records calls, hands out topic ids, upserts system messages in memory', () => {
    const ch = new FakeChannels();
    const t = ch.ensureProjectTopic(5, 1, 'P', 2);
    expect(ch.ensureProjectTopic(5, 1, 'P', 2)).toBe(t);
    const ev = { type: 'project_archived' as const, projectId: 5, archived: true, by: 2 };
    const a = ch.upsertSystem('k', t, ev);
    const b = ch.upsertSystem('k', t, { ...ev, archived: false });
    expect(b.id).toBe(a.id);
    expect(b.system).toMatchObject({ archived: false });
    expect(ch.callsOf('upsertSystem')).toHaveLength(2);
    expect(() => ch.postSystem(t, ev, 'k')).toThrow(/duplicate/);
  });

  test('with a MessageRepo, system messages are real rows', () => {
    const db = openDb(':memory:');
    migrate(db);
    const u = insertUser(db).id;
    const channel = insertChannel(db, u);
    const ch = new FakeChannels({ messages: new SqlMessageRepo(db) });
    ch.setGeneralTopic(channel.id, channel.generalTopicId);
    const m = ch.postSystem(ch.generalTopicId(channel.id), { type: 'topic_renamed', from: 'a', to: 'b', by: u }, 'key');
    expect(db.get('SELECT kind, system_key FROM messages WHERE id = ?', m.id)).toEqual({ kind: 'system', system_key: 'key' });
    const up = ch.upsertSystem('key', channel.generalTopicId, { type: 'topic_renamed', from: 'a', to: 'c', by: u });
    expect(up.id).toBe(m.id);
    expect(up.system).toMatchObject({ to: 'c' });
  });
});

describe('other fakes', () => {
  test('FakePresence fires onChanged only on a real change', () => {
    const p = new FakePresence();
    const seen: unknown[] = [];
    p.onChanged((id, v) => seen.push([id, v]));
    p.setPdfViewers(1, 1);
    p.setPdfViewers(1, 1);
    p.setPdfViewers(1, 0);
    expect(seen).toEqual([[1, { before: 0, after: 1 }], [1, { before: 1, after: 0 }]]);
    expect(p.pdfViewerCount(1)).toBe(0);
  });

  test('FakeHistory: ensureSnapshot snapshots only when dirty', async () => {
    const h = new FakeHistory();
    expect(await h.ensureSnapshot(1)).toBeNull();
    h.markDirty(1);
    const sha1 = await h.ensureSnapshot(1);
    expect(sha1).toMatch(/^[0-9a-f]{40}$/);
    expect(await h.ensureSnapshot(1)).toBe(sha1);
    expect(h.snapshots.map(s => s.trigger)).toEqual(['anchor']);
  });

  test('FakeProjects: only-up addMember', () => {
    const p = new FakeProjects();
    p.add({ id: 1 }, { topicId: 9 });
    p.addMember(1, 2, 'editor', 3);
    p.addMember(1, 2, 'viewer', 3);
    expect(p.members.get('1:2')).toBe('editor');
    expect(p.topicIdOf(1)).toBe(9);
    expect(p.get(1)).toMatchObject({ id: 1, channelRole: 'editor' });
  });

  test('FakeEventHub.viewOf applies redaction', () => {
    const hub = new FakeEventHub();
    const ev: ServerEvent = { type: 'worker.status', status: 'up', engineImpl: 'x' };
    hub.publish(ev, { kind: 'all' }, { redact: u => (u === 1 ? ev : null) });
    expect(hub.viewOf(1)).toEqual([ev]);
    expect(hub.viewOf(2)).toEqual([]);
    expect(hub.ofType('worker.status')).toEqual([ev]);
  });

  test('FakeCompile scripts responses', () => {
    const c = new FakeCompile();
    expect(c.request({ projectId: 1, userId: 2, trigger: 'manual' })).toMatchObject({ status: 'queued', job: { then: 'full', requestedBy: [2] } });
    expect(c.requests).toHaveLength(1);
  });

  test('FakeNetStats records calls and aggregates like the real service', () => {
    const n = new FakeNetStats();
    n.record(3, { rtt: 40, dlKbps: null }, 1_000);
    n.record(3, { rtt: 60, dlKbps: 800 }, 2_000);
    expect(n.recorded).toEqual([
      { userId: 3, sample: { rtt: 40, dlKbps: null }, at: 1_000 },
      { userId: 3, sample: { rtt: 60, dlKbps: 800 }, at: 2_000 },
    ]);
    expect(n.stats(10_000, 2_000).users).toEqual([
      { userId: 3, samples: 2, rttP50: 50, rttP95: 59, dlKbpsP50: 800, lastSampleAt: 2_000 },
    ]);
    n.cannedStats = { windowMs: 1, users: [] };
    expect(n.stats(10_000, 2_000)).toEqual({ windowMs: 1, users: [] });
  });
});

test('fakeServices() boots a core with every business module faked', async () => {
  const f = fakeServices();
  f.compile.worker = { slots: 1 } as never;
  const s = await startTestServer({ overrides: f.overrides });
  try {
    expect(s.deps.channels).toBe(f.channels);
    expect(s.deps.docs).toBe(f.docs);
    expect(s.deps.netStats).toBe(f.netStats);
    expect((await read(await fetch(`${s.url}/healthz`))).worker).toBe('up');
    const u = await s.createUser();
    s.deps.sessions.destroy(u.sessionId);
    expect(f.collab.disconnectedSessions).toEqual([u.sessionId]);
  } finally {
    await s.close();
  }
  expect(f.collab.shutdowns).toBe(1);
});
