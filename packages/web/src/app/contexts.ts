// React contexts of the paper workspace (ARCH §8.3, §8.4): ProjectPage (WP3) creates the CollabSession
// and the EditorBus and provides them here; the panels of the other features take them from these
// contexts instead of importing each other. Collaboration objects stay outside React state; components
// subscribe with the hooks below (useSyncExternalStore).

import type { ProjectPresenceState } from '@labtex/shared';
import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from 'react';
import type { CollabSession, CollabStatus, EditorBus } from './contracts.ts';

export const CollabSessionContext = createContext<CollabSession | null>(null);
export const EditorBusContext = createContext<EditorBus | null>(null);

/** The workspace's CollabSession; throws when rendered outside ProjectPage's provider. */
export function useCollabSession(): CollabSession {
  const s = useContext(CollabSessionContext);
  if (!s) throw new Error('useCollabSession() outside a CollabSessionContext provider');
  return s;
}

/** The workspace's EditorBus; throws when rendered outside ProjectPage's provider. */
export function useEditorBus(): EditorBus {
  const b = useContext(EditorBusContext);
  if (!b) throw new Error('useEditorBus() outside an EditorBusContext provider');
  return b;
}

/** Connection status of a session ('connecting' | 'connected' | 'offline'), re-rendering on change. */
export function useCollabStatus(session: CollabSession): CollabStatus {
  const subscribe = useCallback((cb: () => void) => session.onStatus(() => cb()), [session]);
  const get = () => session.status();
  return useSyncExternalStore(subscribe, get, get);
}

/**
 * Presence states of everyone in the project (presence:<projectId> awareness), keyed by awareness client
 * id. The map is rebuilt only when the awareness reports a change, so it is a stable snapshot.
 */
export function usePresenceStates(session: CollabSession): ReadonlyMap<number, ProjectPresenceState> {
  const cache = useRef<{ session: CollabSession; version: number; value: Map<number, ProjectPresenceState> } | null>(null);
  const version = useRef(0);
  const subscribe = useCallback(
    (cb: () => void) =>
      session.presence.onChange(() => {
        version.current++;
        cb();
      }),
    [session],
  );
  const getSnapshot = () => {
    const c = cache.current;
    if (c && c.session === session && c.version === version.current) return c.value;
    const value = session.presence.states();
    cache.current = { session, version: version.current, value };
    return value;
  };
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
