// /api/events over real HTTP (ARCH §5.6, WP0 acceptance): hello, delivery, Last-Event-ID replay through the
// same redact as live delivery, resync on overflow, logout closing the stream.

import type { ServerEvent } from '@labtex/shared';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { messageEventOptions } from '../access/redact.ts';
import { startTestServer, waitFor, type TestServer, type TestUser } from '../testing/server.ts';

let s: TestServer;
let alice: TestUser;
let bob: TestUser;

beforeAll(async () => {
  s = await startTestServer({ hub: { backlogMaxEvents: 50 } });
  alice = await s.createUser();
  bob = await s.createUser();
});
afterAll(async () => {
  await s?.close();
});

const status = (n: number): ServerEvent => ({ type: 'worker.status', status: 'up', engineImpl: `e${n}` });

describe('/api/events', () => {
  test('401 without a session; headers and hello', async () => {
    const res = await fetch(`${s.url}/api/events`);
    expect(res.status).toBe(401);

    // The hello carries the sequence number of the moment the stream opened. Alice's first stream also makes
    // WP1 publish user.presence (online) to her, which comes after the hello with the next id.
    const seqAtConnect = s.core.hub.lastSeq;
    const ev = await s.events(alice);
    expect(ev.status).toBe(200);
    const hello = await ev.next('hello');
    expect(hello).toMatchObject({ userId: alice.id, epoch: s.core.hub.epoch });
    expect(ev.frames[0]!.id).toBe(String(seqAtConnect));
    expect(await ev.next('user.presence')).toMatchObject({ userId: alice.id, online: true });
    expect(ev.frames[1]).toMatchObject({ event: 'user.presence', id: String(seqAtConnect + 1) });
    expect(s.core.hub.lastSeq).toBe(seqAtConnect + 1);
    ev.close();

    const raw = await fetch(`${s.url}/api/events`, { headers: { Cookie: alice.cookie } });
    expect(raw.headers.get('Content-Type')).toBe('text/event-stream; charset=utf-8');
    expect(raw.headers.get('Cache-Control')).toBe('no-store');
    expect(raw.headers.get('X-Accel-Buffering')).toBe('no');
    await raw.body?.cancel();
  });

  test('Last-Event-ID replay goes through the same per-reader redaction as live delivery', async () => {
    const p = await s.createProject(alice, { files: { 'main.tex': 'x' } });
    const fileId = p.files[0]!.id;
    const channel = await s.createChannel(alice);
    s.addChannelMember(channel.id, bob);
    const g = channel.generalTopicId;
    // A quote into alice's project, posted in a channel both can read: bob may not see the quoted text.
    const message = s.deps.messages.insert({
      container: { kind: 'topic', topicId: g }, authorId: alice.id, kind: 'quote', body: 'look',
      anchor: { projectId: p.id, fileId, pathHint: 'main.tex', lineHint: 1, lineEnd: 1, from: 'AQ==', to: 'Ag==', quotedText: 'secret', section: null, sha: null },
    });
    const publish = () => {
      const ev = { type: 'message.created' as const, message, channelId: null };
      s.deps.events.publish(ev, { kind: 'users', userIds: [alice.id, bob.id] }, messageEventOptions(s.deps.access, ev));
    };

    const bobLive = await s.events(bob);                     // stays connected: the live reference
    const bobLater = await s.events(bob);                    // will miss the events and reconnect
    await bobLive.next('hello');
    await bobLater.next('hello');
    s.deps.events.publish(status(1), { kind: 'users', userIds: [bob.id] });
    await bobLater.next('worker.status');
    const resumeFrom = bobLater.lastEventId!;
    bobLater.close();
    await bobLater.ended;
    publish();
    s.deps.events.publish(status(2), { kind: 'users', userIds: [bob.id] });

    const live = await bobLive.next('message.created');
    const replay = await s.events(bob, { lastEventId: resumeFrom });
    await replay.next('hello');
    const replayed = await replay.next('message.created');
    expect(replayed).toEqual(live);
    expect(replayed.message.anchor).toMatchObject({ redacted: true, quotedText: '', pathHint: '' });
    expect((await replay.next('worker.status')).engineImpl).toBe('e2');
    // The frame ids match too: the replay is the same event, not a copy.
    const idOf = (st: typeof replay) => st.frames.find(f => f.event === 'message.created')!.id;
    expect(idOf(replay)).toBe(idOf(bobLive));

    const aliceView = await s.events(alice, { lastEventId: resumeFrom });
    expect((await aliceView.next('message.created')).message.anchor!.quotedText).toBe('secret');
    for (const st of [bobLive, replay, aliceView]) st.close();
  });

  test('a stream that falls behind is closed; its reconnect replays, or resyncs when the replay is too big', async () => {
    const carol = await s.createUser();
    const before = String(s.core.hub.lastSeq);
    const res = await fetch(`${s.url}/api/events`, { headers: { Cookie: carol.cookie } });   // opened, never read
    await waitFor(() => s.deps.events.connectedUserIds().includes(carol.id));
    const big = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 400; i++) {
      s.deps.events.publish({ type: 'worker.status', status: 'up', engineImpl: big }, { kind: 'users', userIds: [carol.id] });
      if (!s.deps.events.connectedUserIds().includes(carol.id)) break;
      await new Promise(r => setImmediate(r));
    }
    await waitFor(() => !s.deps.events.connectedUserIds().includes(carol.id), 5000, 'overflow close');
    await res.body?.cancel().catch(() => {});
    for (let i = 0; i < 60; i++) s.deps.events.publish(status(i), { kind: 'users', userIds: [carol.id] });

    // Everything since `before` (over 50 events) does not fit a fresh connection's backlog either.
    const again = await s.events(carol, { lastEventId: before });
    await again.next('hello');
    expect(await again.next('resync')).toEqual({ type: 'resync', reason: 'overflow' });
    again.close();
    // A recent id is simply replayed.
    const recent = await s.events(carol, { lastEventId: String(s.core.hub.lastSeq - 1) });
    await recent.next('hello');
    expect((await recent.next('worker.status')).engineImpl).toBe('e59');
    recent.close();
  });

  test('HEAD answers with the stream headers and opens no hub connection', async () => {
    const erin = await s.createUser();
    const presence: boolean[] = [];
    const off = s.deps.events.onPresence((u, online) => {
      if (u === erin.id) presence.push(online);
    });
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${s.url}/api/events`, { method: 'HEAD', headers: { Cookie: erin.cookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('text/event-stream; charset=utf-8');
    }
    expect(s.deps.events.connectedUserIds()).not.toContain(erin.id);
    expect(presence).toEqual([]);
    off();
  });

  test('a client that goes away is dropped even when nothing is being written to it', async () => {
    const frank = await s.createUser();
    const ctl = new AbortController();
    const res = await fetch(`${s.url}/api/events`, { headers: { Cookie: frank.cookie }, signal: ctl.signal });
    expect(res.status).toBe(200);
    await waitFor(() => s.deps.events.connectedUserIds().includes(frank.id));
    ctl.abort();
    await waitFor(() => !s.deps.events.connectedUserIds().includes(frank.id), 5000, 'abort close');
  });

  test('logging out (Sessions.destroy) ends the stream', async () => {
    const dave = await s.createUser();
    const ev = await s.events(dave);
    await ev.next('hello');
    s.deps.sessions.destroy(dave.sessionId);
    await ev.ended;
    expect(s.deps.events.connectedUserIds()).not.toContain(dave.id);
    expect((await fetch(`${s.url}/api/events`, { headers: { Cookie: dave.cookie } })).status).toBe(401);
  });
});
