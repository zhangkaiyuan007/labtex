// WP2 · channels, topics, messages — the feature's fixed entry (ARCH §8.4; the router imports it lazily and
// checks it against ChannelsModule in app/contracts.ts).
//
// Loading the module also starts what the feature keeps running for the whole session:
//   - the SSE handlers that patch channels, topics, messages, presence and builds into the query cache
//     (data/events.ts);
//   - the persisted part of the query cache (ARCH §8.3, §11 WP2): the channel list, every topic list, the
//     recent table, and the newest page of the 5 most recent topics' messages (data/persist.ts);
//   - the message outbox of the signed-in user, which resumes what a previous page left unsent
//     (data/sending.ts, ARCH §8.8);
//   - a one-off cleanup of drafts stored before drafts were kept per user (store.ts).

import { queryClient } from '../../app/query.ts';
import { installChannelEvents } from './data/events.ts';
import { startChannelPersistence } from './data/persist.ts';
import { startOutbox } from './data/sending.ts';
import { dropUnscopedDrafts } from './store.ts';

installChannelEvents();
startChannelPersistence(queryClient);
startOutbox();
dropUnscopedDrafts();

export { HomePage } from './home/HomePage.tsx';
export { ChannelLayout, ChannelSidebar } from './shell/ChannelLayout.tsx';
export { TopicPage } from './topic/TopicPage.tsx';
export { ProjectChatPanel } from './chat/ProjectChatPanel.tsx';
export { AnchorQuoteCard } from './ui/AnchorQuoteCard.tsx';
export { QuickSwitcher } from './switcher/QuickSwitcher.tsx';
export { registerChannelsIntegrations } from './integrations/register.ts';
