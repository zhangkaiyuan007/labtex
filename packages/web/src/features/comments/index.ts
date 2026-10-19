// WP8 entry (ARCH §8.4): the comments feature of the paper workspace.
//
//   ReviewPanel({projectId})          the rail's 批注 panel: every open comment of the paper (components/ReviewPanel.tsx)
//   registerCommentsIntegrations()    what the editor and the top bar get from this feature (integrations.ts):
//     - editor extension 'comments'   highlight, review column in the scrollDOM, floating bar, keys (extension/)
//     - selection item 'add-comment'  "批注" in the floating bar and in WP7's selection menu
//     - menubar 插入 → 批注            DESIGN §2.4 (last group)
//     - SSE handlers                   thread.upsert / thread.removed / thread messages → qk.threads (events.ts)

import './comments.css';

export { ReviewPanel } from './components/ReviewPanel.tsx';
export { registerCommentsIntegrations } from './integrations.ts';
