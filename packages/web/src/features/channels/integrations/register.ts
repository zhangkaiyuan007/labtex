// What the channels feature adds to the editor (ARCH §8.4 registerChannelsIntegrations, §8.7, §8.8):
//
//   - the selection action "发到频道" (registerEditorMenuItem): WP8's floating bar and WP7's selection menu
//     show it. It quotes the selection and hands the quote to the paper's discussion column when that is
//     on screen; otherwise it opens the QuoteToChannelDialog. Either way the topic defaults to the paper's.
//   - the margin markers "来自频道" (registerEditorExtension): a bubble at each line quoted by a channel
//     message (#98 plus the message.* events), leading back to the message.
//
// The router calls this once before the workspace mounts. The editor side (CodeMirror, Yjs anchors) is
// imported on demand so that none of it lands in the channel pages' resident chunk; the editor picks up
// the extension when it is registered (registry subscribers reconfigure).

import type { EditorExtContext, EditorMenuItem } from '../../../app/contracts.ts';
import { registerEditorExtension, registerEditorMenuItem } from '../../../app/registry.ts';
import { T } from '../../../app/testids.ts';
import { toast } from '../../../app/ui/Toast.tsx';
import { useChannelsStore } from '../store.ts';

export const QUOTE_MARKERS_EXTENSION_ID = 'channels.quote-markers';

type RunContext = Parameters<EditorMenuItem['run']>[0];

/** "发到频道": quote the selection, then the discussion column (when shown) or the dialog takes it. */
export async function sendSelectionToChannel(ctx: RunContext): Promise<void> {
  const { quoteFromHandle } = await import('./quote.ts');
  let quote;
  try {
    quote = quoteFromHandle(ctx.projectId, ctx.file, Math.min(ctx.from, ctx.to), Math.max(ctx.from, ctx.to), ctx.bus);
  } catch {
    toast({ message: '先选中一段正文', kind: 'info', id: 'send-to-channel' });
    return;
  }
  const store = useChannelsStore.getState();
  if ((store.chatColumns[ctx.projectId] ?? 0) > 0) {
    store.setPendingQuote(ctx.projectId, quote);
    return;
  }
  const { openQuoteDialog } = await import('./QuoteToChannelDialog.tsx');
  openQuoteDialog({ projectId: ctx.projectId, quote, collab: ctx.collab });
}

export const sendToChannelItem: EditorMenuItem = {
  id: T.sendToChannel,
  label: '发到频道',
  // Anyone who can read the paper may quote it; whether they may post where it goes is the composer's call.
  when: ({ hasSelection }) => hasSelection,
  run: ctx => {
    void sendSelectionToChannel(ctx).catch(err => {
      console.error('[channels] send to channel failed', err);
      toast({ message: '无法发到频道', kind: 'error', id: 'send-to-channel' });
    });
  },
};

let registered = false;

export function registerChannelsIntegrations(): void {
  if (registered) return;
  registered = true;
  registerEditorMenuItem(sendToChannelItem);
  void import('./margin.ts')
    .then(m => registerEditorExtension(QUOTE_MARKERS_EXTENSION_ID, (ctx: EditorExtContext) => m.quoteMarkers(ctx)))
    .catch(err => {
      registered = false;            // a later workspace may try again (e.g. after a deploy replaced the chunk)
      console.error('[channels] could not load the quote markers', err);
    });
}

/** Test seam. */
export function resetChannelsIntegrationsForTests(): void {
  registered = false;
}
