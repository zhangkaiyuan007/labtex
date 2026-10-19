// SSE handler of the history feature (ARCH §5.6 history.commit, audience: the project): show the new or
// relabelled snapshot at once and refetch the list, which also refreshes "有未快照的改动" (DESIGN §2.7).

import { onServerEvent } from '../../app/sse.ts';
import { rememberCommit } from './data.ts';

/** Registers the handler; returns the function that removes it. */
export function installHistoryEvents(): () => void {
  return onServerEvent('history.commit', (ev, qc) => rememberCommit(qc, ev.projectId, ev.commit));
}
