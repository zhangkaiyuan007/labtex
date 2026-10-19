// SSE publishing for the channel module (ARCH §5.6). Audiences:
//   - topic messages, topic.upsert, typing → { kind: 'topic' } (the topic's channel audience; a paper topic
//     adds the project audience — WP0-fixer: never { kind: 'channel' } for anything inside a topic);
//   - thread messages (edits and deletions through #40/#41) → { kind: 'project' };
//   - channel.upsert / channel.member → the channel audience, plus the affected user when they can no longer
//     read the channel;
//   - read.updated, mention → only the user concerned.
// Every message event goes through messageEventOptions(), i.e. redactMessage() per recipient, on live
// delivery and on replay alike.

import type * as T from '@labtex/shared';
import { messageEventOptions } from '../access/redact.ts';
import type { Audience, Deps } from '../contracts.ts';
import { channelBase, getChannelRow, getTopicRow, topicBase } from './views.ts';

export class ChannelEvents {
  readonly #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  /** message.created / message.updated, with the audience of the message's container. */
  message(type: 'message.created' | 'message.updated', message: T.Message, channelIdOverride?: number | null): void {
    const { events, db, access } = this.#deps;
    let audience: Audience;
    let channelId: number | null;
    if (message.container.kind === 'topic') {
      audience = { kind: 'topic', topicId: message.container.topicId };
      channelId = channelIdOverride !== undefined ? channelIdOverride
        : (db.get<{ channel_id: number }>(`SELECT channel_id FROM topics WHERE id = ?`, message.container.topicId)?.channel_id ?? null);
    } else {
      audience = { kind: 'project', projectId: message.container.projectId };
      channelId = null;
    }
    const ev = { type, message, channelId } as const;
    events.publish(ev, audience, messageEventOptions(access, ev));
  }

  /**
   * A message that left a topic (moved into a comment thread): the topic's readers learn it is gone with a
   * message.updated whose container is the thread. Published to the old topic's audience, not the
   * project's: those are the people who had it on screen.
   */
  messageLeftTopic(message: T.Message, topicId: number, channelId: number): void {
    const ev = { type: 'message.updated', message, channelId } as const;
    this.#deps.events.publish(ev, { kind: 'topic', topicId }, messageEventOptions(this.#deps.access, ev));
  }

  /** topic.upsert to the topic's audience, and to `alsoChannelId`'s audience (a topic that moved away). */
  topic(topicId: number, alsoChannelId?: number): void {
    const row = getTopicRow(this.#deps.db, topicId);
    if (!row) return;
    const ev = { type: 'topic.upsert', topic: topicBase(this.#deps.db, row) } as const;
    this.#deps.events.publish(ev, { kind: 'topic', topicId });
    if (alsoChannelId !== undefined && alsoChannelId !== row.channel_id) {
      this.#deps.events.publish(ev, { kind: 'channel', channelId: alsoChannelId });
    }
  }

  /** channel.upsert to everyone who can read the channel. */
  channel(channelId: number): void {
    const row = getChannelRow(this.#deps.db, channelId);
    if (!row) return;
    const channel = channelBase(this.#deps.db, this.#deps.presence, row);
    this.#deps.events.publish({ type: 'channel.upsert', channel }, { kind: 'channel', channelId });
  }

  /** channel.member to the channel's audience; the user also gets it when they can no longer read it. */
  member(channelId: number, userId: number, role: T.ChannelRole | null): void {
    const ev = { type: 'channel.member', channelId, userId, role } as const;
    this.#deps.events.publish(ev, { kind: 'channel', channelId });
    if (!this.#deps.access.channelAccess(userId, channelId).canRead) {
      this.#deps.events.publish(ev, { kind: 'users', userIds: [userId] });
    }
  }

  removed(channelId: number, userIds: readonly number[], reason: 'archived' | 'access_revoked'): void {
    if (userIds.length === 0) return;
    this.#deps.events.publish({ type: 'channel.removed', channelId, reason }, { kind: 'users', userIds: [...userIds] });
  }

  mentions(message: T.Message, channelId: number | null, userIds: readonly number[]): void {
    if (message.authorId === null) return;
    for (const userId of userIds) {
      if (userId === message.authorId) continue;
      this.#deps.events.publish(
        { type: 'mention', messageId: message.id, container: message.container, channelId, by: message.authorId },
        { kind: 'users', userIds: [userId] });
    }
  }

  readUpdated(userId: number, topicId: number, lastReadMessageId: number): void {
    this.#deps.events.publish({ type: 'read.updated', topicId, lastReadMessageId }, { kind: 'users', userIds: [userId] });
  }

  /** typing: everyone who can read the topic except the typist. */
  typing(topicId: number, userId: number): void {
    const ev = { type: 'typing', topicId, userId } as const;
    this.#deps.events.publish(ev, { kind: 'topic', topicId }, { redact: to => (to === userId ? null : ev) });
  }
}
