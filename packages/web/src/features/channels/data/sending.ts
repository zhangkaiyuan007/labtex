// Sending messages: the signed-in user's outbox (outbox.ts) wired to the API, the query cache and a small
// store the timelines render pending rows from (DESIGN §4.6.3 发送中 / 发送失败 · 重试).
//
//   sendMessage({ topicId, body, files, … })  → written to the outbox at once (optimistic row with blob
//                                               previews and progress), then uploaded and posted
//   the server's message                       → put into the topic's cached timeline; the pending row goes
// The outbox follows the session: one per user, opened when the user is known and replaced when it changes.

import type { QueryKey } from '@tanstack/react-query';
import type * as T from '@labtex/shared';
import { create } from 'zustand';
import { api } from '../../../app/api.ts';
import { qk, queryClient } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import type { MessagesData, OutboxFile, OutboxItem, QuoteInput } from '../local-types.ts';
import { upsertMessage } from './cache.ts';
import { Outbox, type OutboxDeps } from './outbox.ts';
import { indexedDbOutboxStore, type OutboxStore } from './outbox-store.ts';
import { uploadAttachment } from './upload.ts';

interface OutboxView {
  items: readonly OutboxItem[];
  progress: Readonly<Record<string, number>>;
}

export const useOutboxStore = create<OutboxView>()(() => ({ items: [], progress: {} }));

let current: { userId: number; outbox: Outbox; off: () => void } | null = null;

/** Test seam: where an outbox keeps its items. */
const outboxDbName = (userId: number) => `lt:${userId}:outbox`;
let storageFor = (userId: number): OutboxStore => indexedDbOutboxStore(outboxDbName(userId));

/** Puts a message the server stored into every cached timeline it belongs to. */
export function applySentMessage(m: T.Message, channelId?: number | null): void {
  if (m.container.kind !== 'topic') return;
  const patch = (key: QueryKey) => queryClient.setQueriesData<MessagesData>({ queryKey: key }, d => upsertMessage(d, m));
  patch(qk.messages(m.container.topicId));
  if (channelId != null) patch(qk.channelMessages(channelId));
  else for (const [key] of queryClient.getQueriesData({ queryKey: ['channelMessages'] })) patch(key);
}

function deps(userId: number): OutboxDeps {
  return {
    storage: storageFor(userId),
    upload: (f, onProgress) => uploadAttachment(f.blob, f.name, { onProgress }),
    post: async (item, attachmentIds) => (await api('POST /api/topics/:topicId/messages', { topicId: item.topicId }, {
      body: item.body,
      clientNonce: item.nonce,
      ...(item.replyToId !== null ? { replyToId: item.replyToId } : {}),
      ...(item.quote !== null ? { quote: item.quote } : {}),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    })).message,
    onSent: (_item, message) => applySentMessage(message),
  };
}

function open(userId: number, make: (userId: number) => Outbox): void {
  current?.off();
  const outbox = make(userId);
  const sync = () => {
    const progress: Record<string, number> = {};
    for (const i of outbox.items()) {
      const p = outbox.progress(i.nonce);
      if (p !== null) progress[i.nonce] = p;
    }
    useOutboxStore.setState({ items: outbox.items(), progress });
  };
  const offSub = outbox.subscribe(sync);
  const onOnline = () => outbox.kick();
  window.addEventListener('online', onOnline);
  current = {
    userId,
    outbox,
    off: () => {
      offSub();
      window.removeEventListener('online', onOnline);
      outbox.dispose();
    },
  };
  sync();
  void outbox.load();
}

let outboxFactory = (userId: number) => new Outbox(deps(userId));

/**
 * Follows the session: the outbox of whoever is signed in (and resumes what they left unsent). Called once
 * when the feature loads; returns the function that stops following.
 */
export function startOutbox(): () => void {
  const follow = (id: number | null) => {
    if (id === null) {
      current?.off();
      current = null;
      useOutboxStore.setState({ items: [], progress: {} });
    } else if (current?.userId !== id) {
      open(id, outboxFactory);
    }
  };
  follow(useSession.getState().me?.id ?? null);
  return useSession.subscribe((s, prev) => {
    if (s.me?.id !== prev.me?.id) follow(s.me?.id ?? null);
  });
}

export function currentOutbox(): Outbox | null {
  return current?.outbox ?? null;
}

let fileSeq = 0;

export interface SendInput {
  topicId: number;
  body: string;
  replyToId?: number | null;
  quote?: QuoteInput | null;
  /** Ready-to-upload files (already downscaled unless "原图", images.ts). */
  files?: ReadonlyArray<{ blob: Blob; name: string }>;
}

/** Queues a message; resolves once it is safely in the outbox (not when it is delivered). */
export async function sendMessage(input: SendInput): Promise<string> {
  const outbox = currentOutbox();
  if (!outbox) throw new Error('not signed in');
  const nonce = crypto.randomUUID();
  const files: OutboxFile[] = (input.files ?? []).map(f => ({ key: `f${++fileSeq}`, name: f.name, blob: f.blob, attachmentId: null }));
  await outbox.enqueue({ nonce, topicId: input.topicId, body: input.body, replyToId: input.replyToId ?? null, quote: input.quote ?? null, files });
  return nonce;
}

/** Test helpers. */
export function setOutboxForTests(opts: { storage?: (userId: number) => OutboxStore; factory?: (userId: number) => Outbox } | null): void {
  current?.off();
  current = null;
  storageFor = opts?.storage ?? ((userId: number) => indexedDbOutboxStore(outboxDbName(userId)));
  outboxFactory = opts?.factory ?? ((userId: number) => new Outbox(deps(userId)));
  useOutboxStore.setState({ items: [], progress: {} });
}
