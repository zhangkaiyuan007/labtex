// The history endpoints over real HTTP (startTestServer), with the real history module and WP0's fakes
// for everything else (ARCH §4.4 #78–84, #88, #100; §9.2 permission table; §9.5 #13 first half).

import type { ProjectAction } from '@labtex/shared';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { expectedProjectOutcome, PROJECT_IDENTITIES, projectFixture, type ProjectFixture, type ProjectIdentity } from '../testing/permissions.ts';
import { fakeServices, type FakeServices } from '../testing/fakes.ts';
import { startTestServer, waitFor, type TestServer, type TestUser } from '../testing/server.ts';
import { registeredRoutes } from '../http/route.ts';
import type { ServiceOverrides } from '../main.ts';

const MAIN = '\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nHello.\n\\end{document}\n';

let s: TestServer;
let f: FakeServices & { overrides: ServiceOverrides };

beforeAll(async () => {
  f = fakeServices();
  const { history: _fake, ...overrides } = f.overrides;   // the real history module, fakes for the rest
  s = await startTestServer({ overrides, settings: { history: { idleSnapshotMs: 200 } } });
});

afterAll(async () => {
  await s?.close();
});

/** A project with files in the fake DocService and one snapshot. */
async function seeded(fx: ProjectFixture): Promise<{ sha: string; projectId: number }> {
  const projectId = fx.project.id;
  f.projects.add({ id: projectId, name: fx.project.name, channelId: fx.channel.id }, { topicId: fx.project.topicId });
  if (f.docs.fileId(projectId, 'main.tex') === null) {
    f.docs.seed(projectId, { 'main.tex': MAIN, 'figs/a b.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) });
  }
  const c = await s.deps.history.snapshot(projectId, 'import', { by: fx.users.owner.id });
  const sha = c?.sha ?? (await s.deps.history.ensureSnapshot(projectId))!;
  return { sha, projectId };
}

function get(u: TestUser, path: string): Promise<Response> {
  return u.fetch(path);
}

function send(u: TestUser, method: string, path: string, body: unknown): Promise<Response> {
  return u.fetch(path, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
}

describe('permissions (§4.3 matrix, every history endpoint)', () => {
  type Case = { name: string; action: ProjectAction; call(u: TestUser, p: number, sha: string): Promise<Response> };
  const cases: Case[] = [
    { name: '#78 list', action: 'project.read', call: (u, p) => get(u, `/api/projects/${p}/history`) },
    { name: '#79 diff', action: 'project.read', call: (u, p, sha) => get(u, `/api/projects/${p}/history/diff?from=${sha}&to=HEAD`) },
    { name: '#80 tree', action: 'project.read', call: (u, p, sha) => get(u, `/api/projects/${p}/history/tree?sha=${sha}`) },
    { name: 'commit by sha', action: 'project.read', call: (u, p, sha) => get(u, `/api/projects/${p}/history/commits/${sha}`) },
    { name: '#81 file', action: 'project.read', call: (u, p, sha) => get(u, `/api/projects/${p}/history/file?sha=${sha}&path=main.tex`) },
    { name: '#100 zip', action: 'project.read', call: (u, p, sha) => get(u, `/api/projects/${p}/history/zip?sha=${sha}`) },
    { name: '#82 snapshot', action: 'history.write', call: (u, p) => send(u, 'POST', `/api/projects/${p}/history/snapshot`, {}) },
    { name: '#83 restore', action: 'history.write', call: (u, p, sha) => send(u, 'POST', `/api/projects/${p}/history/restore`, { sha }) },
    { name: '#84 label', action: 'history.write', call: (u, p, sha) => send(u, 'PUT', `/api/projects/${p}/history/labels/${sha}`, { label: 'v1' }) },
  ];

  for (const archived of [false, true]) {
    test(`${archived ? 'archived' : 'active'} project`, async () => {
      const fx = await projectFixture(s, { archived });
      const { sha, projectId } = await seeded(fx);
      const mismatches: string[] = [];
      for (const c of cases) {
        for (const who of PROJECT_IDENTITIES) {
          const res = await c.call(fx.users[who as ProjectIdentity], projectId, sha);
          const expected = expectedProjectOutcome(s, who, c.action, archived);
          const got = res.status >= 200 && res.status < 300 ? 'ok' : res.status;
          if (got !== expected) mismatches.push(`${c.name} as ${who}: expected ${expected}, got ${res.status} ${(await res.text()).slice(0, 120)}`);
          else await res.body?.cancel();
        }
      }
      expect(mismatches).toEqual([]);
    });
  }

  test('every JSON history route is registered with route()', () => {
    const keys = registeredRoutes(s.core.app).map(r => r.key).filter(k => k.includes('/history'));
    expect(keys.sort()).toEqual([
      'GET /api/projects/:projectId/history', 'GET /api/projects/:projectId/history/commits/:sha',
      'GET /api/projects/:projectId/history/diff', 'GET /api/projects/:projectId/history/tree',
      'POST /api/projects/:projectId/history/restore', 'POST /api/projects/:projectId/history/snapshot',
      'PUT /api/projects/:projectId/history/labels/:sha',
    ]);
  });

  test('signed out → 401; a malformed project id → 404', async () => {
    expect((await fetch(`${s.url}/api/projects/1/history/zip?sha=${'a'.repeat(40)}`)).status).toBe(401);
    const fx = await projectFixture(s);
    expect((await get(fx.users.owner, `/api/projects/0x1/history/zip?sha=${'a'.repeat(40)}`)).status).toBe(404);
  });
});

describe('sha validation: anything but a 40-hex sha of this project is a 404', () => {
  let fx: ProjectFixture;
  let sha: string;
  let p: number;
  beforeAll(async () => {
    fx = await projectFixture(s);
    ({ sha, projectId: p } = await seeded(fx));
  });

  const BAD = ['-p', '--output=/tmp/x', 'A'.repeat(40), 'a'.repeat(39), `${'a'.repeat(40)}x`, 'HEAD~1', 'main', '', 'f'.repeat(40)];

  test.each(BAD)('%j', async bad => {
    const owner = fx.users.owner;
    const q = encodeURIComponent(bad);
    const statuses = [
      (await get(owner, `/api/projects/${p}/history/diff?from=${q}&to=HEAD`)).status,
      (await get(owner, `/api/projects/${p}/history/diff?from=${sha}&to=${q}`)).status,
      (await get(owner, `/api/projects/${p}/history/tree?sha=${q}`)).status,
      (await get(owner, `/api/projects/${p}/history/commits/${q}`)).status,
      (await get(owner, `/api/projects/${p}/history/file?sha=${q}&path=main.tex`)).status,
      (await get(owner, `/api/projects/${p}/history/zip?sha=${q}`)).status,
      (await send(owner, 'POST', `/api/projects/${p}/history/restore`, { sha: bad })).status,
      (await send(owner, 'PUT', `/api/projects/${p}/history/labels/${q}`, { label: 'x' })).status,
    ];
    expect(statuses).toEqual(statuses.map(() => 404));
  });

  test("a sha of another project is a 404 too", async () => {
    const other = await projectFixture(s);
    const { sha: theirs } = await seeded(other);
    expect((await get(fx.users.owner, `/api/projects/${p}/history/tree?sha=${theirs}`)).status).toBe(404);
    expect((await get(fx.users.owner, `/api/projects/${p}/history/commits/${theirs}`)).status).toBe(404);
    // A very long one is a 404 as well, not a 422 (API_SCHEMAS only bounds a body sha; 64 characters is plenty).
    expect((await send(fx.users.owner, 'POST', `/api/projects/${p}/history/restore`, { sha: 'a'.repeat(64) })).status).toBe(404);
    expect((await send(fx.users.owner, 'POST', `/api/projects/${p}/history/restore`, { sha: 'a'.repeat(65) })).status).toBe(422);
  });

  test('a path outside the version, or not a valid path, is a 404', async () => {
    for (const path of ['nope.tex', '../etc/passwd', '.', 'a//b', '%0Amain.tex']) {
      expect((await get(fx.users.owner, `/api/projects/${p}/history/file?sha=${sha}&path=${path}`)).status).toBe(404);
    }
  });
});

describe('content', () => {
  let fx: ProjectFixture;
  let sha: string;
  let p: number;
  beforeAll(async () => {
    fx = await projectFixture(s);
    ({ sha, projectId: p } = await seeded(fx));
  });

  test('a commit by sha is the same CommitView as in the list, parent included (a deep link in one round trip)', async () => {
    const own = await projectFixture(s);            // its own project: the other tests here count snapshots
    const { sha: first, projectId } = await seeded(own);
    await s.deps.docs.replaceText(f.docs.fileId(projectId, 'main.tex')!, `${MAIN}% more\n`, { userId: own.users.owner.id, reason: 'edit' });
    const second = (await s.deps.history.snapshot(projectId, 'manual', { by: own.users.owner.id }))!;
    const listed = await own.users.viewer.api('GET /api/projects/:projectId/history', { projectId }, {});
    expect(listed.commits.map(c => c.sha)).toEqual([second.sha, first]);
    for (const c of listed.commits) {
      expect(await own.users.viewer.api('GET /api/projects/:projectId/history/commits/:sha', { projectId, sha: c.sha })).toEqual({ commit: c });
    }
    expect(listed.commits[0]!.parentSha).toBe(first);
  });

  test('#81 serves the file as a sandboxed attachment, with ETag and Range', async () => {
    const res = await get(fx.users.viewer, `/api/projects/${p}/history/file?sha=${sha}&path=main.tex`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(MAIN);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="main.tex"/);
    expect(res.headers.get('content-security-policy')).toBe('sandbox');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const etag = res.headers.get('etag')!;
    expect((await get(fx.users.viewer, `/api/projects/${p}/history/file?sha=${sha}&path=main.tex`)).headers.get('etag')).toBe(etag);
    const ranged = await fx.users.viewer.fetch(`/api/projects/${p}/history/file?sha=${sha}&path=main.tex`, { headers: { Range: 'bytes=0-3' } });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe(MAIN.slice(0, 4));
    const png = await get(fx.users.viewer, `/api/projects/${p}/history/file?sha=${sha}&path=${encodeURIComponent('figs/a b.png')}`);
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await png.arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  });

  test('#100 streams a zip named <project>-<sha7>.zip', async () => {
    const res = await get(fx.users.viewer, `/api/projects/${p}/history/zip?sha=${sha}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toContain(`${sha.slice(0, 7)}.zip`);
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(files).filter(n => !n.endsWith('/')).sort()).toEqual(['figs/a b.png', 'main.tex']);
    expect(new TextDecoder().decode(files['main.tex'])).toBe(MAIN);
  });

  test('#100: a weak ETag answers a repeated download with 304; no Range', async () => {
    const res = await get(fx.users.viewer, `/api/projects/${p}/history/zip?sha=${sha}`);
    const etag = res.headers.get('etag')!;
    expect(etag).toBe(`W/"zip1-${sha}"`);
    expect(res.headers.get('accept-ranges')).toBe('none');
    await res.arrayBuffer();
    for (const inm of [etag, `"zip1-${sha}"`, `"other", ${etag}`, '*']) {
      const again = await fx.users.viewer.fetch(`/api/projects/${p}/history/zip?sha=${sha}`, { headers: { 'If-None-Match': inm } });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe('');
    }
    const other = await fx.users.viewer.fetch(`/api/projects/${p}/history/zip?sha=${sha}`, { headers: { 'If-None-Match': 'W/"zip0-x"' } });
    expect(other.status).toBe(200);
    await other.arrayBuffer();
    const ranged = await fx.users.viewer.fetch(`/api/projects/${p}/history/zip?sha=${sha}`, { headers: { Range: 'bytes=0-3' } });
    expect(ranged.status).toBe(200);
    expect(unzipSync(new Uint8Array(await ranged.arrayBuffer()))['main.tex']).toBeDefined();
  });

  test('#100: the snapshot\'s own .gitattributes cannot drop files from the zip or expand commit data into it', async () => {
    const gx = await projectFixture(s);
    const projectId = gx.project.id;
    f.projects.add({ id: projectId, name: gx.project.name, channelId: gx.channel.id }, { topicId: gx.project.topicId });
    const files = {
      'main.tex': MAIN,
      'secret.tex': 'keep me\n',
      'leak.bib': 'author=$Format:%an <%ae>%n%b$\n',
      'n.txt': 'a\nb\n',
      '.gitattributes': 'secret.tex export-ignore\n*.bib export-subst\n*.txt text eol=crlf\n',
    };
    f.docs.seed(projectId, files);
    s.deps.db.run(`UPDATE users SET email = 'owner.private@example.org' WHERE id = ?`, gx.users.owner.id);
    f.docs.edit(f.docs.fileId(projectId, 'main.tex')!, `${MAIN}% owner\n`, gx.users.owner.id);
    const c = (await s.deps.history.snapshot(projectId, 'manual', { by: gx.users.owner.id }))!;
    expect(c.authorId).toBe(gx.users.owner.id);

    const res = await get(gx.users.viewer, `/api/projects/${projectId}/history/zip?sha=${c.sha}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const zip = unzipSync(bytes);
    expect(Object.keys(zip).sort()).toEqual(['.gitattributes', 'leak.bib', 'main.tex', 'n.txt', 'secret.tex']);
    const text = (name: string) => new TextDecoder().decode(zip[name]);
    expect(text('leak.bib')).toBe(files['leak.bib']);
    expect(text('n.txt')).toBe(files['n.txt']);
    expect(text('secret.tex')).toBe(files['secret.tex']);
    expect(Buffer.from(bytes).includes('owner.private@example.org')).toBe(false);
  });

  test('#80 tree, #78 list with dirtySince, #79 diff by path', async () => {
    const owner = fx.users.owner;
    const tree = await owner.api('GET /api/projects/:projectId/history/tree', { projectId: p }, { sha });
    expect(tree.entries).toEqual([{ path: 'figs/a b.png', kind: 'binary', size: 7 }, { path: 'main.tex', kind: 'text', size: MAIN.length }]);

    f.docs.edit(f.docs.fileId(p, 'main.tex')!, MAIN.replace('Hello.', 'Hello again.'), owner.id);
    const listed = await owner.api('GET /api/projects/:projectId/history', { projectId: p }, {});
    expect(listed.dirtySince).not.toBeNull();
    expect(listed.commits.map(c => c.sha)).toEqual([sha]);

    const made = await owner.api('POST /api/projects/:projectId/history/snapshot', { projectId: p }, { label: '改了问候' });
    expect(made.commit).toMatchObject({ trigger: 'manual', label: '改了问候', authorId: owner.id, sections: ['1 Intro'] });
    const diff = await owner.api('GET /api/projects/:projectId/history/diff', { projectId: p }, { from: sha, to: 'HEAD', path: 'main.tex' });
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]!.hunks[0]!.lines.filter(l => l.t !== ' ')).toEqual([{ t: '-', s: 'Hello.' }, { t: '+', s: 'Hello again.' }]);
    const after = await owner.api('GET /api/projects/:projectId/history', { projectId: p }, { limit: 1 });
    expect(after).toMatchObject({ hasMore: true, dirtySince: null });
    const labeled = await owner.api('GET /api/projects/:projectId/history', { projectId: p }, { labeled: '1' });
    expect(labeled.commits.map(c => c.label)).toEqual(['改了问候']);
  });

  test('#84 label and #83 restore post their system messages to the paper topic', async () => {
    const editor = fx.users.editor;
    await editor.api('PUT /api/projects/:projectId/history/labels/:sha', { projectId: p, sha }, { label: '投稿版' });
    expect(f.channels.callsOf('postSystem').at(-1)).toEqual([fx.project.topicId,
      { type: 'version_labeled', projectId: p, sha, label: '投稿版', by: editor.id }, undefined]);

    const r = await editor.api('POST /api/projects/:projectId/history/restore', { projectId: p }, { sha, paths: ['main.tex'] });
    expect(r.restored).toEqual(['main.tex']);
    expect(f.docs.getText(f.docs.fileId(p, 'main.tex')!)).toBe(MAIN);
    expect(f.channels.callsOf('postSystem').at(-1)).toEqual([fx.project.topicId,
      { type: 'history_restored', projectId: p, sha, paths: ['main.tex'], by: editor.id }, undefined]);
  });
});

describe('live behaviour', () => {
  test('history.commit reaches project members over SSE', async () => {
    const fx = await projectFixture(s);
    const { projectId } = await seeded(fx);
    const stream = await s.events(fx.users.viewer);
    await stream.next('hello');
    f.docs.edit(f.docs.fileId(projectId, 'main.tex')!, `${MAIN}% more\n`, fx.users.editor.id);
    await fx.users.editor.api('POST /api/projects/:projectId/history/snapshot', { projectId }, {});
    const ev = await stream.next('history.commit');
    expect(ev).toMatchObject({ projectId, commit: { trigger: 'manual', authorId: fx.users.editor.id } });
    stream.close();
  });

  test('§9.5 #13: an idle snapshot (idleSnapshotMs = 200) credits the person who typed', async () => {
    const fx = await projectFixture(s);
    const { projectId, sha } = await seeded(fx);
    const main = f.docs.fileId(projectId, 'main.tex')!;
    f.docs.edit(main, `${MAIN}${'x'.repeat(40)}`, fx.users.editor.id);
    f.docs.edit(main, `${MAIN}${'x'.repeat(40)}y`, fx.users.owner.id);
    await waitFor(async () => {
      const r = await fx.users.viewer.api('GET /api/projects/:projectId/history', { projectId }, {});
      return r.commits[0]?.sha !== sha;
    }, 5000, 'idle snapshot');
    const [c] = (await fx.users.viewer.api('GET /api/projects/:projectId/history', { projectId }, {})).commits;
    expect(c).toMatchObject({ trigger: 'idle', authorId: fx.users.editor.id, coauthorIds: [fx.users.owner.id] });
  });

  test('#88 git over HTTPS asks for a token (githttp.test.ts covers the protocol)', async () => {
    const r = await fetch(`${s.url}/git/1.git/info/refs?service=git-upload-pack`);
    expect(r.status).toBe(401);
    expect(r.headers.get('WWW-Authenticate')).toContain('Basic');
    // The wrong method for a part of the protocol, and paths outside it, are not served.
    expect((await fetch(`${s.url}/git/1.git/info/refs?service=git-upload-pack`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${s.url}/git/1.git/HEAD`)).status).toBe(404);
  });
});
