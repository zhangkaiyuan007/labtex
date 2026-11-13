// MCP (§7.7): the protocol (initialize, tools/list, tools/call, notifications, errors), authentication, and the tools
// against a real core — an edit lands in a co-author's open Y document, collisions with someone typing are refused,
// permissions follow the owner's role, comments and the paper's discussion, the history's "AI" mark.

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { anchorIn } from '../comments/test-support.ts';
import { startTestServer, waitFor, type TestServer, type TestUser } from '../testing/server.ts';
import { agentName } from './index.ts';

const MAIN = '\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nFirst line.\n\n\\section{Method}\nSecond line.\n\\end{document}\n';

let s: TestServer;
beforeAll(async () => {
  s = await startTestServer({ settings: { history: { idleSnapshotMs: 60_000 } } });
});
afterAll(async () => {
  await s?.close();
});

async function token(u: TestUser, scopes: Array<'git:read' | 'git:write' | 'mcp'> = ['mcp']): Promise<string> {
  return (await u.api('POST /api/me/tokens', {}, { name: 'mcp', scopes })).secret;
}

let rpcId = 0;
async function rpc(secret: string | null, method: string, params?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(`${s.url}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'User-Agent': 'claude-code/9.9',
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, ...(params === undefined ? {} : { params }) }),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

async function call(secret: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const r = await rpc(secret, 'tools/call', { name, arguments: args });
  expect(r.status).toBe(200);
  return { text: r.body.result.content[0].text, isError: r.body.result.isError === true };
}

async function paper(owner: TestUser) {
  const p = await s.createProject(owner, { files: { 'main.tex': MAIN, 'refs.bib': '@misc{a, title={A}}\n' } });
  return { p, mainId: p.files.find(f => f.path === 'main.tex')!.id };
}

describe('MCP protocol', () => {
  test('initialize, notifications, ping, tools/list; unknown methods and bad JSON', async () => {
    const u = await s.createUser();
    const secret = await token(u);
    const init = await rpc(secret, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(init.status).toBe(200);
    expect(init.body.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'labtex' } });
    expect(init.body.result.instructions).toContain('list_papers');
    // A version we do not know and that is older: our newest. A newer one: the client's own.
    expect((await rpc(secret, 'initialize', { protocolVersion: '2023-01-01' })).body.result.protocolVersion).toBe('2025-11-25');
    expect((await rpc(secret, 'initialize', { protocolVersion: '2099-01-01' })).body.result.protocolVersion).toBe('2099-01-01');

    const note = await fetch(`${s.url}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(note.status).toBe(202);
    expect((await rpc(secret, 'ping')).body.result).toEqual({});

    const list = await rpc(secret, 'tools/list');
    const tools = list.body.result.tools as Array<{ name: string; inputSchema: { type: string; properties: Record<string, unknown> } }>;
    expect(tools.map(t => t.name)).toEqual([
      'list_papers', 'get_paper', 'read_file', 'search', 'edit_file', 'write_file', 'move_file', 'delete_file', 'compile', 'get_compile_log',
      'get_pdf_link', 'list_comments', 'reply_comment', 'resolve_comment', 'read_discussion', 'post_message',
    ]);
    const edit = tools.find(t => t.name === 'edit_file')!;
    expect(edit.inputSchema.type).toBe('object');
    expect(Object.keys(edit.inputSchema.properties)).toEqual(['paper_id', 'path', 'old_string', 'new_string', 'replace_all']);

    expect((await rpc(secret, 'resources/list')).body.error.code).toBe(-32601);
    const bad = await fetch(`${s.url}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` }, body: '{not json' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: number } }).error.code).toBe(-32700);
    expect((await fetch(`${s.url}/mcp`, { headers: { Authorization: `Bearer ${secret}` } })).status).toBe(405);
  });

  test('authentication: none, wrong, revoked, or without the mcp scope; OAuth discovery is a 404', async () => {
    const u = await s.createUser();
    expect((await rpc(null, 'ping')).status).toBe(401);
    expect((await rpc(`ltx_${'q'.repeat(43)}`, 'ping')).status).toBe(401);
    expect((await rpc(await token(u, ['git:write']), 'ping')).status).toBe(403);
    const secret = await token(u);
    const id = (await u.api('GET /api/me/tokens', {})).tokens.find(t => t.scopes.includes('mcp'))!.id;
    await u.api('DELETE /api/me/tokens/:tokenId', { tokenId: id });
    expect((await rpc(secret, 'ping')).status).toBe(401);
    const disc = await fetch(`${s.url}/.well-known/oauth-protected-resource/mcp`);
    expect(disc.status).toBe(404);
    expect(disc.headers.get('Content-Type')).toContain('application/json');
  });

  test('agent names from the User-Agent', () => {
    expect(agentName('claude-code/2.1.3 (external, cli)')).toBe('Claude Code');
    expect(agentName('codex_cli_rs/0.162.1 (Linux)')).toBe('Codex');
    expect(agentName(undefined)).toBe('AI 助手');
  });
});

describe('MCP tools @integration', () => {
  test('list, overview, read, search', async () => {
    const owner = await s.createUser();
    const other = await s.createUser();
    const { p } = await paper(owner);
    await s.createProject(other, { name: 'Not mine' });
    const secret = await token(owner);

    const list = await call(secret, 'list_papers', {});
    expect(list.text).toContain(`paper_id=${p.id}`);
    expect(list.text).not.toContain('Not mine');
    const overview = await call(secret, 'get_paper', { paper_id: p.id });
    expect(overview.text).toContain('Main file: main.tex');
    expect(overview.text).toContain('- refs.bib');
    expect(overview.text).toContain(`/git/${p.id}.git`);

    const read = await call(secret, 'read_file', { paper_id: p.id, path: 'main.tex', offset: 3, limit: 2 });
    expect(read.text).toBe('main.tex — lines 3–4 of 9\n3\t\\section{Intro}\n4\tFirst line.');
    const hits = await call(secret, 'search', { paper_id: p.id, query: 'second LINE' });
    expect(hits.text).toContain('main.tex:7: Second line.');
    const missing = await call(secret, 'read_file', { paper_id: p.id, path: 'nope.tex' });
    expect(missing).toMatchObject({ isError: true });
    expect(missing.text).toContain('No file "nope.tex"');
  });

  test('edit_file lands live in an open editor; ambiguity and missing text are explained; someone typing there is respected', async () => {
    const owner = await s.createUser();
    const coauthor = await s.createUser({ displayName: 'Bob' });
    const { p, mainId } = await paper(owner);
    s.addProjectMember(p.id, coauthor, 'editor');
    const secret = await token(owner);
    const B = await s.connectDoc(coauthor, `file:${mainId}`);

    const ok = await call(secret, 'edit_file', { paper_id: p.id, path: 'main.tex', old_string: 'First line.', new_string: 'First line, by the agent.' });
    expect(ok.isError, ok.text).toBe(false);
    expect(ok.text).toContain('in "Intro"');
    await waitFor(() => B.text.toString().includes('First line, by the agent.'), 5000, 'the edit in the co-author\'s document');

    expect((await call(secret, 'edit_file', { paper_id: p.id, path: 'main.tex', old_string: 'line', new_string: 'LINE' })).text).toMatch(/occurs \d times/);
    expect((await call(secret, 'edit_file', { paper_id: p.id, path: 'main.tex', old_string: 'gone', new_string: 'x' })).text).toContain('not found');

    // Bob is typing on line 7 (presence: editing, this line, just now).
    const P = await s.connectDoc(coauthor, `presence:${p.id}`);
    const head = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(B.text, 0));
    P.awareness.setLocalState({
      v: 1, user: { id: coauthor.id, name: 'Bob', colorIndex: coauthor.colorIndex, color: '', colorLight: '' }, tabId: 'tab-bob',
      fileId: mainId, cursor: { fileId: mainId, head, line: 7 }, section: null, viewport: null, mode: 'editing', pdfOpen: false,
      following: null, followPaused: false, lastInputAt: Date.now(),
    });
    await waitFor(() => s.deps.presence.get(p.id).some(u => u.userId === coauthor.id && u.line === 7), 5000, 'Bob\'s presence');
    const busy = await call(secret, 'edit_file', { paper_id: p.id, path: 'main.tex', old_string: 'Second line.', new_string: 'Changed.' });
    expect(busy.isError).toBe(true);
    expect(busy.text).toContain('Bob is typing at line 7');
    // Far from Bob's line it goes through.
    expect((await call(secret, 'edit_file', { paper_id: p.id, path: 'main.tex', old_string: '\\section{Intro}', new_string: '\\section{Introduction}' })).isError).toBe(false);
    P.destroy();
    B.destroy();
  });

  test('write, move, delete; the main file stays; binary names go through git', async () => {
    const owner = await s.createUser();
    const { p } = await paper(owner);
    const secret = await token(owner);
    expect((await call(secret, 'write_file', { paper_id: p.id, path: 'sections/related.tex', content: 'Related work.\n' })).text).toBe('Created sections/related.tex.');
    expect((await call(secret, 'move_file', { paper_id: p.id, from: 'sections/related.tex', to: 'related.tex' })).isError).toBe(false);
    expect((await call(secret, 'write_file', { paper_id: p.id, path: 'related.tex', content: 'Related work, longer.\n' })).text).toBe('Replaced the content of related.tex.');
    expect((await call(secret, 'delete_file', { paper_id: p.id, path: 'related.tex' })).isError).toBe(false);
    expect((await call(secret, 'delete_file', { paper_id: p.id, path: 'main.tex' })).text).toContain('main file');
    expect((await call(secret, 'write_file', { paper_id: p.id, path: 'fig.png', content: 'x' })).text).toContain('git');
    expect(s.deps.docs.getProjectSnapshot(p.id).files.map(f => f.path)).toEqual(['main.tex', 'refs.bib']);
  });

  test('roles: a viewer reads but cannot edit; a stranger sees nothing', async () => {
    const owner = await s.createUser();
    const viewer = await s.createUser();
    const stranger = await s.createUser();
    const { p } = await paper(owner);
    s.addProjectMember(p.id, viewer, 'viewer');
    const v = await token(viewer);
    expect((await call(v, 'read_file', { paper_id: p.id, path: 'main.tex' })).isError).toBe(false);
    const edit = await call(v, 'edit_file', { paper_id: p.id, path: 'main.tex', old_string: 'First line.', new_string: 'x' });
    expect(edit).toMatchObject({ isError: true });
    expect(edit.text).toContain('viewer');
    const x = await call(await token(stranger), 'get_paper', { paper_id: p.id });
    expect(x.isError).toBe(true);
    expect(x.text).toContain('No paper');
  });

  test('comments: list, reply (marked), resolve; the discussion: read and post (marked)', async () => {
    const owner = await s.createUser();
    const advisor = await s.createUser({ displayName: 'Prof. Li' });
    const { p, mainId } = await paper(owner);
    s.addProjectMember(p.id, advisor, 'commenter');
    const D = await s.connectDoc(owner, `file:${mainId}`);
    const at = D.text.toString().indexOf('First line.');
    const thread = (await advisor.api('POST /api/projects/:projectId/threads', { projectId: p.id }, {
      fileId: mainId, ...anchorIn(D.doc, at, at + 'First line.'.length), quotedText: 'First line.', lineHint: 4,
      body: 'Too short — expand this.', clientNonce: 'n1',
    })).thread;
    D.destroy();
    const secret = await token(owner);

    const listed = await call(secret, 'list_comments', { paper_id: p.id });
    expect(listed.text).toContain(`thread_id=${thread.id} · main.tex:4 · open`);
    expect(listed.text).toContain('Prof. Li');
    expect(listed.text).toContain('Too short');
    expect((await call(secret, 'reply_comment', { paper_id: p.id, thread_id: thread.id, body: 'Expanded in §1.' })).isError).toBe(false);
    expect((await call(secret, 'resolve_comment', { paper_id: p.id, thread_id: thread.id })).text).toContain('resolved');
    const after = (await owner.api('GET /api/projects/:projectId/threads', { projectId: p.id }, { status: 'all' })).threads[0]!;
    expect(after.resolvedAt).not.toBeNull();
    expect(after.messages.at(-1)!.body).toBe('Expanded in §1.\n\n*（由 Claude Code 代写）*');

    expect((await call(secret, 'post_message', { paper_id: p.id, text: '已按李老师的意见扩写引言。' })).isError).toBe(false);
    const discussion = await call(secret, 'read_discussion', { paper_id: p.id });
    expect(discussion.text).toContain('已按李老师的意见扩写引言。');
    expect(discussion.text).toContain('由 Claude Code 代写');
  });

  test('compile waits for the full build and reports; the PDF link works without a token for a while', async () => {
    const owner = await s.createUser();
    const { p } = await paper(owner);
    const secret = await token(owner);
    const built = await call(secret, 'compile', { paper_id: p.id });
    expect(built.isError, built.text).toBe(false);
    expect(built.text).toMatch(/^Build (ok|errors)/);
    const link = await call(secret, 'get_pdf_link', { paper_id: p.id });
    expect(link.isError, link.text).toBe(false);
    const url = link.text.split('\n')[0]!;
    expect(url).toMatch(/\/mcp\/pdf\/[A-Za-z0-9_-]+\//);
    const pdf = await fetch(url.replace(new URL(url).origin, s.url));
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('Content-Type')).toBe('application/pdf');
    expect((await fetch(`${s.url}/mcp/pdf/nope/x.pdf`)).status).toBe(404);
    const log = await call(secret, 'get_compile_log', { paper_id: p.id, lines: 20 });
    expect(log.isError, log.text).toBe(false);
  });

  test('history marks snapshots that hold agent edits', async () => {
    const owner = await s.createUser();
    const { p, mainId } = await paper(owner);
    await s.deps.history.snapshot(p.id, 'manual');
    const secret = await token(owner);
    await call(secret, 'edit_file', { paper_id: p.id, path: 'main.tex', old_string: 'First line.', new_string: 'Agent line.' });
    const c1 = await s.deps.history.snapshot(p.id, 'manual');
    expect(c1).toMatchObject({ viaAgent: true, authorId: owner.id });
    await s.deps.docs.replaceText(mainId, `${s.deps.docs.getText(mainId)}% by hand\n`, { userId: owner.id, reason: 'edit' });
    expect(await s.deps.history.snapshot(p.id, 'manual')).toMatchObject({ viaAgent: false });
  });
});
