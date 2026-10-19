// SSE handlers of the comments feature (ARCH §5.6, §8.3): keep qk.threads(projectId) current with what
// other people do. Messages of topics are WP2's; only container.kind === 'thread' is handled here.

import { onServerEvent } from '../../app/sse.ts';
import { patchThreads, rememberMessage, rememberThread, withoutThread } from './data.ts';

/** Registers the handlers; returns the function that removes them. */
export function installCommentEvents(): () => void {
  const offs = [
    onServerEvent('thread.upsert', (ev, qc) => rememberThread(qc, ev.thread)),
    onServerEvent('thread.removed', (ev, qc) => patchThreads(qc, ev.projectId, list => withoutThread(list, ev.threadId))),
    onServerEvent('message.created', (ev, qc) => rememberMessage(qc, ev.message)),
    onServerEvent('message.updated', (ev, qc) => rememberMessage(qc, ev.message)),
  ];
  return () => {
    for (const off of offs) off();
  };
}
