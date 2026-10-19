// What a channel view shows instead of an endless spinner or skeleton when its data cannot arrive (the final
// review: offline, switching channels showed skeletons and a spinner forever, with no word about why). The
// channel pages have no connection indicator (DESIGN §4.17), so this is the only feedback there is.
//
//   offline      the browser has no network, or TanStack paused the request for it (networkMode 'online');
//   unreachable  the request is still running after STALL_MS while the event stream is down (the network is
//                there but core is not: a restart, a dead path);
// both only after STALL_MS, so a short blip or a slow answer keeps the usual spinner. Loading resumes by
// itself: paused queries run when the browser is back online, and the SSE reconnect refetches.

import { useEffect, useState } from 'react';
import { useNet } from '../../../app/stores/net.ts';
import { useSession } from '../../../app/stores/session.ts';
import './stall.css';

export const STALL_MS = 2000;

export type Stall = 'offline' | 'unreachable' | null;

/** Why `pending` data is not coming, once it has been pending STALL_MS; null while it may still come. */
export function useLoadStall(pending: boolean, paused: boolean): Stall {
  const online = useNet(s => s.online);
  const streamUp = useSession(s => s.sse === 'open' || s.sse === 'idle');
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!pending) {
      setLate(false);
      return;
    }
    const t = setTimeout(() => setLate(true), STALL_MS);
    return () => clearTimeout(t);
  }, [pending]);
  if (!pending || !late) return null;
  if (paused || !online) return 'offline';
  return streamUp ? null : 'unreachable';
}

export const STALL_TEXT = {
  offline: '离线 · 联网后自动加载',
  unreachable: '连不上服务器 · 恢复后自动加载',
} as const;

export function StallNote({ stall, className = 'lt-stall' }: { stall: Exclude<Stall, null>; className?: string }) {
  return <div className={className} role="status">{STALL_TEXT[stall]}</div>;
}
