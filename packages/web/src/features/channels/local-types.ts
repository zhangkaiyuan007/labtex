// Types of the channels feature that are not in the frozen contracts (ARCH §2.2 rule 3): the shapes this
// feature stores under the qk keys it fills, and the outbox records. Listed in docs/wp/WP2.md.

import type { Api, AnchorInput, Message, Topic } from '@labtex/shared';
import type { InfiniteData } from '@tanstack/react-query';

/** One page of GET …/messages (#37, #89). */
export type MessagePage = Api['GET /api/topics/:topicId/messages']['res'];

/** The page parameter of the message infinite queries: null = the latest page. */
export type MessageCursor = { before: number } | { after: number } | { around: number } | null;

/** What qk.messages(topicId) and qk.channelMessages(channelId) hold. */
export type MessagesData = InfiniteData<MessagePage, MessageCursor>;

/** A row of GET /api/topics/recent (#94), stored under qk.recentTopics(filter). */
export type RecentTopic = Topic & { participantIds: number[]; participated: boolean };

/** The quote of a message being written: what PostMessage.quote takes. */
export type QuoteInput = AnchorInput & { projectId: number };

/** A file attached to a message that is not sent yet. */
export interface OutboxFile {
  /** Stable id within the item (React key, progress). */
  key: string;
  name: string;
  /** What will be uploaded: the original, or the downscaled image (ARCH §8.8). */
  blob: Blob;
  /** Set once the upload succeeded; reused on every retry until the message is sent. */
  attachmentId: number | null;
}

/** A message waiting in the outbox (IndexedDB, survives reloads, ARCH §8.8). */
export interface OutboxItem {
  /** The clientNonce: every retry sends this same value, so the server stores the message once. */
  nonce: string;
  topicId: number;
  body: string;
  replyToId: number | null;
  quote: QuoteInput | null;
  files: OutboxFile[];
  createdAt: number;
  attempts: number;
  /** Earliest time of the next attempt (exponential backoff). */
  nextAt: number;
  /** Set when the server refused it for good (4xx): it waits for a manual retry or removal. */
  failed: string | null;
}

/** A message that arrived from the server for an outbox item (lets the UI swap the pending row). */
export type SentMessage = Message;
