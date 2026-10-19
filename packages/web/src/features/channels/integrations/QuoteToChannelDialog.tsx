// "发到频道" while the discussion column is folded away (ARCH §8.8 QuoteToChannelDialog; DESIGN §2.5 加批注
// 的浮层 [↗ 发到频道]): a dialog with the composer, its anchor bar prefilled with the quote and the topic
// defaulting to the paper's own ("发到 › …" lists the other open topics of the paper's channel when the
// reader may post there). The message goes through the outbox like any other; before it is queued the
// editor's edits are given up to 1 s to reach the server, so the snapshot behind anchor.sha has them.
//
// The selection action runs outside any React tree (WP8's floating bar), so openQuoteDialog() renders the
// dialog into a root of its own, with the app's QueryClient.

import { SYNC_WAIT_BEFORE_COMPILE_MS, type ProjectRole } from '@labtex/shared';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CollabSession } from '../../../app/contracts.ts';
import { links, navigate } from '../../../app/links.ts';
import { queryClient } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Dialog } from '../../../app/ui/Dialog.tsx';
import { Spinner } from '../../../app/ui/Spinner.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { Composer } from '../composer/Composer.tsx';
import { standInTopic } from '../data/cache.ts';
import { projectQuery, topicsQuery, useChannels } from '../data/queries.ts';
import type { QuoteInput } from '../local-types.ts';
import { channelPerms } from '../ui/menus.tsx';

const POSTING_ROLES: ReadonlySet<ProjectRole> = new Set(['commenter', 'editor', 'owner']);

export interface QuoteDialogProps {
  projectId: number;
  quote: QuoteInput;
  /** The workspace's session: the send waits for its edits to be synced. */
  collab: CollabSession | null;
  onClose(): void;
}

export function QuoteToChannelDialog({ projectId, quote: initial, collab, onClose }: QuoteDialogProps) {
  const me = useSession(s => s.me);
  const { data: project, isPending } = useQuery({ ...projectQuery(projectId), retry: false });
  const { data: channels } = useChannels();
  const channel = project ? (channels?.find(c => c.id === project.channelId) ?? null) : null;
  const perms = channelPerms(channel, me);
  const { data: topics } = useQuery({ ...topicsQuery(channel?.id ?? 0), enabled: channel !== null && perms.canPost, retry: false });
  const [quote, setQuote] = useState<QuoteInput | null>(initial);
  const [picked, setPicked] = useState<number | null>(null);

  const paperTopicId = project?.topicId ?? null;
  const choices = useMemo(() => {
    const open = (topics ?? []).filter(t => !t.closed);
    const paper = open.find(t => t.id === paperTopicId);
    return paper ? [paper, ...open.filter(t => t !== paper)] : open;
  }, [topics, paperTopicId]);
  const target = picked ?? paperTopicId;
  const targetTopic = choices.find(t => t.id === target) ?? (project && target !== null && target === paperTopicId ? standInTopic(target, project) : null);
  const role = project?.myRole ?? null;
  const canPost = perms.canPost || (target === paperTopicId && role !== null && POSTING_ROLES.has(role));

  return (
    <Dialog open onClose={onClose} title="发到频道" size="md" className="lt-quote-dialog">
      {isPending || target === null || !targetTopic ? (
        <Spinner size={20} />
      ) : (
        <Composer
          variant="compact"
          topicId={target}
          topicChoices={choices.length > 1 ? { topics: choices, onPick: setPicked } : null}
          targetTitle={targetTopic.title}
          draftKey={`q:${projectId}`}
          channelId={channel?.id ?? null}
          reply={null}
          onCancelReply={() => {}}
          editing={null}
          onCancelEdit={() => {}}
          quote={quote}
          onClearQuote={() => setQuote(null)}
          blocked={canPost ? null : <span>你可以阅读这篇论文的讨论，但不能在这里发言</span>}
          paper={{ projectId }}
          beforeSend={collab ? async () => void await collab.waitForSynced(SYNC_WAIT_BEFORE_COMPILE_MS) : undefined}
          onSent={() => {
            onClose();
            const url = channel ? links.topic(channel.id, target, channel.slug) : null;
            toast({
              message: `已发到 ${targetTopic.title}`,
              kind: 'success',
              id: 'send-to-channel',
              ...(url ? { action: { label: '查看', onClick: () => navigate(url) } } : {}),
            });
          }}
          lastOwnMessage={() => null}
          onEditLast={() => {}}
        />
      )}
    </Dialog>
  );
}

let open: { root: Root; host: HTMLElement } | null = null;

/** Shows the dialog (replacing one already open); it removes itself when closed. */
export function openQuoteDialog(props: Omit<QuoteDialogProps, 'onClose'>): void {
  closeQuoteDialog();
  const host = document.createElement('div');
  host.className = 'lt-quote-dialog-host';
  document.body.appendChild(host);
  const root = createRoot(host);
  const mine = { root, host };
  open = mine;
  const close = () => {
    if (open === mine) open = null;
    // Never unmount during the render that asked for it (onClose may run inside a React handler).
    queueMicrotask(() => {
      root.unmount();
      host.remove();
    });
  };
  root.render(
    <QueryClientProvider client={queryClient}>
      <QuoteToChannelDialog {...props} onClose={close} />
    </QueryClientProvider>,
  );
}

export function closeQuoteDialog(): void {
  const current = open;
  if (!current) return;
  open = null;
  queueMicrotask(() => {
    current.root.unmount();
    current.host.remove();
  });
}
