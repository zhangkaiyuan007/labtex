// Table-driven permissions of the channel module (ARCH §9.2): every route × the six identities of the channel
// matrix (§4.3), and the paper-topic routes × the seven project identities (topicAccess). Cells that differ
// from what the declared `perm` implies are the handler-level rules, listed with `expect`.

import { CHANNEL_IDENTITIES, type ApiRoute, type ChannelIdentity } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import {
  describeChannelRoutes, describeProjectRoutes, type AnyChannelRouteCase, type AnyProjectRouteCase, type ChannelFixture,
} from '../testing/permissions.ts';
import { startChannelServer } from './test-helpers.ts';

let seq = 0;
const nonce = () => `perm-${++seq}-${Math.random().toString(36).slice(2, 8)}`;

/** A message by the channel admin in the topic `who` is tested against. */
function messageFor(fx: ChannelFixture, who: ChannelIdentity): number {
  return fx.server.deps.messages.insert({
    container: { kind: 'topic', topicId: fx.topicFor[who] }, authorId: fx.users['channel-admin'].id, kind: 'text', body: 'hello',
  }).id;
}

const onlyMembers: Partial<Record<ChannelIdentity, 403>> = { 'nonmember-public': 403, 'site-admin': 403 };

const channelCases: AnyChannelRouteCase[] = [
  { route: 'GET /api/channels', params: () => ({}) },
  {
    route: 'POST /api/channels', params: () => ({}), expect: { 'guest-nonmember': 403 },
    body: () => ({ name: 'n', slug: `perm-${nonce()}`, visibility: 'public' }),
  },
  { route: 'PATCH /api/channels/:channelId', params: (fx, who) => ({ channelId: fx.channelFor[who].id }), body: () => ({ description: 'd' }) },
  { route: 'POST /api/channels/:channelId/join', params: (fx, who) => ({ channelId: fx.channelFor[who].id }), mutates: true },
  { route: 'GET /api/channels/:channelId/members', params: (fx, who) => ({ channelId: fx.channelFor[who].id }) },
  {
    route: 'PUT /api/channels/:channelId/members/:userId', params: (fx, who) => ({ channelId: fx.channelFor[who].id, userId: fx.users.member.id }),
    body: () => ({ role: 'member' }),
  },
  {
    // The member removes themself; everyone else tries to remove the member.
    route: 'DELETE /api/channels/:channelId/members/:userId', params: (fx, who) => ({ channelId: fx.channelFor[who].id, userId: fx.users.member.id }),
    expect: { member: 'ok', 'nonmember-public': 403 }, mutates: true,
  },
  {
    route: 'PATCH /api/channels/:channelId/notify', params: (fx, who) => ({ channelId: fx.channelFor[who].id }),
    body: () => ({ notify: 'all' }), expect: onlyMembers,
  },
  { route: 'GET /api/channels/:channelId/messages', params: (fx, who) => ({ channelId: fx.channelFor[who].id }) },
  { route: 'GET /api/channels/:channelId/projects', params: (fx, who) => ({ channelId: fx.channelFor[who].id }) },
  { route: 'GET /api/channels/:channelId/attachments', params: (fx, who) => ({ channelId: fx.channelFor[who].id }) },
  { route: 'GET /api/channels/:channelId/topics', params: (fx, who) => ({ channelId: fx.channelFor[who].id }) },
  { route: 'POST /api/channels/:channelId/topics', params: (fx, who) => ({ channelId: fx.channelFor[who].id }), body: () => ({ title: 't' }) },
  { route: 'PATCH /api/topics/:topicId', params: (fx, who) => ({ topicId: fx.topicFor[who] }), body: () => ({ pinned: true }) },
  {
    route: 'POST /api/topics/:topicId/move', params: (fx, who) => ({ topicId: fx.topicFor[who] }),
    body: (fx, who) => ({ channelId: fx.channelFor[who].id }),
  },
  { route: 'PUT /api/topics/:topicId/pin', params: (fx, who) => ({ topicId: fx.topicFor[who] }), body: () => ({ messageId: null }) },
  { route: 'POST /api/topics/:topicId/typing', params: (fx, who) => ({ topicId: fx.topicFor[who] }) },
  { route: 'GET /api/topics/recent', params: () => ({}) },
  { route: 'GET /api/topics/:topicId/messages', params: (fx, who) => ({ topicId: fx.topicFor[who] }) },
  {
    route: 'POST /api/topics/:topicId/messages', params: (fx, who) => ({ topicId: fx.topicFor[who] }),
    body: () => ({ body: 'hi', clientNonce: nonce() }),
  },
  { route: 'POST /api/topics/:topicId/read', params: (fx, who) => ({ topicId: fx.topicFor[who] }), body: () => ({ lastReadMessageId: 1 }) },
  {
    route: 'GET /api/messages/:messageId', params: (fx, who) => ({ messageId: messageFor(fx, who) }),
    expect: { 'nonmember-private': 404, 'guest-nonmember': 404 },
  },
  {
    // The author (channel admin) only.
    route: 'PATCH /api/messages/:messageId', params: (fx, who) => ({ messageId: messageFor(fx, who) }), body: () => ({ body: 'edited' }),
    expect: { 'nonmember-public': 403, 'nonmember-private': 404, 'guest-nonmember': 404, member: 403, 'site-admin': 403 },
  },
  {
    // The author, or message.moderate.
    route: 'DELETE /api/messages/:messageId', params: (fx, who) => ({ messageId: messageFor(fx, who) }),
    expect: { 'nonmember-public': 403, 'nonmember-private': 404, 'guest-nonmember': 404, member: 403 },
  },
  {
    // Reacting is message.post (§4.3).
    route: 'POST /api/messages/:messageId/reactions', params: (fx, who) => ({ messageId: messageFor(fx, who) }), body: () => ({ emoji: '👍' }),
    expect: { 'nonmember-public': 403, 'nonmember-private': 404, 'guest-nonmember': 404 },
  },
  { route: 'GET /api/search', params: () => ({}), body: () => ({ q: 'hello' }) },
  { route: 'GET /api/live', params: () => ({}) },
];

const harness = { overrides: {} };

describeChannelRoutes('WP2 channel routes × the six identities of §4.3', channelCases, harness);

const paperCases: AnyProjectRouteCase[] = [
  { route: 'GET /api/topics/:topicId/messages', params: fx => ({ topicId: fx.project.topicId }) },
  { route: 'POST /api/topics/:topicId/messages', params: fx => ({ topicId: fx.project.topicId }), body: () => ({ body: 'hi', clientNonce: nonce() }) },
  { route: 'POST /api/topics/:topicId/read', params: fx => ({ topicId: fx.project.topicId }), body: () => ({ lastReadMessageId: 1 }) },
  { route: 'POST /api/topics/:topicId/typing', params: fx => ({ topicId: fx.project.topicId }) },
  { route: 'GET /api/projects/:projectId/quotes', params: fx => ({ projectId: fx.project.id }) },
  // A paper topic is managed through its channel: the project's own members get nothing extra here.
  { route: 'PUT /api/topics/:topicId/pin', params: fx => ({ topicId: fx.project.topicId }), body: () => ({ messageId: null }) },
];

describeProjectRoutes('WP2 paper-topic routes × owner/editor/commenter/viewer/nonmember/guest/admin', paperCases, harness);

describe('coverage', () => {
  /** Covered by their own tests (handler rules a 2xx/403/404 table cannot express: 409, multipart). */
  const elsewhere: ApiRoute[] = [
    'POST /api/channels/:channelId/leave',          // channels.test.ts: members only, last admin 409
    'POST /api/messages/:messageId/to-comment',     // messages.test.ts: quote only (409), comment.write
    'POST /api/attachments',                        // attachments.test.ts (multipart)
  ];

  test('every route the module registers is in a table or tested elsewhere', async () => {
    const { s } = await startChannelServer();
    try {
      const { registeredRoutes } = await import('../http/route.ts');
      const mine = registeredRoutes(s.core.app).map(r => r.key).filter(k =>
        /^(GET|POST|PUT|PATCH|DELETE) \/api\/(channels|topics|messages|attachments|search|live)\b/.test(k) || k.endsWith('/quotes'));
      const covered = new Set<string>([...channelCases.map(c => c.route), ...paperCases.map(c => c.route), ...elsewhere]);
      expect(mine.filter(k => !covered.has(k))).toEqual([]);
      expect(mine.length).toBe(31);   // #25–#47 (#45 is binary, not route()), #89–#96, #98
    } finally {
      await s.close();
    }
  });

  test('the six identities are the matrix columns', () => {
    expect(CHANNEL_IDENTITIES).toHaveLength(6);
  });
});
