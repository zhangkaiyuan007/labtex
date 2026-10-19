// The compile button's and status text's view of the world (compile/ui-state.ts), re-derived while time
// matters: every 100 ms during an auto-compile countdown or a running job, every 15 s otherwise ("2 分钟前").

import { useSession } from '../../../app/stores/session.ts';
import { deriveCompileUi, type CompileUi } from '../compile/ui-state.ts';
import { useProjectPdf } from '../store.ts';
import { useCompileSnapshot, useNameOf, useNow } from './hooks.ts';

export function useCompileUi(projectId: number): CompileUi & { loaded: boolean } {
  const snapshot = useCompileSnapshot(projectId);
  const request = useProjectPdf(projectId, p => p.request);
  const forcedQueuedAt = useProjectPdf(projectId, p => p.forcedQueuedAt);
  const sessionWorker = useSession(s => s.worker.status);
  const name = useNameOf();
  const fast = !!snapshot?.state.autoAt || !!snapshot?.job;
  const now = useNow(fast ? 100 : 15_000);
  // The snapshot carries the worker status of its fetch and follows worker.status; before the first fetch
  // the session's view (the same events) stands in.
  const worker = snapshot?.worker ?? (sessionWorker === 'down' ? 'down' : 'up');
  const ui = deriveCompileUi({
    request,
    job: snapshot?.job ?? null,
    build: snapshot?.build ?? null,
    state: snapshot?.state ?? null,
    worker,
    now,
    name,
    forcedQueuedAt,
  });
  return { ...ui, loaded: snapshot !== undefined };
}
