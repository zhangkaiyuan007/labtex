// Small hooks of the workspace: the editor's current file (EditorBus.onCursor), presence per file, the
// viewport class (DESIGN §2.0 / §2.4 窄屏下的工作区) and error text for toasts.

import { HttpError, type ProjectPresenceState } from '@labtex/shared';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CollabSession, EditorBus } from '../../app/contracts.ts';
import { serverClockOffset } from '../../app/server-clock.ts';
import { useSession } from '../../app/stores/session.ts';
import type { PresencePerson } from '../../app/ui/PresenceBadge.tsx';
import { inServerClock, peopleByFile } from './files/tree.ts';

/** The file the editor shows (the bus reports file switches through onCursor); null before any. */
export function useCurrentFileId(bus: EditorBus | null): number | null {
  const [fileId, setFileId] = useState<number | null>(() => bus?.getCursor()?.fileId ?? null);
  useEffect(() => {
    if (!bus) return;
    setFileId(bus.getCursor()?.fileId ?? null);
    return bus.onCursor(c => setFileId(prev => (prev === c.fileId ? prev : c.fileId)));
  }, [bus]);
  return fileId;
}

const EMPTY_STATES: ReadonlyMap<number, ProjectPresenceState> = new Map();

/** Presence states of the session (stable snapshot between changes); empty without a session. */
export function usePresence(session: CollabSession | null): ReadonlyMap<number, ProjectPresenceState> {
  const cache = useRef<{ session: CollabSession | null; version: number; value: ReadonlyMap<number, ProjectPresenceState> } | null>(null);
  const version = useRef(0);
  const subscribe = useCallback((cb: () => void) => {
    if (!session) return () => {};
    return session.presence.onChange(() => {
      version.current++;
      cb();
    });
  }, [session]);
  const get = () => {
    const c = cache.current;
    if (c && c.session === session && c.version === version.current) return c.value;
    const value = session ? session.presence.states() : EMPTY_STATES;
    cache.current = { session, version: version.current, value };
    return value;
  };
  return useSyncExternalStore(subscribe, get, get);
}

/** A clock that ticks every `ms` (idle detection, "N 秒前"). */
export function useNow(ms = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/**
 * Who is in which file, everyone but me left in (PresenceBadge leaves me out itself). Other tabs' lastInputAt
 * is the server's receipt time (ARCH §5.3), this tab's own state the local clock: everything is compared in
 * server time, this tab's state shifted by the offset taken at the SSE hello.
 */
export function usePeopleByFile(session: CollabSession | null): Map<number, PresencePerson[]> {
  const states = usePresence(session);
  const now = useNow();
  const threshold = useSession(s => s.publicSettings?.editor.activeThresholdMs ?? 60_000);
  const offset = serverClockOffset();
  const localId = session?.presence.awareness.clientID;
  return peopleByFile(inServerClock(states, localId, offset), Math.max(now, Date.now()) + offset, threshold);
}

/** DESIGN §2.0 / §2.4: < 600 (and landscape phones) read-only; 600–899 one pane; 900–1199 overlays; 1200–1599 chat folded. */
export type ViewportClass = 'phone' | 'narrow' | 'tablet' | 'laptop' | 'wide';

export function viewportClass(width: number, height: number): ViewportClass {
  if (width < 600 || (width <= 950 && height <= 450)) return 'phone';
  if (width < 900) return 'narrow';
  if (width < 1200) return 'tablet';
  if (width < 1600) return 'laptop';
  return 'wide';
}

export function useViewportClass(): ViewportClass {
  const get = () => (typeof window === 'undefined' ? 'wide' : viewportClass(window.innerWidth, window.innerHeight));
  const [v, setV] = useState<ViewportClass>(get);
  useEffect(() => {
    const on = () => setV(get());
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return v;
}

/** The message of an API error (the server's Chinese text), or a generic one. */
export function errorText(e: unknown, fallback = '操作没有成功，请重试'): string {
  if (e instanceof HttpError) return e.message || fallback;
  return fallback;
}
