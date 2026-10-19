// What the channels feature keeps in the persisted query cache (ARCH §8.3, §11 WP2; latency-verify.md G8),
// so a reload paints the sidebar and the recent topics before the first request returns:
//   - qk.channels(), every channel's topic list (['topics']), the recent-topics tables (['recentTopics']);
//   - the messages of the 5 most recently active topics (qk.messages(id)), re-registered whenever the
//     recent table changes, and only their newest page: a timeline is trimmed to one page when the user
//     leaves it, the older pages are fetched again on the next visit. (Not on pagehide: trimming the
//     timeline someone is reading would make it jump; a snapshot taken mid-read keeps a few more pages.)
// Not persisted: qk.live() (refetched after every hello anyway), searches, members, jump windows.
// `me`, `users` and `publicSettings` are the session snapshot's (stores/session.ts, WP0), not repeated here.

import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { qk, registerPersistedQueryKeys } from '../../../app/query.ts';
import type { MessagesData, RecentTopic } from '../local-types.ts';
import { trimToLatestPage } from './cache.ts';

export const PERSISTED_RECENT_TOPICS = 5;

/** The fixed prefixes (registered at module load by index.ts). */
export const PERSISTED_PREFIXES: readonly QueryKey[] = [qk.channels(), ['topics'], qk.recentTopics()];

/** The topic ids whose messages are persisted: the most recently active of the home page's table. */
export function recentTopicIds(qc: QueryClient, n = PERSISTED_RECENT_TOPICS): number[] {
  const list = qc.getQueryData<RecentTopic[]>(qk.recentTopics()) ?? [];
  return list.slice()
    .sort((a, b) => (b.lastMessageAt ?? b.createdAt) - (a.lastMessageAt ?? a.createdAt) || b.id - a.id)
    .slice(0, n)
    .map(t => t.id);
}

/** Leaving a topic: only its newest page stays (and is what gets persisted). */
export function trimTopicMessages(qc: QueryClient, topicId: number): void {
  qc.setQueryData<MessagesData>(qk.messages(topicId), d => trimToLatestPage(d));
  // Jump windows ("around" a message) are not worth keeping at all.
  qc.removeQueries({ queryKey: [...qk.messages(topicId), 'around'] });
}

/**
 * Registers the fixed prefixes and keeps the per-topic message keys in step with the recent table.
 * Returns the function that undoes everything (tests).
 */
export function startChannelPersistence(qc: QueryClient): () => void {
  const offFixed = registerPersistedQueryKeys(PERSISTED_PREFIXES);
  let current = '';
  let offTopics: () => void = () => {};
  const sync = () => {
    const ids = recentTopicIds(qc);
    const sig = ids.join(',');
    if (sig === current) return;
    current = sig;
    offTopics();
    offTopics = registerPersistedQueryKeys(ids.map(id => qk.messages(id)));
  };
  const recentHash = hashKey(qk.recentTopics());
  const offCache = qc.getQueryCache().subscribe(e => {
    if (e.query.queryHash === recentHash) sync();
  });
  sync();
  return () => {
    offFixed();
    offTopics();
    offCache();
  };
}
