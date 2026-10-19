// Session gate for every route except /login and /invite/:token. It loads the session once
// (GET /api/auth/me, then GET /api/users), sends anonymous visitors to /login?next=<here>, and while
// signed in runs the session-wide services: the SSE stream, the store's event handlers, notifications,
// the appearance from EditorPrefs, the 401 handler that ends an expired session, the persisted query cache
// (query.ts), the session snapshot (stores/session.ts) and the browser online state of the connection
// indicator (stores/net.ts).
//
// A session snapshot restored by main.tsx counts as signed in: the pages render at once while
// GET /api/auth/me checks it (stores/session.ts). The services are keyed by the user, so a snapshot that
// turns out to belong to another account restarts them (stream, persistence) for the real one.
//
// An account whose password an admin reset (`me.mustChangePassword`, ARCH §4.2 item 8) goes to /login as
// well, which shows the forced change and then returns to `next`: the server answers 403 to almost every
// request until then. Only a confirmed session counts; a snapshot's flag may be stale.

import { useEffect, useState, type ReactNode } from 'react';
import { Redirect, useLocation, useSearch } from 'wouter';
import { setUnauthenticatedHandler } from '../api.ts';
import { links } from '../links.ts';
import { installNotifications } from '../notify.ts';
import { noteServerHello, queryClient, startQueryPersistence } from '../query.ts';
import { onServerEvent, startEvents } from '../sse.ts';
import { installNetStatus } from '../stores/net.ts';
import { clearSession, installSessionHandlers, loadSession, startSessionPersistence, useSession } from '../stores/session.ts';
import { applyAppearance } from '../theme.ts';
import { Button } from '../ui/Button.tsx';
import './layout.css';
import { PageFallback } from './PageFallback.tsx';

export function RequireAuth({ children }: { children: ReactNode }) {
  const status = useSession(s => s.status);
  const userId = useSession(s => s.me?.id ?? null);
  const mustChangePassword = useSession(s => s.verified && s.me?.mustChangePassword === true);
  const [location] = useLocation();
  const search = useSearch();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (status !== 'unknown' || failed) return;
    loadSession().catch(() => setFailed(true));
  }, [status, failed]);

  if (status === 'anonymous' || (status === 'authenticated' && mustChangePassword)) {
    return <Redirect to={links.login(search ? `${location}?${search}` : location)} replace />;
  }
  if (status !== 'authenticated') {
    if (!failed) return <PageFallback />;
    return (
      <main className="lt-page-center">
        <div className="lt-notfound" role="alert">
          <h1 className="lt-notfound-title">无法连接到服务器</h1>
          <p className="lt-notfound-text">请检查网络，然后重试。</p>
          <Button variant="primary" onClick={() => setFailed(false)}>
            重试
          </Button>
        </div>
      </main>
    );
  }
  return <SessionServices key={userId}>{children}</SessionServices>;
}

function SessionServices({ children }: { children: ReactNode }) {
  const prefs = useSession(s => s.me?.editorPrefs);
  const theme = prefs?.theme;
  const motion = prefs?.motion;

  useEffect(() => {
    // An expired or revoked session: forget it; the gate re-renders and redirects to /login.
    const expire = () => clearSession();
    const offApi = setUnauthenticatedHandler(expire);
    const offSession = installSessionHandlers();
    const offNotify = installNotifications();
    const offNet = installNetStatus();
    const { me } = useSession.getState();
    const stopPersist = me ? startQueryPersistence(queryClient, { userId: me.id, getEpoch: () => useSession.getState().epoch }) : () => {};
    const stopSessionPersist = startSessionPersistence();
    // The first hello after a restore refetches what came from the IndexedDB snapshot.
    const offHello = onServerEvent('hello', ev => noteServerHello(ev.epoch));
    const conn = startEvents({ epoch: useSession.getState().epoch, onUnauthenticated: expire });
    return () => {
      conn.stop();
      offHello();
      stopSessionPersist();
      stopPersist();
      offNet();
      offNotify();
      offSession();
      offApi();
    };
  }, []);

  useEffect(() => {
    if (theme && motion) applyAppearance({ theme, motion });
  }, [theme, motion]);

  return <>{children}</>;
}
