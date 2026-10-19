// ChannelService (ARCH §2.3): what other modules call. WP1 adds invitees and posts member_joined; WP3
// creates, renames and moves paper topics and posts project lifecycle lines; WP4 keeps the compile-failure
// card up to date with upsertSystem; WP8 posts comment digests and refreshes promoted quotes.

import { HttpError } from '@labtex/shared';
import type * as T from '@labtex/shared';
import type { ChannelService } from '../contracts.ts';
import { upsertMember } from './channel-ops.ts';
import type { ChannelCtx } from './context.ts';
import { postSystem, publishMessageCreated, publishMessageUpdated, upsertSystem } from './message-ops.ts';
import { ensureProjectTopic, moveProjectTopic, renameProjectTopic } from './topic-ops.ts';
import { generalTopicIdOf, getChannelRow } from './views.ts';

export class SqlChannelService implements ChannelService {
  readonly #ctx: ChannelCtx;

  constructor(ctx: ChannelCtx) {
    this.#ctx = ctx;
  }

  /**
   * Only upgrades: an existing admin stays admin (invites never demote, §4.2). The member_joined line is the
   * caller's to post: it knows how the person came in (`via`).
   */
  addMember(channelId: number, userId: number, role: T.ChannelRole, _by: number): void {
    if (!getChannelRow(this.#ctx.deps.db, channelId)) throw new HttpError('not_found', '频道不存在');
    upsertMember(this.#ctx, channelId, userId, role, { onlyUpgrade: true });
  }

  generalTopicId(channelId: number): number {
    const id = generalTopicIdOf(this.#ctx.deps.db, channelId);
    if (id === null) throw new HttpError('not_found', '频道不存在');
    return id;
  }

  ensureProjectTopic(projectId: number, channelId: number, title: string, by: number): number {
    return ensureProjectTopic(this.#ctx, projectId, channelId, title, by);
  }

  renameProjectTopic(projectId: number, title: string): void {
    renameProjectTopic(this.#ctx, projectId, title);
  }

  moveProjectTopic(projectId: number, toChannelId: number, by: number): void {
    moveProjectTopic(this.#ctx, projectId, toChannelId, by);
  }

  postSystem(topicId: number, ev: T.SystemEvent, systemKey?: string): T.Message {
    return postSystem(this.#ctx, topicId, ev, systemKey);
  }

  upsertSystem(systemKey: string, topicId: number, ev: T.SystemEvent): T.Message {
    return upsertSystem(this.#ctx, systemKey, topicId, ev);
  }

  publishMessageUpdated(messageId: number): void {
    publishMessageUpdated(this.#ctx, messageId);
  }

  /** A topic message another module inserted through MessageRepo (WP8's promote): message.created, then topic.upsert. */
  publishMessageCreated(messageId: number): void {
    publishMessageCreated(this.#ctx, messageId);
  }
}
