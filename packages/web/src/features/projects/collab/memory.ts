// In-memory stand-ins for the CollabSession's transport and local store (tests only). MemoryServer behaves
// like Hocuspocus as far as the session can tell: per-document Y.Docs, authentication with a scope,
// SyncStep1/2 on connect (only the differences travel), update acknowledgements (provider.unsyncedChanges),
// awareness relay, read-only documents whose writes are not applied, and pongs for NetPings on presence
// documents. The link can be up (messages delivered on the next microtask), held (queued until flush()) or
// dead (dropped silently while the socket still looks open — a network that vanished without a FIN).

import { parseNetPing } from '@labtex/shared';
import { applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates, type Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { LocalCopy, LocalStore } from './local.ts';
import type { AuthorizedScope, CollabTransport, ProviderEvents, ProviderPort, SocketPort, SocketStatus } from './transport.ts';

type Listener = (v: never) => void;

class Emitter<E> {
  #ls = new Map<keyof E, Set<Listener>>();
  on<K extends keyof E>(event: K, cb: (v: E[K]) => void): () => void {
    let s = this.#ls.get(event);
    if (!s) this.#ls.set(event, (s = new Set()));
    s.add(cb as Listener);
    return () => {
      s.delete(cb as Listener);
    };
  }
  emit<K extends keyof E>(event: K, v: E[K]): void {
    for (const cb of [...(this.#ls.get(event) ?? [])]) (cb as (v: E[K]) => void)(v);
  }
  clear(): void {
    this.#ls.clear();
  }
}

export type LinkMode = 'up' | 'hold' | 'dead';

export class MemoryServer {
  readonly docs = new Map<string, Y.Doc>();
  /** Documents connections may only read. */
  readonly readOnly = new Set<string>();
  /** Documents that refuse authentication. */
  readonly denied = new Set<string>();
  answerPings = true;
  readonly pings: string[] = [];
  /** Update messages the server received per document (what travelled up). */
  readonly received = new Map<string, Uint8Array[]>();
  readonly transports = new Set<MemoryTransport>();

  doc(name: string): Y.Doc {
    let d = this.docs.get(name);
    if (!d) this.docs.set(name, (d = new Y.Doc()));
    return d;
  }

  /** A change made elsewhere (another user, a server write): broadcast to every connected provider. */
  edit(name: string, fn: (text: Y.Text, doc: Y.Doc) => void): void {
    const d = this.doc(name);
    const before = Y.encodeStateVector(d);
    d.transact(() => fn(d.getText('content'), d), 'server');
    const update = Y.encodeStateAsUpdate(d, before);
    for (const t of this.transports) t.broadcast(name, update, null);
  }

  text(name: string): string {
    return this.doc(name).getText('content').toString();
  }
}

export class MemorySocket implements SocketPort {
  status: SocketStatus = 'disconnected';
  readonly events = new Emitter<{ status: SocketStatus }>();
  readonly reconnects: string[] = [];
  connectCalls = 0;
  destroyed = false;
  readonly #t: MemoryTransport;

  constructor(t: MemoryTransport) {
    this.#t = t;
  }

  onStatus(cb: (s: SocketStatus) => void): () => void {
    return this.events.on('status', cb);
  }

  #set(s: SocketStatus): void {
    if (s === this.status) return;
    this.status = s;
    this.events.emit('status', s);
  }

  connectNow(): void {
    this.connectCalls++;
    if (this.destroyed || this.status === 'connected') return;
    this.#set('connecting');
    if (this.#t.mode !== 'dead') this.open();
  }

  reconnect(reason: string): void {
    this.reconnects.push(reason);
    this.drop();
    this.connectNow();
  }

  /** Test control: the connection opens (providers authenticate and sync). */
  open(): void {
    if (this.destroyed) return;
    this.#set('connected');
    for (const p of this.#t.providers) p.handshake();
  }

  /** Test control: the connection closes (providers reset). */
  drop(): void {
    if (this.status === 'disconnected') return;
    this.#set('disconnected');
    for (const p of this.#t.providers) p.closed();
  }

  destroy(): void {
    this.destroyed = true;
    this.drop();
    this.events.clear();
  }
}

export class MemoryProvider implements ProviderPort {
  readonly name: string;
  readonly doc: Y.Doc;
  readonly awareness: Awareness;
  unsyncedChanges = 0;
  scope: AuthorizedScope | undefined;
  readonly events = new Emitter<ProviderEvents>();
  destroyed = false;
  readonly #t: MemoryTransport;
  readonly #onUpdate: (u: Uint8Array, origin: unknown) => void;
  readonly #onAwareness: (c: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => void;

  constructor(t: MemoryTransport, name: string, doc: Y.Doc, awareness: Awareness) {
    this.#t = t;
    this.name = name;
    this.doc = doc;
    this.awareness = awareness;
    this.#onUpdate = (update, origin) => {
      if (origin === this) return;
      this.unsyncedChanges++;
      this.events.emit('unsyncedChanges', this.unsyncedChanges);
      // Like HocuspocusProvider: sent whenever the socket is open (the server queues it behind authentication).
      if (this.#t.socket.status === 'connected') this.#t.send(() => this.#serverReceives(update));
    };
    this.#onAwareness = ({ added, updated, removed }, origin) => {
      if (origin === this || this.#t.socket.status !== 'connected' || this.scope === undefined) return;
      const update = encodeAwarenessUpdate(awareness, [...added, ...updated, ...removed]);
      this.#t.send(() => this.#t.relayAwareness(this, update));
    };
    doc.on('update', this.#onUpdate);
    awareness.on('update', this.#onAwareness);
    if (t.socket.status === 'connected') this.handshake();
  }

  on<K extends keyof ProviderEvents>(event: K, cb: (v: ProviderEvents[K]) => void): () => void {
    return this.events.on(event, cb);
  }

  sendStateless(payload: string): void {
    if (this.#t.socket.status !== 'connected') return;
    this.#t.send(() => {
      const server = this.#t.server;
      const ping = parseNetPing(payload);
      if (!ping || !this.name.startsWith('presence:')) return;
      server.pings.push(payload);
      if (!server.answerPings) return;
      this.#t.send(() => this.events.emit('stateless', JSON.stringify({ t: 'pong', i: ping.i })));
    });
  }

  /** Socket opened: authenticate, then SyncStep1/2 in both directions. */
  handshake(): void {
    if (this.destroyed) return;
    const server = this.#t.server;
    this.#t.send(() => {
      if (server.denied.has(this.name)) {
        this.events.emit('authenticationFailed', 'forbidden');
        return;
      }
      this.scope = server.readOnly.has(this.name) ? 'readonly' : 'read-write';
      this.events.emit('authenticated', this.scope);
      this.unsyncedChanges = 1;   // startSync
      this.events.emit('unsyncedChanges', 1);
      const sdoc = server.doc(this.name);
      // Server → client: what the client lacks.
      const toClient = Y.encodeStateAsUpdate(sdoc, Y.encodeStateVector(this.doc));
      this.#t.send(() => {
        Y.applyUpdate(this.doc, toClient, this);
        this.events.emit('synced', undefined);
        // Client → server: what the server lacks (the client's SyncStep2), acknowledged like an update.
        const toServer = Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(sdoc));
        this.#t.send(() => this.#serverReceives(toServer));
        this.#t.send(() => this.#t.replayAwareness(this));
        if (this.awareness.getLocalState() !== null) {
          const mine = encodeAwarenessUpdate(this.awareness, [this.doc.clientID]);
          this.#t.send(() => this.#t.relayAwareness(this, mine));
        }
      });
    });
  }

  #serverReceives(update: Uint8Array): void {
    const server = this.#t.server;
    const list = server.received.get(this.name) ?? [];
    list.push(update);
    server.received.set(this.name, list);
    if (!server.readOnly.has(this.name)) {
      const sdoc = server.doc(this.name);
      const before = Y.encodeStateVector(sdoc);
      Y.applyUpdate(sdoc, update, 'client');
      const diff = Y.encodeStateAsUpdate(sdoc, before);
      for (const t of server.transports) t.broadcast(this.name, diff, this);
      this.#t.send(() => this.#ack());
    } else if (Y.snapshotContainsUpdate(Y.snapshot(server.doc(this.name)), update)) {
      this.#t.send(() => this.#ack());   // nothing new: acknowledged (Hocuspocus does the same)
    }
  }

  #ack(): void {
    if (this.unsyncedChanges > 0) this.unsyncedChanges--;
    this.events.emit('unsyncedChanges', this.unsyncedChanges);
  }

  /** An update from the server (another client, a server-side write). */
  receive(update: Uint8Array): void {
    if (!this.destroyed) Y.applyUpdate(this.doc, update, this);
  }

  /** The socket closed: remote awareness states go, like HocuspocusProvider.onClose(). */
  closed(): void {
    const remote = [...this.awareness.getStates().keys()].filter(id => id !== this.doc.clientID);
    if (remote.length > 0) removeAwarenessStates(this.awareness, remote, this);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.doc.off('update', this.#onUpdate);
    this.awareness.off('update', this.#onAwareness);
    this.awareness.destroy();
    this.events.clear();
    this.#t.providers.delete(this);
  }
}

export class MemoryTransport implements CollabTransport {
  readonly server: MemoryServer;
  readonly socket: MemorySocket;
  readonly providers = new Set<MemoryProvider>();
  mode: LinkMode = 'up';
  readonly #queue: Array<() => void> = [];

  constructor(server: MemoryServer, opts: { autoOpen?: boolean } = {}) {
    this.server = server;
    server.transports.add(this);
    this.socket = new MemorySocket(this);
    if (opts.autoOpen ?? true) queueMicrotask(() => this.socket.connectNow());
  }

  provider(name: string, doc: Y.Doc, awareness: Awareness): ProviderPort {
    const p = new MemoryProvider(this, name, doc, awareness);
    this.providers.add(p);
    return p;
  }

  /** Every provider of this transport by document name. */
  providerOf(name: string): MemoryProvider | undefined {
    return [...this.providers].find(p => p.name === name);
  }

  /** A message on the link: delivered (next microtask), queued, or lost. */
  send(fn: () => void): void {
    if (this.mode === 'dead') return;
    if (this.mode === 'hold') {
      this.#queue.push(fn);
      return;
    }
    queueMicrotask(() => {
      if (this.mode === 'dead') return;
      fn();
    });
  }

  /** Delivers what was held; the link stays as it is set. */
  flush(): void {
    while (this.#queue.length > 0) this.#queue.shift()!();
  }

  broadcast(name: string, update: Uint8Array, from: MemoryProvider | null): void {
    if (this.socket.status !== 'connected') return;
    for (const p of this.providers) if (p.name === name && p !== from && p.scope !== undefined) this.send(() => p.receive(update));
  }

  relayAwareness(from: MemoryProvider, update: Uint8Array): void {
    for (const t of this.server.transports) {
      if (t.socket.status !== 'connected') continue;
      for (const p of t.providers) {
        if (p.name === from.name && p !== from && p.scope !== undefined) t.send(() => applyAwarenessUpdate(p.awareness, update, p));
      }
    }
  }

  replayAwareness(to: MemoryProvider): void {
    for (const t of this.server.transports) {
      if (t.socket.status !== 'connected') continue;
      for (const p of t.providers) {
        if (p.name !== to.name || p === to || p.scope === undefined) continue;
        const ids = [...p.awareness.getStates().keys()].filter(id => id === p.doc.clientID);
        if (ids.length > 0) applyAwarenessUpdate(to.awareness, encodeAwarenessUpdate(p.awareness, ids), to);
      }
    }
  }
}

/** Waits for queued microtasks (memory link deliveries) to run out. */
export async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/** y-indexeddb's behaviour in memory: stored updates are applied on open (origin = the copy), then every update is stored. */
export class MemoryLocalStore implements LocalStore {
  readonly data = new Map<string, Uint8Array[]>();
  readonly opened: string[] = [];
  /** Loads wait for release() instead of resolving on the next microtask. */
  hold = false;
  readonly #waiting: Array<() => void> = [];

  /** Seeds a stored copy with `text` (as if an earlier visit had stored it). */
  seed(name: string, fill: (doc: Y.Doc) => void): void {
    const d = new Y.Doc();
    fill(d);
    this.data.set(name, [Y.encodeStateAsUpdate(d)]);
    d.destroy();
  }

  open(name: string, doc: Y.Doc): LocalCopy {
    this.opened.push(name);
    const stored = this.data.get(name) ?? [];
    this.data.set(name, stored);
    let destroyed = false;
    const copy = {};
    const onUpdate = (u: Uint8Array, origin: unknown) => {
      if (!destroyed && origin !== copy) stored.push(u);
    };
    const loaded = new Promise<boolean>(resolve => {
      const load = () => {
        if (destroyed) return resolve(false);
        const had = stored.length > 0;
        Y.transact(doc, () => {
          for (const u of [...stored]) Y.applyUpdate(doc, u, copy);
        }, copy, false);
        doc.on('update', onUpdate);
        resolve(had && doc.store.clients.size > 0);
      };
      if (this.hold) this.#waiting.push(load);
      else queueMicrotask(load);
    });
    return {
      loaded,
      destroy: () => {
        destroyed = true;
        doc.off('update', onUpdate);
      },
      readAcked: async () => this.acked.get(name) ?? null,
      writeAcked: sv => {
        if (!destroyed) this.acked.set(name, sv);
      },
    };
  }

  /** The acknowledged state vector stored per copy (LocalCopy.writeAcked). */
  readonly acked = new Map<string, Uint8Array>();

  release(): void {
    while (this.#waiting.length > 0) this.#waiting.shift()!();
  }

  readonly removed: string[] = [];

  async remove(name: string): Promise<void> {
    this.removed.push(name);
    this.data.delete(name);
    this.acked.delete(name);
  }

  text(name: string): string {
    const d = new Y.Doc();
    for (const u of this.data.get(name) ?? []) Y.applyUpdate(d, u);
    const t = d.getText('content').toString();
    d.destroy();
    return t;
  }
}
