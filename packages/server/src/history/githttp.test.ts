// git over HTTPS (§4.4 #88, §7.6) with the real git client against a real core: clone, pull and push with a
// personal access token, the push merged into the live Y documents (also when someone typed in the browser
// since the pull), and every way a push or a fetch is refused.

import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startTestServer, waitFor, type TestServer, type TestUser } from '../testing/server.ts';
import { tokenFromAuthorization } from './githttp.ts';

const MAIN = '\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nFirst line.\n\nSecond line.\n\\end{document}\n';

let s: TestServer;
let work: string;

beforeAll(async () => {
  s = await startTestServer({ settings: { history: { idleSnapshotMs: 60_000 } } });
  work = mkdtempSync(join(tmpdir(), 'labtex-git-'));
});
afterAll(async () => {
  await s?.close();
  rmSync(work, { recursive: true, force: true });
});

interface GitResult { code: number; stdout: string; stderr: string }

/** The git client, isolated from the machine's configuration. */
function git(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise(resolve => {
    execFile('git', ['-c', 'user.name=Tester', '-c', 'user.email=t@example.org', '-c', 'init.defaultBranch=main', ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: work, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      timeout: 30_000,
    }, (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }));
  });
}

async function token(u: TestUser, scopes: Array<'git:read' | 'git:write' | 'mcp'>): Promise<string> {
  return (await u.api('POST /api/me/tokens', {}, { name: `t${Math.random()}`, scopes })).secret;
}

function remote(projectId: number, secret: string | null): string {
  const url = new URL(`${s.url}/git/${projectId}.git`);
  if (secret !== null) {
    url.username = 'anyone';
    url.password = secret;
  }
  return url.href;
}

let n = 0;
async function clone(projectId: number, secret: string | null): Promise<{ dir: string; r: GitResult }> {
  const dir = join(work, `c${n++}`);
  const r = await git(work, ['clone', '--quiet', remote(projectId, secret), dir]);
  return { dir, r };
}

async function commitAll(dir: string, msg: string): Promise<void> {
  expect((await git(dir, ['add', '-A'])).code).toBe(0);
  expect((await git(dir, ['commit', '--quiet', '-m', msg])).code).toBe(0);
}

async function paper(owner: TestUser, files: Record<string, string | Uint8Array> = { 'main.tex': MAIN }) {
  const p = await s.createProject(owner, { files });
  return { p, fileId: p.files.find(f => f.path === 'main.tex')!.id };
}

describe('tokenFromAuthorization', () => {
  test('Basic password, Basic user name alone, Bearer; nothing else', () => {
    const b64 = (x: string) => Buffer.from(x).toString('base64');
    expect(tokenFromAuthorization(`Basic ${b64('kai:ltx_abc')}`)).toBe('ltx_abc');
    expect(tokenFromAuthorization(`Basic ${b64('ltx_abc:')}`)).toBe('ltx_abc');
    expect(tokenFromAuthorization('Bearer ltx_abc')).toBe('ltx_abc');
    expect(tokenFromAuthorization(undefined)).toBeNull();
    expect(tokenFromAuthorization('Digest x')).toBeNull();
  });
});

describe('git over HTTPS @integration', () => {
  test('clone has the paper; a push lands in the live document and in history as one push entry', async () => {
    const owner = await s.createUser();
    const { p, fileId } = await paper(owner, { 'main.tex': MAIN, 'refs.bib': '@misc{a, title={A}}\n' });
    const secret = await token(owner, ['git:write']);
    const { dir, r } = await clone(p.id, secret);
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(join(dir, 'main.tex'), 'utf8')).toBe(MAIN);

    writeFileSync(join(dir, 'main.tex'), MAIN.replace('First line.', 'First line, edited locally.'));
    writeFileSync(join(dir, 'figure.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    unlinkSync(join(dir, 'refs.bib'));
    await commitAll(dir, 'Local edits');
    writeFileSync(join(dir, 'notes.tex'), 'notes\n');
    await commitAll(dir, 'Add notes');
    const push = await git(dir, ['push', '--quiet', 'origin', 'main']);
    expect(push.code, push.stderr).toBe(0);

    expect(s.deps.docs.getText(fileId)).toBe(MAIN.replace('First line.', 'First line, edited locally.'));
    const snap = s.deps.docs.getProjectSnapshot(p.id);
    expect(snap.files.map(f => [f.path, f.kind])).toEqual([['figure.png', 'binary'], ['main.tex', 'text'], ['notes.tex', 'text']]);

    const hist = await owner.api('GET /api/projects/:projectId/history', { projectId: p.id }, {});
    const local = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(hist.commits[0]).toMatchObject({ sha: local, trigger: 'push', authorId: owner.id, message: 'Add notes（共 2 个提交）' });
    expect(hist.dirtySince).toBeNull();
    // The next snapshot builds on the pushed head: nothing changed since, so there is none.
    expect(await s.deps.history.snapshot(p.id, 'manual')).toBeNull();
  });

  test('a push merges with what was typed in the browser since the pull; the pull then brings the web edit', async () => {
    const owner = await s.createUser();
    const web = await s.createUser();
    const { p, fileId } = await paper(owner);
    s.addProjectMember(p.id, web, 'editor');
    const secret = await token(owner, ['git:write']);
    const { dir } = await clone(p.id, secret);

    const B = await s.connectDoc(web, `file:${fileId}`);
    const at = B.text.toString().indexOf('Second line.');
    B.text.insert(at + 'Second line.'.length, ' Typed on the web.');
    await waitFor(() => B.provider.unsyncedChanges === 0);

    writeFileSync(join(dir, 'main.tex'), MAIN.replace('First line.', 'First line, from git.'));
    await commitAll(dir, 'From git');
    const push = await git(dir, ['push', '--quiet', 'origin', 'main']);
    expect(push.code, push.stderr).toBe(0);

    const merged = MAIN.replace('First line.', 'First line, from git.').replace('Second line.', 'Second line. Typed on the web.');
    await waitFor(() => B.text.toString() === merged, 5000, 'merged text in the browser');
    expect(s.deps.docs.getText(fileId)).toBe(merged);
    // The web edit is not in the pushed commit: still to be snapshotted, and a pull snapshots it first.
    expect((await owner.api('GET /api/projects/:projectId/history', { projectId: p.id }, {})).dirtySince).not.toBeNull();
    const pull = await git(dir, ['pull', '--quiet', '--ff-only']);
    expect(pull.code, pull.stderr).toBe(0);
    expect(readFileSync(join(dir, 'main.tex'), 'utf8')).toBe(merged);
    const latest = (await owner.api('GET /api/projects/:projectId/history', { projectId: p.id }, {})).commits[0]!;
    expect(latest).toMatchObject({ trigger: 'pull', authorId: web.id });
    B.destroy();
  });

  test('the same lines changed on both sides refuse the push, untouched; after a pull and a merge it goes through', async () => {
    const owner = await s.createUser();
    const { p, fileId } = await paper(owner);
    const secret = await token(owner, ['git:write']);
    const { dir } = await clone(p.id, secret);

    await s.deps.docs.replaceText(fileId, MAIN.replace('First line.', 'First line (web).'), { userId: owner.id, reason: 'edit' });
    writeFileSync(join(dir, 'main.tex'), MAIN.replace('First line.', 'First line (git).'));
    await commitAll(dir, 'Clash');
    const push = await git(dir, ['push', 'origin', 'main']);
    expect(push.code).not.toBe(0);
    expect(push.stderr).toContain('main.tex');
    expect(push.stderr).toContain('git pull');
    expect(s.deps.docs.getText(fileId)).toBe(MAIN.replace('First line.', 'First line (web).'));

    // pull: the web edit arrives as a commit; the local merge conflicts like any git merge, then resolves.
    const pull = await git(dir, ['pull', '--no-rebase', '--no-edit']);
    expect(pull.code).not.toBe(0);
    writeFileSync(join(dir, 'main.tex'), MAIN.replace('First line.', 'First line (both).'));
    await commitAll(dir, 'Resolve');
    const again = await git(dir, ['push', '--quiet', 'origin', 'main']);
    expect(again.code, again.stderr).toBe(0);
    expect(s.deps.docs.getText(fileId)).toBe(MAIN.replace('First line.', 'First line (both).'));
  });

  test('a stale push (the web saved a version since the pull) is rejected by git; pull first', async () => {
    const owner = await s.createUser();
    const { p, fileId } = await paper(owner);
    const secret = await token(owner, ['git:write']);
    const { dir } = await clone(p.id, secret);
    await s.deps.docs.replaceText(fileId, `${MAIN}% web\n`, { userId: owner.id, reason: 'edit' });
    await s.deps.history.snapshot(p.id, 'manual');
    writeFileSync(join(dir, 'other.tex'), 'other\n');
    await commitAll(dir, 'Other');
    const push = await git(dir, ['push', 'origin', 'main']);
    expect(push.code).not.toBe(0);
    expect(push.stderr).toMatch(/fetch first|non-fast-forward|rejected/);
  });

  test('a rename keeps the file (and its id); the main file cannot be deleted; symlinks and other branches are refused', async () => {
    const owner = await s.createUser();
    const { p, fileId } = await paper(owner, { 'main.tex': MAIN, 'intro.tex': 'Intro text.\n' });
    const secret = await token(owner, ['git:write']);
    const { dir } = await clone(p.id, secret);
    const introId = p.files.find(f => f.path === 'intro.tex')!.id;

    renameSync(join(dir, 'intro.tex'), join(dir, 'introduction.tex'));
    await commitAll(dir, 'Rename');
    expect((await git(dir, ['push', '--quiet', 'origin', 'main'])).code).toBe(0);
    expect(s.deps.docs.getProjectSnapshot(p.id).files.find(f => f.path === 'introduction.tex')?.fileId).toBe(introId);

    unlinkSync(join(dir, 'main.tex'));
    await commitAll(dir, 'No main');
    const noMain = await git(dir, ['push', 'origin', 'main']);
    expect(noMain.code).not.toBe(0);
    expect(noMain.stderr).toContain('主文件');
    expect(s.deps.docs.getText(fileId)).toBe(MAIN);
    expect((await git(dir, ['reset', '--quiet', '--hard', 'HEAD~1'])).code).toBe(0);

    symlinkSync('main.tex', join(dir, 'link.tex'));
    await commitAll(dir, 'Symlink');
    const link = await git(dir, ['push', 'origin', 'main']);
    expect(link.code).not.toBe(0);
    expect(link.stderr).toContain('符号链接');
    expect((await git(dir, ['reset', '--quiet', '--hard', 'HEAD~1'])).code).toBe(0);

    const branch = await git(dir, ['push', 'origin', 'main:feature']);
    expect(branch.code).not.toBe(0);
    expect(branch.stderr).toContain('main 分支');
  });

  test('who may do what: no token, a wrong token, a read-only token, a viewer, a stranger', async () => {
    const owner = await s.createUser();
    const viewer = await s.createUser();
    const stranger = await s.createUser();
    const { p } = await paper(owner);
    s.addProjectMember(p.id, viewer, 'viewer');

    expect((await clone(p.id, null)).r.code).not.toBe(0);
    const wrong = await clone(p.id, `ltx_${'x'.repeat(43)}`);
    expect(wrong.r.code).not.toBe(0);

    const readOnly = await token(owner, ['git:read']);
    const ro = await clone(p.id, readOnly);
    expect(ro.r.code, ro.r.stderr).toBe(0);
    writeFileSync(join(ro.dir, 'x.tex'), 'x\n');
    await commitAll(ro.dir, 'x');
    const roPush = await git(ro.dir, ['push', 'origin', 'main']);
    expect(roPush.code).not.toBe(0);

    const mcpOnly = await clone(p.id, await token(owner, ['mcp']));
    expect(mcpOnly.r.code).not.toBe(0);

    const v = await clone(p.id, await token(viewer, ['git:write']));
    expect(v.r.code, v.r.stderr).toBe(0);
    writeFileSync(join(v.dir, 'y.tex'), 'y\n');
    await commitAll(v.dir, 'y');
    expect((await git(v.dir, ['push', 'origin', 'main'])).code).not.toBe(0);

    const x = await clone(p.id, await token(stranger, ['git:write']));
    expect(x.r.code).not.toBe(0);
    expect(x.r.stderr).toMatch(/not found|404/i);
  });

  test('only the smart protocol: dumb paths and other methods are 404', async () => {
    const owner = await s.createUser();
    const { p } = await paper(owner);
    const secret = await token(owner, ['git:read']);
    const auth = { Authorization: `Basic ${Buffer.from(`x:${secret}`).toString('base64')}` };
    expect((await fetch(`${s.url}/git/${p.id}.git/HEAD`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${s.url}/git/${p.id}.git/objects/info/packs`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${s.url}/git/${p.id}.git/info/refs`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${s.url}/git/${p.id}.git/info/refs?service=git-upload-pack`)).status).toBe(401);
    const ok = await fetch(`${s.url}/git/${p.id}.git/info/refs?service=git-upload-pack`, { headers: auth });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Content-Type')).toBe('application/x-git-upload-pack-advertisement');
  });
});
