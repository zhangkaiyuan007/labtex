import type { ServerEvent } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { SqlAccessService } from '../access/access.ts';
import { SqliteSettingsStore } from '../config/settings.ts';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { addChannelMember, addProjectMember, insertChannel, insertProject, insertTopic, insertUser } from '../testing/factories.ts';
import { SseEventHub, type HubOptions, type SseConnection } from './hub.ts';

interface Frame { id: string | null; event: string; data: unknown; comment?: string }

/** Reads frames off a connection's stream as the HTTP layer would. */
function frames(conn: SseConnection) {
  const reader = conn.stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const queue: Frame[] = [];
  let done = false;
  async function fill(): Promise<void> {
    const { value, done: d } = await reader.read();
    if (d) {
      done = true;
      return;
    }
    buf += decoder.decode(value);
    let sep: number;
    while ((sep = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const f: Frame = { id: null, event: '', data: null };
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) {
          f.comment ??= line;                       // `: ping` (possibly followed by an id-only line)
          continue;
        }
        const [k, ...rest] = line.split(': ');
        const v = rest.join(': ');
        if (k === 'id') f.id = v;
        if (k === 'event') f.event = v;
        if (k === 'data') f.data = JSON.parse(v);
      }
      queue.push(f);
    }
  }
  return {
    async next(): Promise<Frame> {
      while (queue.length === 0 && !done) await fill();
      const f = queue.shift();
      if (!f) throw new Error('stream ended');
      return f;
    },
    /** Frames that arrive within a few ticks (for "nothing more arrived" assertions). */
    async drain(ms = 30): Promise<Frame[]> {
      const end = Date.now() + ms;
      while (Date.now() < end && !done) {
        await Promise.race([fill(), new Promise(r => setTimeout(r, end - Date.now()))]);
      }
      return queue.splice(0);
    },
    cancel: () => reader.cancel(),
  };
}

let db: SqliteDb;
let access: SqlAccessService;
const hubs: SseEventHub[] = [];

function newHub(opts: HubOptions = {}): SseEventHub {
  const h = new SseEventHub({ db, access }, opts);
  hubs.push(h);
  return h;
}

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  access = new SqlAccessService({ db, settings: new SqliteSettingsStore(db) });
});
afterEach(() => {
  for (const h of hubs.splice(0)) h.close();
});

const ping = (n: number): ServerEvent => ({ type: 'worker.status', status: 'up', engineImpl: `e${n}` });

describe('delivery', () => {
  test('hello first (carrying the current id), then events for the recipient only', async () => {
    const hub = newHub();
    const a = insertUser(db).id;
    const b = insertUser(db).id;
    const fa = frames(hub.connect({ sessionId: 1, userId: a, lastEventId: null }));
    const fb = frames(hub.connect({ sessionId: 2, userId: b, lastEventId: null }));
    const hello = await fa.next();
    expect(hello).toMatchObject({ event: 'hello', id: String(hub.lastSeq), data: { type: 'hello', epoch: hub.epoch, userId: a } });
    await fb.next();

    hub.publish(ping(1), { kind: 'users', userIds: [a] });
    hub.publish(ping(2), { kind: 'users', userIds: [a, b] });
    expect(await fa.next()).toMatchObject({ event: 'worker.status', data: ping(1), id: String(hub.lastSeq - 1) });
    expect(await fa.next()).toMatchObject({ data: ping(2), id: String(hub.lastSeq) });
    expect(await fb.next()).toMatchObject({ data: ping(2) });          // b never saw event 1
  });

  test('redact runs per recipient: rewritten, or skipped on null', async () => {
    const hub = newHub();
    const [a, b, c] = [insertUser(db).id, insertUser(db).id, insertUser(db).id];
    const f = [a, b, c].map((u, i) => frames(hub.connect({ sessionId: i + 1, userId: u, lastEventId: null })));
    for (const x of f) await x.next();
    hub.publish(ping(1), { kind: 'users', userIds: [a, b, c] }, {
      redact: u => (u === a ? ping(1) : u === b ? { ...ping(1), engineImpl: 'hidden' } as ServerEvent : null),
    });
    hub.publish(ping(2), { kind: 'users', userIds: [a, b, c] });
    expect((await f[0]!.next()).data).toEqual(ping(1));
    expect((await f[1]!.next()).data).toMatchObject({ engineImpl: 'hidden' });
    expect((await f[2]!.next()).data).toEqual(ping(2));               // c skipped event 1
  });

  test('a user with several connections gets every event on each; pings are comments with an id', async () => {
    const hub = newHub({ pingMs: 15 });
    const u = insertUser(db).id;
    const other = insertUser(db).id;
    const f1 = frames(hub.connect({ sessionId: 1, userId: u, lastEventId: null }));
    const f2 = frames(hub.connect({ sessionId: 2, userId: u, lastEventId: null }));
    await f1.next();
    await f2.next();
    hub.publish(ping(1), { kind: 'users', userIds: [u] });
    hub.publish(ping(2), { kind: 'users', userIds: [other] });      // not for u, but the ping still covers it
    expect((await f1.next()).data).toEqual(ping(1));
    expect((await f2.next()).data).toEqual(ping(1));
    const keepAlive = await f1.next();
    expect(keepAlive).toMatchObject({ comment: ': ping', event: '', data: null, id: String(hub.lastSeq) });
  });
});

describe('replay and resync', () => {
  test('Last-Event-ID replays missed events through the same redact as live delivery', async () => {
    const hub = newHub();
    const [a, b] = [insertUser(db).id, insertUser(db).id];
    const redact = (u: number): ServerEvent | null => (u === a ? { type: 'worker.status', status: 'down', engineImpl: 'for-a' } : null);

    const live = frames(hub.connect({ sessionId: 100, userId: a, lastEventId: null }));   // stays connected throughout
    const conn = hub.connect({ sessionId: 1, userId: a, lastEventId: null });
    const f = frames(conn);
    await live.next();
    const hello = await f.next();
    hub.publish(ping(1), { kind: 'users', userIds: [a] });
    const seen = await f.next();
    await f.cancel();                                               // the browser lost the connection
    expect(conn.closed).toBe(true);

    hub.publish(ping(2), { kind: 'users', userIds: [a, b] }, { redact });
    hub.publish(ping(3), { kind: 'users', userIds: [b] });          // not for a
    hub.publish(ping(4), { kind: 'users', userIds: [a] });

    const again = frames(hub.connect({ sessionId: 1, userId: a, lastEventId: seen.id }));
    expect(await again.next()).toMatchObject({ event: 'hello', id: null });
    const replayed = [await again.next(), await again.next()];
    const liveFrames = [await live.next(), await live.next(), await live.next()].slice(1);   // skip ping(1)
    expect(replayed).toEqual(liveFrames);
    expect(replayed.map(r => r.data)).toEqual([{ type: 'worker.status', status: 'down', engineImpl: 'for-a' }, ping(4)]);
    expect(await again.drain()).toEqual([]);
    expect(hello.id).not.toBeNull();
  });

  test('an id older than the buffer → resync gap (count limit)', async () => {
    const hub = newHub({ replayMaxEvents: 3 });
    const u = insertUser(db).id;
    const start = String(hub.lastSeq);
    for (let i = 0; i < 5; i++) hub.publish(ping(i), { kind: 'users', userIds: [u] });
    const f = frames(hub.connect({ sessionId: 1, userId: u, lastEventId: start }));
    await f.next();
    expect(await f.next()).toMatchObject({ event: 'resync', data: { type: 'resync', reason: 'gap' }, id: String(hub.lastSeq) });
    // Still inside the buffer: replay works.
    const g = frames(hub.connect({ sessionId: 2, userId: u, lastEventId: String(hub.lastSeq - 2) }));
    await g.next();
    expect((await g.next()).data).toEqual(ping(3));
  });

  test('an id older than the buffer → resync gap (age limit)', async () => {
    let clock = 1_000_000;
    const hub = newHub({ now: () => clock, replayMaxAgeMs: 1000 });
    const u = insertUser(db).id;
    const start = String(hub.lastSeq);
    hub.publish(ping(1), { kind: 'users', userIds: [u] });
    clock += 5000;
    hub.publish(ping(2), { kind: 'users', userIds: [u] });
    const f = frames(hub.connect({ sessionId: 1, userId: u, lastEventId: start }));
    await f.next();
    expect((await f.next()).data).toEqual({ type: 'resync', reason: 'gap' });
  });

  test('an id from another process → resync epoch; garbage → resync gap', async () => {
    const hub = newHub();
    const u = insertUser(db).id;
    for (const [last, reason] of [['42', 'epoch'], [String(hub.lastSeq + 10), 'epoch'], ['abc', 'gap']] as const) {
      const f = frames(hub.connect({ sessionId: 1, userId: u, lastEventId: last }));
      await f.next();
      expect((await f.next()).data).toEqual({ type: 'resync', reason });
    }
  });

  test('backpressure: a connection over its backlog is closed; a reconnect replays, or resyncs when the replay is too big', async () => {
    const hub = newHub({ backlogMaxEvents: 5 });
    const u = insertUser(db).id;
    const conn = hub.connect({ sessionId: 7, userId: u, lastEventId: null });   // nobody reads it
    for (let i = 0; i < 10; i++) hub.publish(ping(i), { kind: 'users', userIds: [u] });
    expect(conn.closed).toBe(true);
    expect(hub.connectedUserIds()).toEqual([]);
    // Replaying all ten would overflow the new connection too.
    const f = frames(hub.connect({ sessionId: 7, userId: u, lastEventId: String(hub.lastSeq - 9) }));
    await f.next();
    expect((await f.next()).data).toEqual({ type: 'resync', reason: 'overflow' });
    // What fits is replayed from the buffer, dropped frames included.
    const g = frames(hub.connect({ sessionId: 7, userId: u, lastEventId: String(hub.lastSeq - 3) }));
    await g.next();
    expect([(await g.next()).data, (await g.next()).data, (await g.next()).data]).toEqual([ping(7), ping(8), ping(9)]);
  });

  test('one tab falling behind does not resync another tab of the same session', async () => {
    const hub = newHub({ backlogMaxEvents: 5 });
    const u = insertUser(db).id;
    const slow = hub.connect({ sessionId: 7, userId: u, lastEventId: null });   // never read
    const fast = frames(hub.connect({ sessionId: 7, userId: u, lastEventId: null }));
    await fast.next();
    let lastSeen: string | null = null;
    for (let i = 0; i < 8; i++) {
      hub.publish(ping(i), { kind: 'users', userIds: [u] });
      lastSeen = (await fast.next()).id;                               // keeps up
    }
    expect(slow.closed).toBe(true);
    await fast.cancel();
    hub.publish(ping(8), { kind: 'users', userIds: [u] });
    const again = frames(hub.connect({ sessionId: 7, userId: u, lastEventId: lastSeen }));
    expect((await again.next()).event).toBe('hello');
    expect((await again.next()).data).toEqual(ping(8));
  });

  test('a quiet user resumes from the ping id instead of falling out of the buffer', async () => {
    let clock = 1_000_000;
    const hub = newHub({ now: () => clock, replayMaxAgeMs: 1000, pingMs: 10 });
    const [quiet, busy] = [insertUser(db).id, insertUser(db).id];
    const f = frames(hub.connect({ sessionId: 1, userId: quiet, lastEventId: null }));
    await f.next();
    hub.publish(ping(1), { kind: 'users', userIds: [busy] });
    let keepAlive = await f.next();
    while (keepAlive.id !== String(hub.lastSeq)) keepAlive = await f.next();
    await f.cancel();
    clock += 5000;                                                      // ping(1) ages out of the buffer
    hub.publish(ping(2), { kind: 'users', userIds: [busy] });
    hub.publish(ping(3), { kind: 'users', userIds: [quiet] });
    const again = frames(hub.connect({ sessionId: 1, userId: quiet, lastEventId: keepAlive.id }));
    expect((await again.next()).event).toBe('hello');
    expect((await again.next()).data).toEqual(ping(3));                // no resync
  });

  test('backpressure by bytes', () => {
    const hub = newHub({ backlogMaxBytes: 300 });
    const u = insertUser(db).id;
    const conn = hub.connect({ sessionId: 1, userId: u, lastEventId: null });
    hub.publish({ type: 'worker.status', status: 'up', engineImpl: 'x'.repeat(400) }, { kind: 'users', userIds: [u] });
    expect(conn.closed).toBe(true);
  });
});

describe('connections and presence', () => {
  test('closeSession, connectedUserIds, onPresence with grace period', async () => {
    const hub = newHub({ presenceGraceMs: 30 });
    const u = insertUser(db).id;
    const events: Array<[number, boolean]> = [];
    hub.onPresence((id, online) => events.push([id, online]));
    hub.connect({ sessionId: 1, userId: u, lastEventId: null });
    hub.connect({ sessionId: 2, userId: u, lastEventId: null });
    expect(hub.connectedUserIds()).toEqual([u]);
    expect(events).toEqual([[u, true]]);

    hub.closeSession(1);
    expect(hub.connectedUserIds()).toEqual([u]);
    hub.closeSession(2);
    expect(hub.connectedUserIds()).toEqual([]);
    // Back within the grace period: no offline/online flicker.
    hub.connect({ sessionId: 3, userId: u, lastEventId: null });
    await new Promise(r => setTimeout(r, 50));
    expect(events).toEqual([[u, true]]);
    hub.closeSession(3);
    await new Promise(r => setTimeout(r, 50));
    expect(events).toEqual([[u, true], [u, false]]);
  });

  test('a first connection that resyncs for overflow stays open and reports online once', async () => {
    const hub = newHub({ presenceGraceMs: 10, backlogMaxEvents: 3 });
    const u = insertUser(db).id;
    const events: Array<[number, boolean]> = [];
    hub.onPresence((id, online) => events.push([id, online]));
    const start = String(hub.lastSeq);
    for (let i = 0; i < 6; i++) hub.publish(ping(i), { kind: 'users', userIds: [u] });
    const conn = hub.connect({ sessionId: 1, userId: u, lastEventId: start });
    expect(conn.closed).toBe(false);
    expect(events).toEqual([[u, true]]);
    hub.closeSession(1);
    await new Promise(r => setTimeout(r, 30));
    expect(events).toEqual([[u, true], [u, false]]);
  });

  test('a connection closed before it was ever reported online produces no offline event', async () => {
    const hub = newHub({ presenceGraceMs: 10, backlogMaxBytes: 10 });   // even hello does not fit
    const u = insertUser(db).id;
    const events: Array<[number, boolean]> = [];
    hub.onPresence((id, online) => events.push([id, online]));
    const conn = hub.connect({ sessionId: 1, userId: u, lastEventId: null });
    expect(conn.closed).toBe(true);
    await new Promise(r => setTimeout(r, 30));
    expect(events).toEqual([]);
  });
});

describe('audiences', () => {
  test('project, channel (public = all non-guests + guest members), topic, projectAndChannel, all', async () => {
    const hub = newHub();
    const owner = insertUser(db).id;
    const member = insertUser(db).id;
    const guestMember = insertUser(db, { siteRole: 'guest' }).id;
    const guestOutside = insertUser(db, { siteRole: 'guest' }).id;
    const disabled = insertUser(db, { disabled: true }).id;
    const collaborator = insertUser(db).id;
    const pub = insertChannel(db, owner, { visibility: 'public' });
    const priv = insertChannel(db, owner, { visibility: 'private' });
    addChannelMember(db, pub.id, guestMember);
    addChannelMember(db, priv.id, member);
    const p = await insertProject(db, owner, { channelId: priv.id, channelRole: 'viewer' });
    addProjectMember(db, p.id, collaborator, 'commenter');
    const discussion = insertTopic(db, pub.id, owner);

    const all = [owner, member, guestMember, guestOutside, disabled, collaborator];
    const conns = new Map(all.map((u, i) => [u, frames(hub.connect({ sessionId: i + 1, userId: u, lastEventId: null }))]));
    for (const f of conns.values()) await f.next();
    const receivers = async (audience: Parameters<SseEventHub['publish']>[1]) => {
      hub.publish(ping(0), audience);
      const out: number[] = [];
      for (const [u, f] of conns) if ((await f.drain(10)).length > 0) out.push(u);
      return out.sort((x, y) => x - y);
    };
    const sorted = (xs: number[]) => [...xs].sort((x, y) => x - y);

    expect(await receivers({ kind: 'project', projectId: p.id })).toEqual(sorted([owner, member, collaborator]));
    expect(await receivers({ kind: 'channel', channelId: pub.id })).toEqual(sorted([owner, member, guestMember, collaborator]));
    expect(await receivers({ kind: 'channel', channelId: priv.id })).toEqual(sorted([owner, member]));
    expect(await receivers({ kind: 'topic', topicId: p.topicId })).toEqual(sorted([owner, member, collaborator]));
    expect(await receivers({ kind: 'topic', topicId: discussion })).toEqual(sorted([owner, member, guestMember, collaborator]));
    expect(await receivers({ kind: 'projectAndChannel', projectId: p.id })).toEqual(sorted([owner, member, collaborator]));
    expect(await receivers({ kind: 'all' })).toEqual(sorted([owner, member, collaborator]));
    expect(await receivers({ kind: 'users', userIds: [guestOutside] })).toEqual([guestOutside]);
  });

  test("a paper topic's messages reach project-only members through 'topic', never through 'channel'", async () => {
    const hub = newHub();
    const owner = insertUser(db).id;
    const channelMember = insertUser(db).id;
    const invitedGuest = insertUser(db, { siteRole: 'guest' }).id;     // invited to the paper only
    const ch = insertChannel(db, owner, { visibility: 'private' });
    addChannelMember(db, ch.id, channelMember);
    const p = await insertProject(db, owner, { channelId: ch.id, channelRole: 'none' });
    addProjectMember(db, p.id, invitedGuest, 'commenter');
    const f = new Map([owner, channelMember, invitedGuest].map((u, i) => [u, frames(hub.connect({ sessionId: i + 1, userId: u, lastEventId: null }))]));
    for (const x of f.values()) await x.next();
    const got = async () => {
      const out: number[] = [];
      for (const [u, x] of f) if ((await x.drain(10)).length > 0) out.push(u);
      return out.sort((a, b) => a - b);
    };

    hub.publish(ping(1), { kind: 'topic', topicId: p.topicId });
    expect(await got()).toEqual([owner, channelMember, invitedGuest].sort((a, b) => a - b));
    hub.publish(ping(2), { kind: 'channel', channelId: ch.id });
    expect(await got()).toEqual([owner, channelMember].sort((a, b) => a - b));
  });
});
