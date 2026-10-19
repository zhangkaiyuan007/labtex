// Pages outside the session gate (/login, /invite/:token) confirm the session themselves with loadSession() and
// read public endpoints next to it. loadSession()'s 401 path ends in forgetQueryCache(), i.e. a clear() of the
// app's QueryClient, which silently cancels every query in flight: a cancelled query stays 'pending' until
// something happens to re-render its observer, so a signed-out visitor could be left on a skeleton for good.
//
// useSessionCheck() therefore starts the page's queries only once the check has settled, but sends their
// requests together with it (one round trip, not two): the first fetch of each query adopts the answer of the
// request sent early. Those requests carried the same cookie as GET /api/auth/me, so they answer for the
// session that the store ends up with.

import { useEffect, useRef, useState } from 'react';
import { loadSession, useSession, type SessionState } from '../../../app/stores/session.ts';

export type EarlyRequests = Record<string, (signal?: AbortSignal) => Promise<unknown>>;

export interface SessionCheck<R extends EarlyRequests> {
  /** loadSession() has settled (or the store was confirmed already): the page's queries may start. */
  settled: boolean;
  /** For a queryFn: the answer of the request sent early the first time, a new request after that. */
  fetch<K extends keyof R & string>(name: K, signal?: AbortSignal): ReturnType<R[K]>;
}

/** The server has confirmed who this is (or that nobody is signed in) in this page. */
function confirmed(s: SessionState): boolean {
  return s.verified && (s.status === 'authenticated' || s.status === 'anonymous');
}

/**
 * Runs loadSession() on mount and sends `requests` along with it, unless the session is confirmed already
 * (a navigation inside the app): then nothing is sent early and the queries start at once. The requests are
 * read on mount; a page whose requests depend on a prop should be keyed by it.
 */
export function useSessionCheck<R extends EarlyRequests>(requests: R): SessionCheck<R> {
  const latest = useRef(requests);
  latest.current = requests;
  const early = useRef(new Map<string, Promise<unknown>>());
  const [settled, setSettled] = useState(() => confirmed(useSession.getState()));

  useEffect(() => {
    if (confirmed(useSession.getState())) {
      setSettled(true);
      return;
    }
    let live = true;
    const sent = early.current;
    for (const [name, send] of Object.entries(latest.current)) {
      const answer = send();
      // Whoever adopts it sees the failure; an answer nobody adopts (the page left) is not an error.
      answer.catch(() => {});
      sent.set(name, answer);
    }
    loadSession()
      .catch(() => {
        // Offline: the queries start anyway and show the network error with their retry.
      })
      .finally(() => {
        if (live) setSettled(true);
      });
    return () => {
      live = false;
      sent.clear();
    };
  }, []);

  return {
    settled,
    fetch: (name, signal) => {
      const answer = early.current.get(name);
      if (answer) {
        early.current.delete(name);
        return answer as ReturnType<R[typeof name]>;
      }
      return latest.current[name]!(signal) as ReturnType<R[typeof name]>;
    },
  };
}
