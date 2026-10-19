// The compile endpoints in the table-driven permission tests (ARCH §9.2): every route × the 7 project
// identities, against the §4.3 matrix. The compile service itself is WP0's FakeCompile here — this file
// is about who may call what; service.test.ts covers what the calls do.

import type { ApiRoute } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import { registeredRoutes } from '../http/route.ts';
import { FakeCompile } from '../testing/fakes.ts';
import { describeProjectRoutes, expectedForProjectFixture, permOf, projectFixture, type AnyProjectRouteCase } from '../testing/permissions.ts';
import { startTestServer, type StartTestServerOptions } from '../testing/server.ts';
import { CompileRateLimiter } from './routes.ts';

const BUILD = 'mv9bf7p5-cod6';
const opts: StartTestServerOptions = { overrides: { compile: new FakeCompile() } };

const WP4_ROUTES: readonly ApiRoute[] = [
  'GET /api/admin/compile',
  'POST /api/projects/:projectId/compile',
  'POST /api/projects/:projectId/compile/stop',
  'GET /api/projects/:projectId/compile',
  'GET /api/projects/:projectId/builds',
  'GET /api/projects/:projectId/builds/:buildId/synctex/code',
  'GET /api/projects/:projectId/builds/:buildId/synctex/pdf',
  'POST /api/projects/:projectId/compile/clear-cache',
];

const cases: AnyProjectRouteCase[] = [
  { route: 'GET /api/admin/compile', params: () => ({}) },
  { route: 'POST /api/projects/:projectId/compile', params: fx => ({ projectId: fx.project.id }), body: () => ({ mode: 'fast' }) },
  // §4.3: an archived paper is read-only, but compiling it is still allowed.
  { route: 'POST /api/projects/:projectId/compile', params: fx => ({ projectId: fx.project.id }), archived: true },
  { route: 'POST /api/projects/:projectId/compile/stop', params: fx => ({ projectId: fx.project.id }) },
  { route: 'GET /api/projects/:projectId/compile', params: fx => ({ projectId: fx.project.id }) },
  { route: 'GET /api/projects/:projectId/builds', params: fx => ({ projectId: fx.project.id }), body: () => ({ limit: 5 }) },
  { route: 'GET /api/projects/:projectId/builds/:buildId/synctex/code', params: fx => ({ projectId: fx.project.id, buildId: BUILD }),
    body: () => ({ fileId: 1, line: 3 }) },
  { route: 'GET /api/projects/:projectId/builds/:buildId/synctex/pdf', params: fx => ({ projectId: fx.project.id, buildId: BUILD }),
    body: () => ({ page: 1, h: 10.5, v: 20 }) },
  { route: 'POST /api/projects/:projectId/compile/clear-cache', params: fx => ({ projectId: fx.project.id }) },
];

describeProjectRoutes('WP4 compile routes × owner/editor/commenter/viewer/nonmember/guest/admin', cases, opts);

describe('WP4 route registration', () => {
  test('every compile route is registered and in the permission table', async () => {
    const s = await startTestServer(opts);
    try {
      const registered = new Set(registeredRoutes(s.core.app).map(r => r.key));
      for (const r of WP4_ROUTES) expect(registered.has(r), r).toBe(true);
      expect(new Set(cases.map(c => c.route))).toEqual(new Set(WP4_ROUTES));
      expect(permOf(s, 'GET /api/projects/:projectId/builds/:buildId/synctex/code')).toEqual({ project: 'compile.run' });
      expect(permOf(s, 'POST /api/projects/:projectId/compile/clear-cache')).toEqual({ project: 'compile.stop' });
    } finally {
      await s.close();
    }
  });

  test('the artifact download (#74) follows project.read for every identity, and 401 without a session', async () => {
    const s = await startTestServer(opts);
    try {
      const fx = await projectFixture(s);
      for (const who of ['owner', 'editor', 'commenter', 'viewer', 'nonmember', 'guest', 'admin'] as const) {
        const expected = expectedForProjectFixture(fx, who, { project: 'project.read' });
        const res = await fx.users[who].fetch(`/api/projects/${fx.project.id}/builds/${BUILD}/files/output.pdf`);
        // FakeCompile has no artifacts: allowed callers get the 404 of a missing build, others the access 404.
        expect([who, res.status]).toEqual([who, expected === 'ok' ? 404 : expected]);
      }
      const anon = await fetch(`${s.url}/api/projects/${fx.project.id}/builds/${BUILD}/files/output.pdf`);
      expect(anon.status).toBe(401);
      const badId = await fx.users.owner.fetch(`/api/projects/${fx.project.id}/builds/nope/files/output.pdf`);
      expect(badId.status).toBe(404);
    } finally {
      await s.close();
    }
  });
});

describe('CompileRateLimiter', () => {
  test('a sliding 10 s window per user; 0 = unlimited', () => {
    const l = new CompileRateLimiter();
    l.check(1, 2, 0);
    l.check(1, 2, 1000);
    expect(() => l.check(1, 2, 2000)).toThrow(expect.objectContaining({ code: 'rate_limited', details: { retryAfterMs: 8000 } }));
    l.check(2, 2, 2000);                       // another user
    l.check(1, 2, 10_001);                     // the first one left the window
    for (let i = 0; i < 100; i++) l.check(3, 0, i);
  });
});
