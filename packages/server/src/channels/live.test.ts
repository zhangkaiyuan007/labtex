// GET /api/live (#47), the channel's papers (#95) and the "1 篇在写" ids of Channel (§9.2: `channel_role =
// 'none'` → only the head count). #47 goes through PresenceService.forViewer; here that is FakePresence, which
// applies the real rule of access/redact.ts (collab.test.ts checks the same against WP3 and the SSE event).

import type * as T from '@labtex/shared';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { TestServer, TestUser } from '../testing/server.ts';
import { presenceUser, startChannelServer, type ChannelHarness } from './test-helpers.ts';

let h: ChannelHarness;
let s: TestServer;
let alice: TestUser;
let bob: TestUser;
let channel: T.Channel;

beforeEach(async () => {
  h = await startChannelServer();
  s = h.s;
  alice = await s.createUser();
  bob = await s.createUser();
  channel = await s.createChannel(alice);
  s.addChannelMember(channel.id, bob);
});

afterEach(async () => {
  await s.close();
});

test('readers with project.read get the people; channel_role none gives only the count; outsiders nothing', async () => {
  const open = await s.createProject(alice, { channelId: channel.id, name: 'Open' });
  const closed = await s.createProject(alice, { channelId: channel.id, name: 'Closed' });
  s.deps.db.run(`UPDATE projects SET channel_role = 'none' WHERE id = ?`, closed.id);
  s.deps.access.invalidate({ projectId: closed.id });
  h.presence.set(open.id, [presenceUser({ id: alice.id, displayName: 'Alice', colorIndex: 1 })]);
  h.presence.set(closed.id, [presenceUser({ id: alice.id, displayName: 'Alice', colorIndex: 1 }, { mode: 'editing' })]);

  const bobs = (await bob.api('GET /api/live', {})).projects;
  const o = bobs.find(p => p.projectId === open.id)!;
  expect(o).toMatchObject({ channelId: channel.id, topicId: open.topicId, projectName: 'Open', userCount: 1 });
  expect(o.users![0]!.userId).toBe(alice.id);
  expect(bobs.find(p => p.projectId === closed.id)).toMatchObject({ userCount: 1, users: null });

  // The same rule the SSE presence.project uses (§5.7).
  expect(s.deps.presence.forViewer(bob.id, closed.id)).toEqual({
    projectId: closed.id, channelId: channel.id, topicId: closed.topicId, projectName: 'Closed', userCount: 1, users: null,
  });
  expect(s.deps.presence.forViewer(alice.id, closed.id)!.users).toHaveLength(1);

  // The head count is of people editing: an idle or read-only presence is not "1 人在编辑" (final review #2).
  for (const mode of ['idle', 'viewing'] as const) {
    h.presence.set(closed.id, [presenceUser({ id: alice.id, displayName: 'Alice', colorIndex: 1 }, { mode })]);
    expect(s.deps.presence.forViewer(bob.id, closed.id)).toMatchObject({ userCount: 0, users: null });
    expect((await bob.api('GET /api/live', {})).projects.find(p => p.projectId === closed.id)).toBeUndefined();
    expect(s.deps.presence.forViewer(alice.id, closed.id)).toMatchObject({ userCount: 1, users: [{ mode }] });
  }

  const guest = await s.createUser({ siteRole: 'guest' });
  expect((await guest.api('GET /api/live', {})).projects).toEqual([]);
  s.addProjectMember(closed.id, guest, 'viewer');
  const guests = (await guest.api('GET /api/live', {})).projects;
  expect(guests.map(p => p.projectId)).toEqual([closed.id]);
  expect(guests[0]!.users).toHaveLength(1);

  // Channel.liveProjectIds only counts papers with someone in 'editing' mode.
  const ch = (await bob.api('GET /api/channels', {})).channels.find(c => c.id === channel.id)!;
  expect(ch.liveProjectIds).toEqual([open.id]);
});

test('a deleted paper and a paper without its topic are never listed, whoever asks', async () => {
  const gone = await s.createProject(alice, { channelId: channel.id, name: 'Gone' });
  const orphan = await s.createProject(alice, { channelId: channel.id, name: 'Orphan' });
  const kept = await s.createProject(alice, { channelId: channel.id, name: 'Kept' });
  for (const p of [gone, orphan, kept]) h.presence.set(p.id, [presenceUser({ id: alice.id, displayName: 'Alice', colorIndex: 1 })]);
  s.deps.db.run(`UPDATE projects SET deleted_at = ? WHERE id = ?`, Date.now(), gone.id);
  // What GC does before a physical delete (§3.4): the paper topic becomes a discussion.
  s.deps.db.run(`UPDATE topics SET kind = 'discussion', project_id = NULL WHERE id = ?`, orphan.topicId);
  s.deps.access.invalidate({ channelId: channel.id });

  for (const u of [alice, bob]) {
    expect((await u.api('GET /api/live', {})).projects.map(p => p.projectId)).toEqual([kept.id]);
    expect(s.deps.presence.forViewer(u.id, gone.id)).toBeNull();
    expect(s.deps.presence.forViewer(u.id, orphan.id)).toBeNull();
  }
});

test('#95: restricted rows for papers the reader cannot open; last build and last editor', async () => {
  const open = await s.createProject(alice, { channelId: channel.id, name: 'Open', files: { 'main.tex': 'x' } });
  const closed = await s.createProject(alice, { channelId: channel.id, name: 'Closed' });
  s.deps.db.run(`UPDATE projects SET channel_role = 'none' WHERE id = ?`, closed.id);
  s.deps.access.invalidate({ projectId: closed.id });
  for (const pid of [open.id, closed.id]) {
    s.deps.db.run(
      `INSERT INTO compiles(project_id, build_id, cache_key, stage, trigger, engine, compiler, main_path, format_state, outcome, has_pdf,
                            queued_at, started_at, finished_at) VALUES (?, ?, 'k', 'full', 'manual', 'fake-1', 'pdflatex', 'main.tex', 'disabled', 'errors', 1, 1, 1, 77)`,
      pid, `bbbbbbbb-000${pid}`);
  }
  s.deps.db.run(`INSERT INTO doc_updates(file_id, payload, user_id, created_at) VALUES (?, x'00', ?, 1)`, open.files[0]!.id, bob.id);

  const { projects } = await bob.api('GET /api/channels/:channelId/projects', { channelId: channel.id });
  const o = projects.find(r => r.project.id === open.id)!;
  expect(o.project).toMatchObject({ name: 'Open', myRole: 'editor', topicId: open.topicId, ownerId: alice.id });
  expect(o).toMatchObject({ channelRole: 'editor', lastBuild: { outcome: 'errors', finishedAt: 77 }, lastEditorId: bob.id });
  const c = projects.find(r => r.project.id === closed.id)!;
  expect(c.project).toEqual({ id: closed.id, name: 'Closed', restricted: true });
  expect(c).toMatchObject({ channelRole: 'none', lastBuild: { outcome: 'errors' }, lastEditorId: null });
});
