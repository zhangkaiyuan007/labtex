// WP6 entry (ARCH §8.4): the history page. Loading this module (the router does it lazily, on the first
// visit) also subscribes the history.commit event, so an open page follows new snapshots (DESIGN §2.7).

import { installHistoryEvents } from './events.ts';

export { HistoryPage } from './HistoryPage.tsx';

installHistoryEvents();
