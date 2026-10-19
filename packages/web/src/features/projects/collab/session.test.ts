// CollabSessionImpl against the in-memory transport and local store (collab/memory.ts): local-first opening,
// serverSynced, unsynced edits, waitForSynced, the LRU, tab ids, read-only, NetPing probes and reconnects
// (fake timers), beforeunload, destroy. ARCH §5.5, §11 WP3 acceptance "本地优先" and "NetPing (client)".

import { fileDoc, NET_PING_INTERVAL_MS, presenceDoc, type AwarenessUser } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { onNetworkChange, type NetworkEnv } from '../../../app/net.ts';
import { createNetPinger } from '../../../app/netping.ts';
import { netProbeTimeoutMs, useNet } from '../../../app/stores/net.ts';
import { localFileDbName } from './local.ts';
import { MemoryLocalStore, MemoryServer, MemoryTransport, settle } from './memory.ts';
import { ACK_RECORD_MS, CollabSessionImpl, LOCAL_LOAD_BUDGET_MS, readOnlyFromDetail, stateVectorAhead, type CollabSessionOptions } from './session.ts';

const USER: AwarenessUser = { id: 1, name: 'Alice', colorIndex: 2, color: 'var(--lt-user-2)', colorLight: 'x' };
const P = 7;

class FakeEnv implements NetworkEnv {
  window = new EventTarget();
  document = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
  connection = new EventTarget();
  t = 0;
  now = () => this.t;
}

interface Setup {
  server: MemoryServer;
  transport: MemoryTransport;
  local: MemoryLocalStore;
  session: CollabSessionImpl;
  env: FakeEnv;
  win: EventTarget;
  transportUp: boolean[];
  scopeChanges: number;
}

const sessions: CollabSessionImpl[] = [];

/** A short rejectedSettleMs (REJECTED_SETTLE_MS in production) for the tests, on real timers. */
const SETTLE = 30;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Opens a file and waits until the server's state has merged. */
async function openSynced(s: Setup, fileId: number) {
  const pending = s.session.openFile(fileId);
  await settle(60);
  const h = await pending;
  await h.whenServerSynced();
  await settle(20);
  return h;
}

function setup(o: { local?: MemoryLocalStore; server?: MemoryServer; hint?: boolean | null; autoOpen?: boolean; opts?: Partial<CollabSessionOptions> } = {}): Setup {
  const server = o.server ?? new MemoryServer();
  const transport = new MemoryTransport(server, { autoOpen: o.autoOpen });
  const local = o.local ?? new MemoryLocalStore();
  const env = new FakeEnv();
  const win = new EventTarget();
  const s = { server, transport, local, env, win, transportUp: [] as boolean[], scopeChanges: 0 } as Setup;
  s.session = new CollabSessionImpl(P, {
    userId: 1, user: USER, transport, local, tabId: 'tab-a',
    network: cb => onNetworkChange(cb, env),
    pinger: opts => createNetPinger({ ...opts, document: env.document }),
    net: { setTransportUp: up => s.transportUp.push(up) },
    window: win as unknown as Window,
    readOnlyHint: () => o.hint ?? null,
    onScopeChange: () => s.scopeChanges++,
    ...o.opts,
  });
  sessions.push(s.session);
  return s;
}

beforeEach(() => {
  useNet.getState().reset();
});

afterEach(() => {
  for (const s of sessions.splice(0)) s.destroy();
  vi.useRealTimers();
});

describe('local-first openFile', () => {
  test('with a local copy: resolves before the server answers; serverSynced turns true once and the server state merges in', async () => {
    const local = new MemoryLocalStore();
    local.seed(localFileDbName(1, 5), d => d.getText('content').insert(0, 'local copy'));
    const server = new MemoryServer();
    // The server copy is the same history plus an edit made elsewhere since.
    for (const u of local.data.get(localFileDbName(1, 5))!) {
      const { applyUpdate } = await import('yjs');
      applyUpdate(server.doc(fileDoc(5)), u);
    }
    server.edit(fileDoc(5), t => t.insert(t.length, ' + remote'));
    const { session, transport } = setup({ local, server });
    transport.mode = 'hold';                        // the network is slow: nothing arrives yet
    const h = await session.openFile(5);
    expect(h.serverSynced).toBe(false);
    expect(h.text.toString()).toBe('local copy');
    const seen: boolean[] = [];
    void h.whenServerSynced().then(() => seen.push(h.serverSynced));
    for (let i = 0; i < 10; i++) {
      transport.flush();
      await settle();
    }
    expect(h.serverSynced).toBe(true);
    expect(seen).toEqual([true]);
    expect(h.text.toString()).toBe('local copy + remote');
    // A reconnect does not turn it back.
    transport.socket.drop();
    expect(h.serverSynced).toBe(true);
  });

  test('without a local copy: resolves on the first server sync, serverSynced already true', async () => {
    const server = new MemoryServer();
    server.edit(fileDoc(3), t => t.insert(0, 'from server'));
    const { session, transport } = setup({ server });
    transport.mode = 'hold';
    let resolved = false;
    const p = session.openFile(3).then(h => {
      resolved = true;
      return h;
    });
    await settle();
    expect(resolved).toBe(false);
    transport.mode = 'up';
    transport.flush();
    const h = await p;
    expect(h.serverSynced).toBe(true);
    expect(h.text.toString()).toBe('from server');
    await expect(h.whenServerSynced()).resolves.toBeUndefined();
  });

  test('a copy the paper cannot claim (recorded for another paper) is never loaded: the server state alone', async () => {
    const local = new MemoryLocalStore();
    local.seed(localFileDbName(1, 5), d => d.getText('content').insert(0, 'CONFIDENTIAL text of another paper'));
    const server = new MemoryServer();
    server.edit(fileDoc(5), t => t.insert(0, 'B notes'));
    const claims: number[] = [];
    const { session } = setup({ local, server, opts: { claimLocalCopy: async id => (claims.push(id), false) } });
    const h = await session.openFile(5);
    expect(claims).toEqual([5]);
    expect(local.opened).toEqual([]);
    expect(h.serverSynced).toBe(true);
    for (let i = 0; i < 5; i++) await settle();
    expect(h.text.toString()).toBe('B notes');
    expect(server.doc(fileDoc(5)).getText('content').toString()).toBe('B notes');
  });

  test('a claimed copy loads as before; once the paper is gone (closeLocalCopies) no copy opens again', async () => {
    const local = new MemoryLocalStore();
    local.seed(localFileDbName(1, 5), d => d.getText('content').insert(0, 'mine'));
    const { session, transport } = setup({ local, opts: { claimLocalCopy: async () => true } });
    transport.mode = 'hold';
    const h = await session.openFile(5);
    expect(h.text.toString()).toBe('mine');
    expect(local.opened).toEqual([localFileDbName(1, 5)]);
    session.closeLocalCopies();
    void session.openFile(6);
    for (let i = 0; i < 5; i++) await settle();
    expect(local.opened).toEqual([localFileDbName(1, 5)]);
  });

  test('a slow local store does not hold the file up past the budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    const local = new MemoryLocalStore();
    local.hold = true;
    const server = new MemoryServer();
    server.edit(fileDoc(4), t => t.insert(0, 'srv'));
    const { session } = setup({ local, server });
    const p = session.openFile(4);
    await vi.advanceTimersByTimeAsync(LOCAL_LOAD_BUDGET_MS + 1);
    await settle();
    const h = await p;
    expect(h.text.toString()).toBe('srv');
    expect(h.serverSynced).toBe(true);
  });

  test('edits made offline from the local copy are kept, counted, stored locally and sent on connect', async () => {
    const local = new MemoryLocalStore();
    local.seed(localFileDbName(1, 5), d => d.getText('content').insert(0, 'abc'));
    const server = new MemoryServer();
    const { session, transport } = setup({ local, server, autoOpen: false });   // offline from the start
    const h = await session.openFile(5);
    expect(h.serverSynced).toBe(false);
    h.text.insert(3, 'd');
    h.text.insert(4, 'e');
    expect(session.unsyncedCount()).toBe(2);
    expect(local.text(localFileDbName(1, 5))).toBe('abcde');   // the tab may close now: nothing is lost
    expect(await session.waitForSynced(0)).toBe(false);
    transport.socket.connectNow();
    await settle(60);
    expect(h.serverSynced).toBe(true);
    expect(server.text(fileDoc(5))).toBe('abcde');
    expect(session.unsyncedCount()).toBe(0);
  });

  test('the local load is not sent as one big update: only the difference travels', async () => {
    const local = new MemoryLocalStore();
    const big = 'x'.repeat(50_000);
    local.seed(localFileDbName(1, 9), d => d.getText('content').insert(0, big));
    const server = new MemoryServer();
    for (const u of local.data.get(localFileDbName(1, 9))!) (await import('yjs')).applyUpdate(server.doc(fileDoc(9)), u);
    const { session } = setup({ local, server });
    const h = await session.openFile(9);
    await h.whenServerSynced();
    await settle(40);
    const up = (server.received.get(fileDoc(9)) ?? []).reduce((n, u) => n + u.length, 0);
    expect(up).toBeLessThan(100);
    expect(session.unsyncedCount()).toBe(0);
  });
});

describe('syncing', () => {
  test('waitForSynced resolves true once the server acknowledged everything, false after the timeout', async () => {
    const { session, transport } = setup();
    const h = await session.openFile(1);
    await settle(40);
    expect(await session.waitForSynced(10)).toBe(true);
    transport.mode = 'hold';
    h.text.insert(0, 'k');
    expect(session.unsyncedCount()).toBe(1);
    const waiting = session.waitForSynced(5000);
    transport.mode = 'up';
    transport.flush();
    await settle(20);
    expect(await waiting).toBe(true);
    transport.mode = 'dead';
    h.text.insert(0, 'z');
    expect(await session.waitForSynced(20)).toBe(false);
  });

  test('two sessions converge through the server; tabId of file and presence awareness agree', async () => {
    const server = new MemoryServer();
    const a = setup({ server });
    const b = setup({ server, opts: { tabId: 'tab-b' } });
    const [ha, hb] = await Promise.all([a.session.openFile(2), b.session.openFile(2)]);
    ha.text.insert(0, 'A');
    hb.text.insert(0, 'B');
    await settle(60);
    expect(ha.text.toString()).toBe(hb.text.toString());
    expect(ha.awareness.getLocalState()).toMatchObject({ tabId: 'tab-a', user: { id: 1 } });
    expect(a.session.presence.awareness.getLocalState()).toMatchObject({ v: 1, tabId: 'tab-a' });
    a.session.presence.setLocal({ fileId: 2, mode: 'editing' });
    await settle(40);
    const seen = [...b.session.presence.states().values()].find(st => st.tabId === 'tab-a');
    expect(seen).toMatchObject({ fileId: 2, mode: 'editing' });
  });
});

describe('LRU', () => {
  test('keeps 8 file providers; evicts the least recently used released one, never a held or unsynced one', async () => {
    const { session, transport } = setup();
    const handles = [];
    for (let id = 1; id <= 8; id++) handles.push(await session.openFile(id));
    await settle(40);
    for (const h of handles) h.release();
    expect(session.openFileIds()).toHaveLength(8);
    // File 1 has an edit the server has not acknowledged; file 2 is held again.
    transport.mode = 'hold';
    const again1 = await session.openFile(1);
    again1.text.insert(0, 'pending');
    again1.release();
    const held2 = await session.openFile(2);
    transport.mode = 'up';
    const h9 = session.openFile(9);
    await settle(40);
    await h9;
    const open = session.openFileIds();
    expect(open).toHaveLength(8);
    expect(open).toContain(1);     // unsynced: kept
    expect(open).toContain(2);     // held: kept
    expect(open).not.toContain(3); // least recently used of the rest
    expect(transport.providerOf(fileDoc(3))).toBeUndefined();
    held2.release();
    transport.flush();
    await settle(40);
  });

  test('a file opened again from the LRU resolves at once with the same document', async () => {
    const { session } = setup();
    const h1 = await session.openFile(4);
    h1.text.insert(0, 'kept');
    h1.release();
    const h2 = await session.openFile(4);
    expect(h2.doc).toBe(h1.doc);
    expect(h2.serverSynced).toBe(true);
  });
});

describe('unsynced edits across a reload (the acknowledged state vector in the local copy)', () => {
  test('edits typed offline still count after a reload while offline, and stop counting once the server took them', async () => {
    const server = new MemoryServer();
    server.edit(fileDoc(6), t => t.insert(0, 'Server text.'));
    const local = new MemoryLocalStore();
    const name = localFileDbName(1, 6);
    // First visit, online: everything acknowledged, the vector is recorded.
    const first = setup({ server, local, opts: { rejectedSettleMs: SETTLE } });
    const h1 = await openSynced(first, 6);
    // Recorded at once (a page reloaded right after it synced still leaves a record).
    expect(local.acked.has(name)).toBe(true);
    await sleep(ACK_RECORD_MS + 50);
    expect(first.session.unsyncedFiles()).toBe(0);
    // Offline: an edit, then the tab goes away.
    first.transport.mode = 'dead';
    first.transport.socket.drop();
    h1.text.insert(h1.text.length, ' Typed offline.');
    expect(first.session.unsyncedFiles()).toBe(1);
    first.session.destroy();

    // Reloaded, still offline: the copy loads with the edit, which the server never acknowledged.
    const second = setup({ server, local, autoOpen: false });
    const h2 = await second.session.openFile(6);
    await settle(20);
    expect(h2.text.toString()).toBe('Server text. Typed offline.');
    expect(second.session.unsyncedFiles()).toBe(1);
    expect(second.session.unsyncedCount()).toBeGreaterThan(0);
    // Online again: the handshake sends it, the server takes it, nothing is pending any more.
    second.transport.socket.connectNow();
    await settle(60);
    expect(server.text(fileDoc(6))).toBe('Server text. Typed offline.');
    expect(second.session.unsyncedFiles()).toBe(0);
    expect(second.session.unsyncedCount()).toBe(0);
  });

  test('a copy without a record (older than the record) is not reported as unsynced; remote edits do not count', async () => {
    const server = new MemoryServer();
    server.edit(fileDoc(6), t => t.insert(0, 'Server text.'));
    const local = new MemoryLocalStore();
    local.seed(localFileDbName(1, 6), d => d.getText('content').insert(0, 'Old copy.'));
    const s = setup({ server, local, autoOpen: false });
    await s.session.openFile(6);
    await settle(20);
    expect(s.session.unsyncedFiles()).toBe(0);
    expect(stateVectorAhead(new Uint8Array([0]), new Uint8Array([0]))).toBe(false);
  });
});

describe('read-only', () => {
  test('the role decides before the handshake, the server scope after; a scope change asks for a reload', async () => {
    const server = new MemoryServer();
    server.readOnly.add(fileDoc(6));
    const local = new MemoryLocalStore();
    local.seed(localFileDbName(1, 6), d => d.getText('content').insert(0, 'x'));
    const s = setup({ server, local, hint: false, autoOpen: false });
    const h = await s.session.openFile(6);
    expect(h.readOnly).toBe(false);    // the page thought: editor
    s.transport.socket.connectNow();
    await settle(40);
    expect(h.readOnly).toBe(true);     // the server says read-only
    expect(s.scopeChanges).toBe(1);
    // Read-only connections' changes are never accepted: they do not count as waiting.
    h.text.insert(0, 'y');
    await settle(20);
    expect(s.session.unsyncedCount()).toBe(0);
  });

  test('a scope change reaches the handle holders at once (onReadOnlyChange), both ways', async () => {
    const server = new MemoryServer();
    const s = setup({ server, hint: false });
    const h = await s.session.openFile(6);
    await settle(40);
    expect(h.readOnly).toBe(false);
    const changes: boolean[] = [];
    h.onReadOnlyChange(() => changes.push(h.readOnly));
    // The owner makes me a viewer: the server reconnects the socket with the new scope.
    server.readOnly.add(fileDoc(6));
    s.transport.socket.reconnect('role changed');
    await settle(40);
    expect(changes).toEqual([true]);
    server.readOnly.delete(fileDoc(6));
    s.transport.socket.reconnect('role changed');
    await settle(40);
    expect(changes).toEqual([true, false]);
  });

  test('a file that turned read-only while holding changes the server refused starts afresh from the server', async () => {
    const server = new MemoryServer();
    server.edit(fileDoc(6), t => t.insert(0, 'Beta line.'));
    const discarded: Array<[number, string]> = [];
    const s = setup({ server, hint: false, opts: { rejectedSettleMs: SETTLE, onDiscarded: (id, text) => discarded.push([id, text]) } });
    const h = await openSynced(s, 6);
    expect(h.text.toString()).toBe('Beta line.');
    // Offline: I keep typing; meanwhile the owner makes me a viewer.
    s.transport.mode = 'dead';
    s.transport.socket.drop();
    h.text.insert(h.text.length, ' typed offline');
    server.readOnly.add(fileDoc(6));
    const replaced = vi.fn();
    h.onReplaced(replaced);
    s.transport.mode = 'up';
    s.transport.socket.connectNow();
    await settle(40);
    expect(replaced).not.toHaveBeenCalled();   // the server's answer to my SyncStep2 may still be on its way
    await sleep(SETTLE * 2);
    await settle(40);
    expect(replaced).toHaveBeenCalledTimes(1);
    // The local copy with the refused text is gone; a new open shows the server's text.
    expect(s.local.removed).toContain(localFileDbName(1, 6));
    h.release();
    const again = await s.session.openFile(6);
    await settle(40);
    expect(again.doc).not.toBe(h.doc);
    expect(again.text.toString()).toBe('Beta line.');
    expect(again.readOnly).toBe(true);
    expect(discarded).toEqual([[6, 'Beta line. typed offline']]);
    // Nothing of it reached the server, and nothing waits to be sent when the role comes back.
    expect(server.text(fileDoc(6))).toBe('Beta line.');
    expect(s.session.unsyncedCount()).toBe(0);
  });

  test('a read-only file with nothing refused is left alone (a viewer, a clean copy)', async () => {
    const server = new MemoryServer();
    server.edit(fileDoc(6), t => t.insert(0, 'Beta line.'));
    server.readOnly.add(fileDoc(6));
    const discarded = vi.fn();
    const s = setup({ server, hint: true, opts: { rejectedSettleMs: SETTLE, onDiscarded: discarded } });
    const h = await openSynced(s, 6);
    const replaced = vi.fn();
    h.onReplaced(replaced);
    await sleep(SETTLE * 2);
    await settle(40);
    expect(replaced).not.toHaveBeenCalled();
    expect(discarded).not.toHaveBeenCalled();
    expect(s.local.removed).toEqual([]);
  });

  test('readOnlyFromDetail: viewers, commenters and archived papers', () => {
    expect(readOnlyFromDetail({ myRole: 'editor', archived: false })).toBe(false);
    expect(readOnlyFromDetail({ myRole: 'commenter', archived: false })).toBe(true);
    expect(readOnlyFromDetail({ myRole: 'owner', archived: true })).toBe(true);
    expect(readOnlyFromDetail(undefined)).toBeNull();
  });
});

describe('status, NetPing and reconnects', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  });

  test('status follows the socket; transportUp mirrors it; a fresh probe on connect feeds the RTT', async () => {
    const s = setup({ autoOpen: false });
    expect(s.session.status()).toBe('connecting');
    const statuses: string[] = [];
    s.session.onStatus(st => statuses.push(st));
    s.transport.socket.connectNow();
    await settle(20);
    expect(s.session.status()).toBe('connected');
    expect(useNet.getState().history.length).toBeGreaterThan(0);
    s.transport.socket.drop();
    expect(s.session.status()).toBe('offline');
    expect(s.transportUp.at(-1)).toBe(false);
    s.transport.socket.connectNow();
    await settle(20);
    expect(statuses).toEqual(['connected', 'offline', 'connected']);
    expect(s.transportUp.at(-1)).toBe(true);
  });

  test('no ping before the presence document has synced: the first sample is the round trip, not the handshake', async () => {
    const sent: string[] = [];
    const s = setup({
      autoOpen: false,
      opts: { pinger: o => createNetPinger({ ...o, send: p => (sent.push(p), o.send(p)), document: new FakeEnv().document }) },
    });
    s.transport.mode = 'hold';                 // the socket opens, but the handshake answers are held back
    s.transport.socket.connectNow();
    expect(s.session.status()).toBe('connected');
    await vi.advanceTimersByTimeAsync(NET_PING_INTERVAL_MS + 10);
    expect(sent).toEqual([]);                  // neither the on-connect probe nor the scheduled ping
    s.transport.mode = 'up';
    s.transport.flush();                      // authenticated and synced: one probe goes out at once
    await settle(20);
    expect(sent).toHaveLength(1);
    expect(s.server.pings).toHaveLength(1);
    expect(useNet.getState().history).toHaveLength(1);
  });

  test("'online' with an open socket probes first: a pong in time means no reconnect", async () => {
    const s = setup();
    await settle(20);
    const pingsBefore = s.server.pings.length;
    s.env.window.dispatchEvent(new Event('online'));
    await settle(20);
    expect(s.server.pings.length).toBe(pingsBefore + 1);
    await vi.advanceTimersByTimeAsync(netProbeTimeoutMs() + 100);
    expect(s.transport.socket.reconnects).toEqual([]);
  });

  test("'online' on a dead connection: no pong within max(5 s, 3 × RTO) → reconnect, not before", async () => {
    const s = setup();
    await settle(20);
    s.transport.mode = 'dead';     // the socket still looks open
    const timeout = netProbeTimeoutMs();
    expect(timeout).toBeGreaterThanOrEqual(5000);
    s.env.connection.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(timeout - 100);
    expect(s.transport.socket.reconnects).toEqual([]);
    s.transport.mode = 'up';       // the new network works for the new connection
    await vi.advanceTimersByTimeAsync(200);
    expect(s.transport.socket.reconnects).toEqual(['probe failed']);
    await settle(20);
    expect(s.session.status()).toBe('connected');
  });

  test('without an open socket, online dials at once instead of waiting out the backoff', async () => {
    const s = setup({ autoOpen: false });
    s.transport.socket.drop();
    expect(s.transport.socket.connectCalls).toBe(0);
    s.env.window.dispatchEvent(new Event('online'));
    expect(s.transport.socket.connectCalls).toBe(1);
    expect(s.transport.socket.reconnects).toEqual([]);
  });

  test('a scheduled ping that times out reconnects; a visibilitychange alone never does', async () => {
    const s = setup();
    await settle(20);
    s.env.document.visibilityState = 'hidden';
    s.env.document.dispatchEvent(new Event('visibilitychange'));
    s.env.t += 1000;
    s.env.document.visibilityState = 'visible';
    s.env.document.dispatchEvent(new Event('visibilitychange'));
    await settle(10);
    expect(s.transport.socket.reconnects).toEqual([]);
    s.server.answerPings = false;
    await vi.advanceTimersByTimeAsync(NET_PING_INTERVAL_MS + netProbeTimeoutMs() + 100);
    expect(s.transport.socket.reconnects).toEqual(['ping timeout']);
    expect(useNet.getState().recentTimeouts).toBeGreaterThan(0);
  });

  test("'offline' marks the session offline at once", async () => {
    const s = setup();
    await settle(20);
    s.env.window.dispatchEvent(new Event('offline'));
    expect(s.session.status()).toBe('offline');
    expect(s.transportUp.at(-1)).toBe(false);
  });

  test('a presence document that refuses the session stops the pings and reports it', async () => {
    const server = new MemoryServer();
    server.denied.add(presenceDoc(P));
    const denied: string[] = [];
    const s = setup({ server, opts: { onDenied: r => denied.push(r) } });
    await settle(20);
    expect(denied).toEqual(['forbidden']);
    const pings = server.pings.length;
    await vi.advanceTimersByTimeAsync(3 * NET_PING_INTERVAL_MS);
    expect(server.pings.length).toBe(pings);
    expect(s.transport.socket.reconnects).toEqual([]);
  });
});

describe('leaving', () => {
  test('beforeunload is held back only while something is unsynced', async () => {
    const s = setup();
    const h = await s.session.openFile(1);
    await settle(40);
    const ev1 = new Event('beforeunload', { cancelable: true });
    s.win.dispatchEvent(ev1);
    expect(ev1.defaultPrevented).toBe(false);
    s.transport.mode = 'dead';
    h.text.insert(0, 'q');
    const ev2 = new Event('beforeunload', { cancelable: true });
    s.win.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(true);
  });

  test('destroy closes every provider and the socket, and stops listening', async () => {
    const s = setup();
    await s.session.openFile(1);
    s.session.destroy();
    expect(s.transport.providers.size).toBe(0);
    expect(s.transport.socket.destroyed).toBe(true);
    expect(s.transportUp.at(-1)).toBe(true);
    const ev = new Event('beforeunload', { cancelable: true });
    s.win.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    await expect(s.session.openFile(2)).rejects.toThrow(/destroyed/);
  });
});
