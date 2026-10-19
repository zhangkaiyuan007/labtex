import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { startTestServer } from './server.ts';
import { TEST_PASSWORD } from './factories.ts';

describe('startTestServer', () => {
  test('real HTTP on a random port, temp dataDir with private permissions, removed on close', async () => {
    const s = await startTestServer();
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(s.wsUrl).toBe(s.url.replace('http', 'ws'));
    expect(s.deps.config.publicUrl).toBe(s.url);
    expect(statSync(join(s.dataDir, 'labtex.db')).mode & 0o777).toBe(0o600);
    expect((await fetch(`${s.url}/healthz`)).status).toBe(200);
    await s.close();
    expect(existsSync(s.dataDir)).toBe(false);
  });

  test('createUser / createChannel / createProject', async () => {
    const s = await startTestServer();
    try {
      const alice = await s.createUser({ displayName: '爱丽丝', colorIndex: 5 });
      const guest = await s.createUser({ siteRole: 'guest' });
      expect(alice).toMatchObject({ displayName: '爱丽丝', colorIndex: 5, siteRole: 'member', password: TEST_PASSWORD });
      expect(alice.cookie).toBe(`labtex_sid=${alice.token}`);
      expect(s.deps.sessions.lookup(alice.token)?.userId).toBe(alice.id);
      expect(guest.siteRole).toBe('guest');

      const ch = await s.createChannel(alice, { name: 'Lab', visibility: 'private' });
      expect(ch).toMatchObject({ name: 'Lab', visibility: 'private', myRole: 'admin', memberCount: 1, archived: false });
      expect(s.deps.db.get('SELECT kind, title FROM topics WHERE id = ?', ch.generalTopicId)).toEqual({ kind: 'general', title: '一般' });

      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
      const p = await s.createProject(alice, {
        name: 'Thesis', channelId: ch.id,
        files: { 'main.tex': '\\documentclass{article}', 'chapters/intro.tex': 'Intro', 'figures/a.png': png },
      });
      expect(p).toMatchObject({ name: 'Thesis', channelId: ch.id, myRole: 'owner', ownerId: alice.id, archived: false });
      expect(p.files.map(f => `${f.kind}:${f.path}`).sort())
        .toEqual(['binary:figures/a.png', 'folder:chapters', 'folder:figures', 'text:chapters/intro.tex', 'text:main.tex']);
      expect(p.settings.mainFileId).toBe(p.files.find(f => f.path === 'main.tex')!.id);
      expect(p.members).toEqual([{ userId: alice.id, role: 'owner', source: 'explicit' }]);
      const bin = p.files.find(f => f.kind === 'binary')!;
      expect(s.deps.blobs.has(bin.contentHash!)).toBe(true);
      expect(s.deps.db.get('SELECT text FROM doc_state WHERE file_id = ?', p.settings.mainFileId)).toEqual({ text: '\\documentclass{article}' });
      expect(s.deps.access.projectRole(alice.id, p.id)).toBe('owner');
      // The paper topic exists and the channel members derive the default role.
      const bob = await s.createUser();
      s.addChannelMember(ch.id, bob);
      expect(s.deps.access.projectRole(bob.id, p.id)).toBe('editor');
      expect(s.deps.access.topicAccess(bob.id, p.topicId)).toEqual({ canRead: true, canPost: true });

      // Without a channel, one is created for the owner.
      const q = await s.createProject(alice);
      expect(q.channelId).not.toBe(ch.id);

      const second = s.newSession(alice);
      expect(second.sessionId).not.toBe(alice.sessionId);
    } finally {
      await s.close();
    }
  });

  test('crash() then restart(): same dataDir, data survives, new process epoch', async () => {
    const s = await startTestServer({ settings: { compile: { fastTimeoutMs: 1000 } } });
    const alice = await s.createUser();
    const p = await s.createProject(alice, { files: { 'main.tex': 'x' } });
    const epoch = s.core.hub.epoch;
    const ev = await s.events(alice);
    await ev.next('hello');
    await s.crash();
    await ev.ended;
    await expect(fetch(`${s.url}/healthz`)).rejects.toThrow();

    await new Promise(r => setTimeout(r, 5));
    const s2 = await s.restart();
    try {
      expect(s2.dataDir).toBe(s.dataDir);
      expect(s2.deps.settings.get().compile.fastTimeoutMs).toBe(1000);     // persisted, not re-applied
      expect(s2.deps.access.projectRole(alice.id, p.id)).toBe('owner');
      expect(s2.deps.sessions.lookup(alice.token)?.userId).toBe(alice.id);  // sessions survive restarts
      const ev2 = await s2.events({ ...alice, cookie: alice.cookie });
      expect((await ev2.next('hello')).epoch).toBeGreaterThan(epoch);
    } finally {
      await s2.close();
    }
    expect(existsSync(s.dataDir)).toBe(false);                               // the restarted server cleaned up
    await s.close();                                                         // closing the crashed one is a no-op
  });

  test('TestUser.api throws HttpError with the server code', async () => {
    const s = await startTestServer();
    try {
      const u = await s.createUser();
      await expect(u.api('GET /api/projects/:projectId', { projectId: 1 })).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      await s.close();
    }
  });
});
