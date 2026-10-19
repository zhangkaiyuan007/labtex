// The Hocuspocus side of the CollabSession (ARCH §5.1, §5.5): one HocuspocusProviderWebsocket per session
// (reconnect backoff capped at COLLAB_MAX_DELAY_MS) and one HocuspocusProvider per document, attached to
// that socket. The session only talks to them through SocketPort / ProviderPort, so its logic (local-first
// opening, LRU, probes and reconnects) is unit-tested with an in-memory transport (collab/memory.ts).

import { HocuspocusProvider, HocuspocusProviderWebsocket, WebSocketStatus } from '@hocuspocus/provider';
import type { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';

export type SocketStatus = 'connecting' | 'connected' | 'disconnected';
export type AuthorizedScope = 'read-write' | 'readonly';

/** The shared WebSocket of a session. */
export interface SocketPort {
  readonly status: SocketStatus;
  onStatus(cb: (s: SocketStatus) => void): () => void;
  /** Dials now: cancels a pending backoff wait or a hanging attempt. No-op while connected. */
  connectNow(): void;
  /** Treats the current connection as dead (no close handshake to wait for) and dials again at once. */
  reconnect(reason: string): void;
  destroy(): void;
}

export interface ProviderEvents {
  /** The server's state has been merged (SyncStep2 received). Fires again after every reconnect. */
  synced: undefined;
  unsyncedChanges: number;
  stateless: string;
  authenticated: AuthorizedScope;
  authenticationFailed: string;
}

/** One document's provider, already attached to the socket. */
export interface ProviderPort {
  /** Local changes the server has not acknowledged yet (HocuspocusProvider.unsyncedChanges). */
  readonly unsyncedChanges: number;
  on<K extends keyof ProviderEvents>(event: K, cb: (v: ProviderEvents[K]) => void): () => void;
  sendStateless(payload: string): void;
  /** Detaches from the socket and destroys the provider's awareness (not the document). */
  destroy(): void;
}

export interface CollabTransport {
  readonly socket: SocketPort;
  /** A provider for document `name`; it authenticates and syncs as soon as the socket is open. */
  provider(name: string, doc: Y.Doc, awareness: Awareness): ProviderPort;
}

/** Reconnect backoff cap (ARCH §5.5; the provider's default is 30 s). */
export const COLLAB_MAX_DELAY_MS = 8000;

export interface HocuspocusTransportOptions {
  url: string;
  /** '' in browsers: the session cookie authenticates the handshake (ARCH §4.2). Node tests pass the token. */
  token?: string;
  /** A WebSocket implementation other than the global one (tests). */
  WebSocketPolyfill?: unknown;
}

/** ws(s)://<this origin>/collab */
export function collabUrl(loc: Pick<Location, 'protocol' | 'host'> = location): string {
  return `${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}/collab`;
}

export function hocuspocusTransport(opts: HocuspocusTransportOptions): CollabTransport {
  const ws = new HocuspocusProviderWebsocket({
    url: opts.url,
    maxDelay: COLLAB_MAX_DELAY_MS,
    ...(opts.WebSocketPolyfill ? { WebSocketPolyfill: opts.WebSocketPolyfill } : {}),
  });

  const socket: SocketPort = {
    get status() {
      return ws.status as SocketStatus;
    },
    onStatus(cb) {
      const h = ({ status }: { status: WebSocketStatus }) => cb(status as SocketStatus);
      ws.on('status', h);
      return () => {
        ws.off('status', h);
      };
    },
    connectNow() {
      void ws.connect();
    },
    reconnect(reason) {
      if (ws.status !== WebSocketStatus.Disconnected) {
        // Report the close a WebSocket would report, to the socket and every attached provider (they reset
        // their sync state and drop the remote awareness). A connection that died with the network never
        // completes a close handshake, so its own 'close' event could take a minute to come.
        (ws as unknown as { emit(event: string, payload: unknown): void }).emit('close', { event: { code: 4408, reason } });
      }
      void ws.connect();   // clears the 1 s reconnect timer the close scheduled and dials at once
    },
    destroy() {
      ws.destroy();
    },
  };

  return {
    socket,
    provider(name, doc, awareness) {
      const p = new HocuspocusProvider({ websocketProvider: ws, name, document: doc, awareness, token: opts.token ?? '' });
      // With a shared socket the provider does not attach itself (manageSocket is false).
      p.attach();
      const listen = <K extends keyof ProviderEvents>(event: K, cb: (v: ProviderEvents[K]) => void) => {
        const h = (e: { number?: number; payload?: string; scope?: AuthorizedScope; reason?: string }) => {
          switch (event) {
            case 'synced': return (cb as (v: undefined) => void)(undefined);
            case 'unsyncedChanges': return (cb as (v: number) => void)(e.number ?? 0);
            case 'stateless': return (cb as (v: string) => void)(e.payload ?? '');
            case 'authenticated': return (cb as (v: AuthorizedScope) => void)(e.scope ?? 'read-write');
            default: return (cb as (v: string) => void)(e.reason ?? '');
          }
        };
        p.on(event, h);
        return () => {
          p.off(event, h);
        };
      };
      return {
        get unsyncedChanges() {
          return p.unsyncedChanges;
        },
        on: listen,
        sendStateless: payload => p.sendStateless(payload),
        destroy: () => p.destroy(),
      };
    },
  };
}
