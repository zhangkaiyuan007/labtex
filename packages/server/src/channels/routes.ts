// The channel module's endpoints (ARCH §4.4 #25–#47, #89–#96, #98). Each registration states the permission
// route() checks before the handler runs (§4.5); rules `perm` cannot express live in the *-ops files and
// are listed here next to the route as "handler:". Every response that contains messages is redacted for
// the caller (redactMessage, §2.3).

import type { Deps } from '../contracts.ts';
import type { App } from '../http/app.ts';
import { route } from '../http/route.ts';
import { channelAttachments, mountAttachmentDownload, uploadAttachment } from './attachments.ts';
import {
  createChannel, deleteMember, joinChannel, leaveChannel, patchChannel, putMember, setNotify,
} from './channel-ops.ts';
import type { ChannelCtx } from './context.ts';
import { livePresence } from './live.ts';
import {
  deleteMessage, editMessage, getMessage, listChannelMessages, listProjectQuotes, listTopicMessages, markRead, postMessage, toComment,
  toggleReaction,
} from './message-ops.ts';
import { searchMessages } from './search.ts';
import {
  createTopic, listTopics, moveTopic, patchTopic, pinMessage, recentTopics, typing,
} from './topic-ops.ts';
import { channelMembers, channelProjectRows, channelViews, readableChannelRows } from './views.ts';

export function registerChannelRoutes(app: App, deps: Deps, ctx: ChannelCtx): void {
  // ---------------------------------------------------------------- channels
  route(app, 'GET /api/channels', { perm: {} }, ({ session }) => ({
    channels: channelViews(deps.db, deps.presence, session.userId, readableChannelRows(deps.db, session.userId, session.user.siteRole)),
  }));

  // handler: canCreateChannel (guests never; members while membersCanCreateChannels); slug taken → 409
  route(app, 'POST /api/channels', { perm: {} }, ({ session, body }) => ({ channel: createChannel(ctx, session, body) }));

  route(app, 'PATCH /api/channels/:channelId', { perm: { channel: 'channel.manage' } },
    ({ session, params, body }) => ({ channel: patchChannel(ctx, session.userId, params.channelId, body) }));

  // handler: an archived channel cannot be joined (409)
  route(app, 'POST /api/channels/:channelId/join', { perm: { channel: 'channel.join' } },
    ({ session, params }) => ({ channel: joinChannel(ctx, session.userId, params.channelId) }));

  // handler: members only (403); the last admin cannot leave (409)
  route(app, 'POST /api/channels/:channelId/leave', { perm: { channel: 'channel.read' } }, ({ session, params }) => {
    leaveChannel(ctx, session.userId, params.channelId);
    return { ok: true };
  });

  route(app, 'GET /api/channels/:channelId/members', { perm: { channel: 'channel.read' } },
    ({ params }) => ({ members: channelMembers(deps.db, params.channelId) }));

  // handler: demoting the last admin → 409
  route(app, 'PUT /api/channels/:channelId/members/:userId', { perm: { channel: 'channel.manage' } },
    ({ params, body }) => ({ member: putMember(ctx, params.channelId, params.userId, body.role) }));

  // handler: yourself, or channel.manage for anyone else; the last admin → 409
  route(app, 'DELETE /api/channels/:channelId/members/:userId', { perm: { channel: 'channel.read' } }, ({ session, params }) => {
    deleteMember(ctx, session.userId, params.channelId, params.userId);
    return { ok: true };
  });

  // handler: members only (403)
  route(app, 'PATCH /api/channels/:channelId/notify', { perm: { channel: 'channel.read' } }, ({ session, params, body }) => {
    setNotify(ctx, session.userId, params.channelId, body.notify);
    return { ok: true };
  });

  route(app, 'GET /api/channels/:channelId/messages', { perm: { channel: 'channel.read' } },
    ({ session, params, body }) => listChannelMessages(ctx, session.userId, params.channelId, body));

  route(app, 'GET /api/channels/:channelId/projects', { perm: { channel: 'channel.read' } }, ({ session, params }) => ({
    projects: channelProjectRows(deps.db, params.channelId, pid => deps.access.projectRole(session.userId, pid)),
  }));

  route(app, 'GET /api/channels/:channelId/attachments', { perm: { channel: 'channel.read' } },
    ({ params, body }) => channelAttachments(deps, params.channelId, body));

  // ---------------------------------------------------------------- topics
  route(app, 'GET /api/channels/:channelId/topics', { perm: { channel: 'channel.read' } },
    ({ session, params, body }) => ({ topics: listTopics(ctx, session.userId, params.channelId, body.includeClosed === '1') }));

  route(app, 'POST /api/channels/:channelId/topics', { perm: { channel: 'message.post' } },
    async ({ session, params, body }) => ({ topic: await createTopic(ctx, session.userId, params.channelId, body) }));

  // handler: "一般" cannot be renamed / closed / resolved, a paper topic's title follows the paper (409)
  route(app, 'PATCH /api/topics/:topicId', { perm: { channel: 'topic.manage' } },
    ({ session, params, body }) => ({ topic: patchTopic(ctx, session.userId, params.topicId, body) }));

  // handler: target channel message.post; "一般" and paper topics → 409
  route(app, 'POST /api/topics/:topicId/move', { perm: { channel: 'topic.manage' } },
    ({ session, params, body }) => ({ topic: moveTopic(ctx, session.userId, params.topicId, body.channelId) }));

  // handler: the message must be a live message of this topic (422)
  route(app, 'PUT /api/topics/:topicId/pin', { perm: { channel: 'topic.manage' } },
    ({ session, params, body }) => ({ topic: pinMessage(ctx, session.userId, params.topicId, body.messageId) }));

  route(app, 'POST /api/topics/:topicId/typing', { perm: { topic: 'post' } }, ({ session, params }) => {
    typing(ctx, session.userId, params.topicId);
    return { ok: true };
  });

  route(app, 'GET /api/topics/recent', { perm: {} }, ({ session, body }) => ({ topics: recentTopics(ctx, session, body) }));

  // ---------------------------------------------------------------- messages
  route(app, 'GET /api/topics/:topicId/messages', { perm: { topic: 'read' } },
    ({ session, params, body }) => listTopicMessages(ctx, session.userId, params.topicId, body));

  // handler: closed topic / archived channel → 409; quote needs project.read (403); messagesPer10s → 429
  route(app, 'POST /api/topics/:topicId/messages', { perm: { topic: 'post' } },
    async ({ session, params, body }) => ({ message: await postMessage(ctx, session.userId, params.topicId, body) }));

  route(app, 'POST /api/topics/:topicId/read', { perm: { topic: 'read' } }, ({ session, params, body }) => {
    markRead(ctx, session.userId, params.topicId, body.lastReadMessageId);
    return { ok: true };
  });

  // handler: topic messages need topicAccess.canRead, thread messages comment.read, else 404
  route(app, 'GET /api/messages/:messageId', { perm: {} }, ({ session, params }) => getMessage(ctx, session.userId, params.messageId));

  // handler: the author only, while they may still write there
  route(app, 'PATCH /api/messages/:messageId', { perm: {} },
    ({ session, params, body }) => ({ message: editMessage(ctx, session.userId, params.messageId, body.body) }));

  // handler: the author, or C:message.moderate (topic) / P:comment.moderate (thread)
  route(app, 'DELETE /api/messages/:messageId', { perm: {} },
    ({ session, params }) => ({ message: deleteMessage(ctx, session.userId, params.messageId) }));

  // handler: topic → topicAccess.canPost; thread → comment.read
  route(app, 'POST /api/messages/:messageId/reactions', { perm: {} },
    ({ session, params, body }) => ({ message: toggleReaction(ctx, session.userId, params.messageId, body.emoji) }));

  // handler: quote messages only; P:comment.write on the quoted paper
  route(app, 'POST /api/messages/:messageId/to-comment', { perm: {} },
    ({ session, params }) => ({ thread: toComment(ctx, session.userId, params.messageId) }));

  // handler: only quotes in topics the caller can read (topicAccess.canRead per message)
  route(app, 'GET /api/projects/:projectId/quotes', { perm: { project: 'project.read' } }, ({ session, params, body }) => ({
    messages: listProjectQuotes(ctx, session.userId, params.projectId, body.fileId),
  }));

  // ---------------------------------------------------------------- attachments, search, live
  route(app, 'POST /api/attachments', { perm: {} },
    async ({ session, body }) => ({ attachment: await uploadAttachment(deps, session.userId, body, ctx.now()) }));
  mountAttachmentDownload(app, deps);

  route(app, 'GET /api/search', { perm: {} }, ({ session, body }) => searchMessages(deps, session, body));

  route(app, 'GET /api/live', { perm: {} }, ({ session }) => livePresence(deps, session.userId));

}
