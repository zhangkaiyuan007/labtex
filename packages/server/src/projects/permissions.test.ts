// Permission table of WP3's routes (ARCH §9.2): every route × owner / editor / commenter / viewer /
// non-member / guest / site admin, against the §4.3 matrix. Cells where a handler adds its own rule (per-field
// PATCH permissions, leaving a project yourself, the recycle bin) are listed in `expect`.

import { zipSync, strToU8 } from 'fflate';
import { describe, expect, test } from 'vitest';
import type { Deps } from '../contracts.ts';
import { describeProjectRoutes, uncoveredRoutes, type AnyProjectRouteCase } from '../testing/permissions.ts';
import { startTestServer } from '../testing/server.ts';
import { DbChannels } from './test-channels.ts';

function serverOpts() {
  let deps: Deps | undefined;
  return {
    overrides: { channels: new DbChannels(() => deps!) },
    mount: (_app: unknown, d: Deps) => {
      deps = d;
    },
  };
}

const refsBib = (fx: { project: { files: Array<{ path: string; id: number }> } }) => fx.project.files.find(f => f.path === 'refs.bib')!.id;

function zipForm(channelId: number): FormData {
  const fd = new FormData();
  fd.set('file', new File([zipSync({ 'main.tex': strToU8('\\documentclass{article}\\begin{document}x\\end{document}') })], 'paper.zip'));
  fd.set('channelId', String(channelId));
  return fd;
}

function uploadForm(name: string): FormData {
  const fd = new FormData();
  fd.set('file', new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name));
  return fd;
}

const cases: AnyProjectRouteCase[] = [
  { route: 'GET /api/projects', params: () => ({}) },
  {
    // Creating needs message.post in the (private) channel: only its admin (the owner) and site admins.
    route: 'POST /api/projects', params: () => ({}), mutates: true,
    body: (fx, who) => ({ name: `p-${who}`, channelId: fx.channel.id }),
    expect: { editor: 404, commenter: 404, viewer: 404, nonmember: 404, guest: 403 },
  },
  {
    route: 'POST /api/projects/import', params: () => ({}), mutates: true,
    body: fx => zipForm(fx.channel.id),
    expect: { editor: 404, commenter: 404, viewer: 404, nonmember: 404, guest: 403 },
  },
  { route: 'GET /api/projects/:projectId', params: fx => ({ projectId: fx.project.id }) },
  {
    // A compile setting: settings.compile.
    route: 'PATCH /api/projects/:projectId', params: fx => ({ projectId: fx.project.id }), body: () => ({ autoCompile: false }),
    expect: { commenter: 403, viewer: 403 },
  },
  {
    // An admin field: project.admin.
    route: 'PATCH /api/projects/:projectId', params: fx => ({ projectId: fx.project.id }), mutates: true,
    body: (_fx, who) => ({ name: `renamed by ${who}` }),
    expect: { editor: 403, commenter: 403, viewer: 403 },
  },
  {
    // Archived: compile settings are refused even to the owner …
    route: 'PATCH /api/projects/:projectId', params: fx => ({ projectId: fx.project.id }), archived: true,
    body: () => ({ autoCompile: false }),
    expect: { owner: 403, editor: 403, commenter: 403, viewer: 403, admin: 403 },
  },
  {
    // … but project.admin may still unarchive.
    route: 'PATCH /api/projects/:projectId', params: fx => ({ projectId: fx.project.id }), archived: true, mutates: true,
    body: () => ({ archived: false }),
    expect: { editor: 403, commenter: 403, viewer: 403 },
  },
  { route: 'DELETE /api/projects/:projectId', params: fx => ({ projectId: fx.project.id }), body: fx => ({ confirmName: fx.project.name }), mutates: true },
  {
    // Nothing to restore: the project is not deleted.
    route: 'POST /api/projects/:projectId/undelete', params: fx => ({ projectId: fx.project.id }),
    expect: { owner: 404, editor: 404, commenter: 404, viewer: 404, nonmember: 404, guest: 404, admin: 404 },
  },
  {
    // Deleted: the explicit owner and site admins restore; nobody else may even know it exists.
    route: 'POST /api/projects/:projectId/undelete', mutates: true,
    params: fx => {
      fx.server.deps.db.run(`UPDATE projects SET deleted_at = ? WHERE id = ?`, Date.now(), fx.project.id);
      fx.server.deps.access.invalidate({ projectId: fx.project.id });
      return { projectId: fx.project.id };
    },
    expect: { owner: 'ok', editor: 404, commenter: 404, viewer: 404, nonmember: 404, guest: 404, admin: 'ok' },
  },
  {
    route: 'PUT /api/projects/:projectId/members/:userId', mutates: true,
    params: fx => ({ projectId: fx.project.id, userId: fx.users.nonmember.id }), body: () => ({ role: 'viewer' }),
  },
  {
    // Removing the viewer: members.manage — or the viewer leaving on their own.
    route: 'DELETE /api/projects/:projectId/members/:userId', mutates: true,
    params: fx => ({ projectId: fx.project.id, userId: fx.users.viewer.id }),
    expect: { owner: 'ok', editor: 403, commenter: 403, viewer: 'ok', nonmember: 404, guest: 404, admin: 'ok' },
  },
  {
    route: 'POST /api/projects/:projectId/transfer', mutates: true,
    params: fx => ({ projectId: fx.project.id }), body: fx => ({ userId: fx.users.editor.id }),
  },
  {
    route: 'POST /api/projects/:projectId/files', mutates: true,
    params: fx => ({ projectId: fx.project.id }), body: (_fx, who) => ({ path: `notes-${who}.tex`, kind: 'text', text: 'x' }),
  },
  {
    route: 'POST /api/projects/:projectId/files', archived: true,
    params: fx => ({ projectId: fx.project.id }), body: (_fx, who) => ({ path: `notes-${who}.tex`, kind: 'text' }),
  },
  {
    route: 'POST /api/projects/:projectId/upload', mutates: true,
    params: fx => ({ projectId: fx.project.id }), body: (_fx, who) => uploadForm(`img-${who}.png`),
  },
  {
    route: 'PATCH /api/files/:fileId', mutates: true,
    params: fx => ({ fileId: refsBib(fx) }), body: (_fx, who) => ({ path: `bib/refs-${who}.bib` }),
  },
  { route: 'DELETE /api/files/:fileId', mutates: true, params: fx => ({ fileId: refsBib(fx) }) },
  { route: 'GET /api/projects/:projectId/search', params: fx => ({ projectId: fx.project.id }), body: () => ({ q: 'Hello' }) },
  {
    // The permission comes first; past it, a missing attachment is 404.
    route: 'POST /api/projects/:projectId/files/from-attachment',
    params: fx => ({ projectId: fx.project.id }), body: () => ({ attachmentId: 999_999, path: 'a.png' }),
    expect: { owner: 404, editor: 404, admin: 404 },
  },
];

describeProjectRoutes('WP3 project routes', cases, serverOpts());

describe('route coverage', () => {
  test('every WP3 JSON route is in the table', async () => {
    const s = await startTestServer(serverOpts());
    try {
      const covered = cases.map(c => c.route);
      const mine = uncoveredRoutes(s, covered, '/api/projects').concat(uncoveredRoutes(s, covered, '/api/files'))
        // Owned by other WPs (compile WP4, history WP6, comments WP8, quotes WP2).
        .filter(r => !/\/(compile|builds|history|threads|quotes)\b/.test(r));
      expect(mine).toEqual([]);
    } finally {
      await s.close();
    }
  });
});
