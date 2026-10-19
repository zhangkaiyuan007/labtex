// The page's spelling client: one worker for every editor of the tab, started on first use. The worker
// module is the only place the dictionary is referenced, so Vite emits it (and the .dic) as separate
// assets and the editor chunk stays small (ARCH §8.5).
//
// The client holds the signed-in user's personal dictionary and "忽略" list (in its cache and inside the
// worker's nspell). Signing out does not reload the page, so on a shared computer the next user may sign in
// in the same tab: the client belongs to one user and is replaced when another one asks for it.

import { api } from '../../../app/api.ts';
import { SPELLING_CHANNEL } from '../../../app/browser-keys.ts';
import { qk, queryClient } from '../../../app/query.ts';
import { SpellClient, type SpellWorkerLike } from './client.ts';

let current: { userId: number; client: SpellClient } | null = null;

/** The spelling client of `userId` (the signed-in user); a previous user's client is destroyed. */
export function spellClient(userId: number): SpellClient {
  if (current?.userId === userId && !current.client.destroyed) return current.client;
  current?.client.destroy();
  const client = new SpellClient({
    createWorker: () =>
      new Worker(new URL('./spell.worker.ts', import.meta.url), { type: 'module', name: 'labtex-spelling' }) as unknown as SpellWorkerLike,
    dictionary: {
      list: () => api('GET /api/me/dictionary', {}).then(r => r.words),
      add: async word => {
        await api('PUT /api/me/dictionary/:word', { word });
        // The settings page lists the dictionary from this query.
        void queryClient.invalidateQueries({ queryKey: qk.dictionary() });
      },
    },
    channel: typeof BroadcastChannel === 'function' ? new BroadcastChannel(SPELLING_CHANNEL) : null,
  });
  current = { userId, client };
  return client;
}
