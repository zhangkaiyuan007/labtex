// Self-test of the table-driven route permission framework (§9.2), on sample routes registered with
// testRoutes() under /api/__test/ (no module can register those paths, so the real modules stay mounted): every
// perm kind is exercised against the 7 project identities (incl. guest and admin) or the 6 channel identities,
// with the expectations derived from the shared §4.3 matrices.

import { z } from 'zod';
import { describe, expect, test } from 'vitest';
import type { App } from '../http/app.ts';
import { testRoutes } from '../http/route.ts';
import type { StartTestServerOptions } from './server.ts';
import { startTestServer } from './server.ts';
import {
  checkProjectRoutes, describeChannelRoutes, describeProjectRoutes, expectedForProjectFixture, projectFixture, uncoveredRoutes,
  type AnyProjectRouteCase,
} from './permissions.ts';

type Empty = Record<string, never>;
type Ok = { ok: true };

/** One sample route per kind of perm, shaped like the real routes they stand for. */
interface SelfTestApi {
  'GET /api/__test/projects/:projectId': { req: Empty; res: Ok };
  'PATCH /api/__test/projects/:projectId': { req: Empty; res: Ok };
  'POST /api/__test/projects/:projectId/compile/stop': { req: Empty; res: Ok };
  'POST /api/__test/projects/:projectId/threads': { req: { fileId: number; body: string }; res: Ok };
  'DELETE /api/__test/files/:fileId': { req: Empty; res: Ok };
  'GET /api/__test/topics/:topicId/messages': { req: Empty; res: Ok };
  'POST /api/__test/topics/:topicId/messages': { req: { body: string }; res: Ok };
  'PATCH /api/__test/channels/:channelId': { req: Empty; res: Ok };
  'POST /api/__test/channels/:channelId/join': { req: Empty; res: Ok };
  'GET /api/__test/channels/:channelId/topics': { req: Empty; res: Ok };
  'PATCH /api/__test/topics/:topicId': { req: Empty; res: Ok };
  'GET /api/__test/admin/users': { req: Empty; res: Ok };
  'GET /api/__test/users': { req: Empty; res: Ok };
}

const empty = z.strictObject({});
const route = testRoutes<SelfTestApi>({
  'GET /api/__test/projects/:projectId': empty,
  'PATCH /api/__test/projects/:projectId': empty,
  'POST /api/__test/projects/:projectId/compile/stop': empty,
  'POST /api/__test/projects/:projectId/threads': z.strictObject({ fileId: z.int().min(1), body: z.string().min(1) }),
  'DELETE /api/__test/files/:fileId': empty,
  'GET /api/__test/topics/:topicId/messages': empty,
  'POST /api/__test/topics/:topicId/messages': z.strictObject({ body: z.string().min(1) }),
  'PATCH /api/__test/channels/:channelId': empty,
  'POST /api/__test/channels/:channelId/join': empty,
  'GET /api/__test/channels/:channelId/topics': empty,
  'PATCH /api/__test/topics/:topicId': empty,
  'GET /api/__test/admin/users': empty,
  'GET /api/__test/users': empty,
});

const ok = (): Ok => ({ ok: true });

function mountSamples(app: App): void {
  route(app, 'GET /api/__test/projects/:projectId', { perm: { project: 'project.read' } }, ok);
  route(app, 'PATCH /api/__test/projects/:projectId', { perm: { project: 'project.admin' } }, ok);
  route(app, 'POST /api/__test/projects/:projectId/compile/stop', { perm: { project: 'compile.stop' } }, ok);
  route(app, 'POST /api/__test/projects/:projectId/threads', { perm: { project: 'comment.write' } }, ok);
  route(app, 'DELETE /api/__test/files/:fileId', { perm: { project: 'file.write' } }, ok);
  route(app, 'GET /api/__test/topics/:topicId/messages', { perm: { topic: 'read' } }, ok);
  route(app, 'POST /api/__test/topics/:topicId/messages', { perm: { topic: 'post' } }, ok);
  route(app, 'PATCH /api/__test/channels/:channelId', { perm: { channel: 'channel.manage' } }, ok);
  route(app, 'POST /api/__test/channels/:channelId/join', { perm: { channel: 'channel.join' } }, ok);
  route(app, 'GET /api/__test/channels/:channelId/topics', { perm: { channel: 'channel.read' } }, ok);
  route(app, 'PATCH /api/__test/topics/:topicId', { perm: { channel: 'topic.manage' } }, ok);
  route(app, 'GET /api/__test/admin/users', { perm: { admin: true } }, ok);
  route(app, 'GET /api/__test/users', { perm: {} }, ok);
}

const opts: StartTestServerOptions = { mount: mountSamples };
const post = { body: 'hi' };

describeProjectRoutes<SelfTestApi>('project routes × owner/editor/commenter/viewer/nonmember/guest/admin', [
  { route: 'GET /api/__test/projects/:projectId', params: fx => ({ projectId: fx.project.id }) },
  { route: 'PATCH /api/__test/projects/:projectId', params: fx => ({ projectId: fx.project.id }) },
  { route: 'POST /api/__test/projects/:projectId/compile/stop', params: fx => ({ projectId: fx.project.id }) },
  {
    route: 'POST /api/__test/projects/:projectId/threads', params: fx => ({ projectId: fx.project.id }),
    body: fx => ({ fileId: fx.mainFileId, body: 'c' }),
  },
  { route: 'DELETE /api/__test/files/:fileId', params: fx => ({ fileId: fx.mainFileId }) },
  { route: 'DELETE /api/__test/files/:fileId', params: fx => ({ fileId: fx.mainFileId }), archived: true },
  // The paper topic: channel rules ∪ the project-role path (§4.3 topicAccess).
  { route: 'GET /api/__test/topics/:topicId/messages', params: fx => ({ topicId: fx.project.topicId }) },
  { route: 'POST /api/__test/topics/:topicId/messages', params: fx => ({ topicId: fx.project.topicId }), body: () => post },
  { route: 'GET /api/__test/admin/users', params: () => ({}) },
  { route: 'GET /api/__test/users', params: () => ({}) },
], opts);

describeChannelRoutes<SelfTestApi>('channel routes × the six identities of §4.3', [
  { route: 'GET /api/__test/channels/:channelId/topics', params: (fx, who) => ({ channelId: fx.channelFor[who].id }) },
  { route: 'PATCH /api/__test/channels/:channelId', params: (fx, who) => ({ channelId: fx.channelFor[who].id }) },
  { route: 'POST /api/__test/channels/:channelId/join', params: (fx, who) => ({ channelId: fx.channelFor[who].id }) },
  { route: 'PATCH /api/__test/topics/:topicId', params: (fx, who) => ({ topicId: fx.topicFor[who] }) },
  { route: 'GET /api/__test/topics/:topicId/messages', params: (fx, who) => ({ topicId: fx.topicFor[who] }) },
  { route: 'POST /api/__test/topics/:topicId/messages', params: (fx, who) => ({ topicId: fx.topicFor[who] }), body: () => post },
], opts);

describe('the framework itself', () => {
  test('expectations: guest and non-member get 404, insufficient roles 403, admin passes', async () => {
    const s = await startTestServer(opts);
    try {
      const fx = await projectFixture(s);
      const perm = { project: 'file.write' as const };
      expect(expectedForProjectFixture(fx, 'guest', perm)).toBe(404);
      expect(expectedForProjectFixture(fx, 'nonmember', perm)).toBe(404);
      expect(expectedForProjectFixture(fx, 'viewer', perm)).toBe(403);
      expect(expectedForProjectFixture(fx, 'editor', perm)).toBe('ok');
      expect(expectedForProjectFixture(fx, 'admin', perm)).toBe('ok');
      // A paper topic: the viewer reads through the project path but cannot post; the guest posts as a channel member.
      expect(expectedForProjectFixture(fx, 'viewer', { topic: 'post' })).toBe(403);
      expect(expectedForProjectFixture(fx, 'guest', { topic: 'post' })).toBe('ok');
      expect(expectedForProjectFixture(fx, 'nonmember', { topic: 'read' })).toBe(404);
    } finally {
      await s.close();
    }
  });

  test('a route whose handler is laxer than its declared perm is reported', async () => {
    const s = await startTestServer({
      mount: app => route(app, 'GET /api/__test/projects/:projectId', { perm: { project: 'project.read' } }, ok),
    });
    try {
      const cases: AnyProjectRouteCase<SelfTestApi>[] = [
        // Claim viewers must get 403 here although the route lets them read: the framework has to notice.
        { route: 'GET /api/__test/projects/:projectId', params: fx => ({ projectId: fx.project.id }), expect: { viewer: 403 } },
      ];
      const mismatches = await checkProjectRoutes<SelfTestApi>(s, cases);
      expect(mismatches).toEqual([expect.objectContaining({ who: 'viewer', expected: 403, status: 200 })]);
      // The modules' routes and WP0's own (GET /api/admin/net) are registered too; the prefix keeps them out.
      expect(uncoveredRoutes(s, [], '/api/__test/')).toEqual(['GET /api/__test/projects/:projectId']);
      expect(uncoveredRoutes(s, ['GET /api/__test/projects/:projectId'], '/api/__test/')).toEqual([]);
      const all = uncoveredRoutes(s, []);
      expect(all).toContain('GET /api/admin/net');
      expect(all).toContain('GET /api/projects/:projectId');
    } finally {
      await s.close();
    }
  });
});
