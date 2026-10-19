// Offline banner (DESIGN §2.4 离线横幅): under the top bar across the workspace, 32 high. It appears when
// the collaboration connection has been down for OFFLINE_BANNER_DELAY_MS (a short hiccup does not flash it):
// "⚠ 连接已断开 · 2 个文件有未同步的修改 · 正在重连…". It counts files, not Yjs updates (one per keystroke:
// two typed sentences read as "50 处修改"); CollabSession.unsyncedFiles() counts edits stored locally in an
// earlier visit too (still offline after a reload). Once connected and synced again it turns into "已重新连接"
// on --lt-success-subtle for RECONNECTED_SHOW_MS, then fades out. A file shown from its local copy while
// the connection is fine is no reason for it (that is the tab's sync icon, WP7).

import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useCollabStatus } from '../../../app/contexts.ts';
import type { CollabSession } from '../../../app/contracts.ts';
import { T } from '../../../app/testids.ts';

export const OFFLINE_BANNER_DELAY_MS = 2000;
export const RECONNECTED_SHOW_MS = 2000;
/** How often the unsynced count is re-read while offline (the contract has no change event for it). */
const UNSYNCED_POLL_MS = 1000;

type Phase = 'hidden' | 'offline' | 'reconnected';



export function OfflineBanner({ session }: { session: CollabSession }) {
  const status = useCollabStatus(session);
  const [phase, setPhase] = useState<Phase>('hidden');
  const [unsynced, setUnsynced] = useState(0);

  useEffect(() => {
    if (status === 'offline') {
      const t = setTimeout(() => setPhase('offline'), OFFLINE_BANNER_DELAY_MS);
      return () => clearTimeout(t);
    }
    if (status === 'connected' && phase === 'offline') {
      let alive = true;
      // "已重新连接" once what piled up has reached the server (or after a while anyway).
      void session.waitForSynced(10_000).then(() => {
        if (alive) setPhase('reconnected');
      });
      return () => {
        alive = false;
      };
    }
    return undefined;
  }, [status, phase, session]);

  useEffect(() => {
    if (phase !== 'reconnected') return;
    const t = setTimeout(() => setPhase('hidden'), RECONNECTED_SHOW_MS);
    return () => clearTimeout(t);
  }, [phase]);

  useEffect(() => {
    if (phase !== 'offline') return;
    const read = () => setUnsynced(session.unsyncedFiles());
    read();
    const t = setInterval(read, UNSYNCED_POLL_MS);
    return () => clearInterval(t);
  }, [phase, session]);

  if (phase === 'hidden') return null;
  return (
    <div className="lt-offline" data-testid={T.offlineBanner} data-phase={phase} role="status">
      {phase === 'offline' ? (
        <>
          <AlertTriangle size={16} className="lt-offline-icon" aria-hidden />
          <span>
            连接已断开{unsynced > 0 ? ` · ${unsynced} 个文件有未同步的修改` : ''} · 正在重连…
          </span>
        </>
      ) : (
        <>
          <CheckCircle2 size={16} className="lt-offline-icon" aria-hidden />
          <span>已重新连接</span>
        </>
      )}
    </div>
  );
}
