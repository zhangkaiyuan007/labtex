// MCP — let Claude Code, Codex and other MCP clients work on papers (ARCH §7.7, §4.4 #107–108).
//
//   POST /mcp                       the MCP endpoint (Streamable HTTP, stateless, JSON answers; protocol.ts)
//   GET|DELETE /mcp                 405: no server-sent stream, no sessions
//   GET /mcp/pdf/:id/:name          a PDF link handed out by get_pdf_link (links.ts)
//   GET /.well-known/oauth-*        404: tokens only, no OAuth (clients that probe for it get a clear answer)
//
// Authentication: `Authorization: Bearer <personal access token>` with the `mcp` scope (§7.6). Every tool then
// runs as the token's owner, with the owner's rights on each paper (tools.ts).

import { join } from 'node:path';
import { HttpError } from '@labtex/shared';
import type { Context } from 'hono';
import { VERSION } from '../config/version.ts';
import type { Deps } from '../contracts.ts';
import type { App, AppEnv } from '../http/app.ts';
import { clientIp } from '../http/client-ip.ts';
import { originAllowed } from '../http/middleware.ts';
import { sendFile } from '../http/range.ts';
import { readBodyCapped } from '../http/route.ts';
import { log } from '../log.ts';
import { PdfLinks } from './links.ts';
import { handleMcpBody, parseError, type ServerInfo } from './protocol.ts';
import { TOOLS, toolErrorText, type McpContext } from './tools.ts';

export const INSTRUCTIONS = [
  'labtex is a self-hosted, real-time collaborative LaTeX editor for research groups. You act for the user with exactly',
  'their rights. Co-authors may be editing the same paper in their browsers at this moment: your edits appear in their',
  'editors instantly, and theirs may change a file between your read and your edit.',
  '',
  '- Start with list_papers, then get_paper: it shows the files and who is editing which section. Leave sections other',
  '  people are editing alone; edit_file refuses lines someone is typing on.',
  '- Read before you edit; prefer edit_file with a small, unique old_string over rewriting whole files.',
  '- After changes, compile and fix the errors it reports.',
  '- Comments (list_comments) are the co-authors\' and advisors\' review notes; reply with reply_comment. Resolve a thread',
  '  only when its request has been carried out. The paper\'s discussion (read_discussion) holds requests and decisions.',
  '- For many files at once, figures and other binary files, use git: get_paper shows the clone command.',
  '- Write in the language of the paper and of the user (often Chinese for messages, English for papers).',
].join('\n');

/** Agent names for the marks on replies and messages, from the client's User-Agent. */
export function agentName(userAgent: string | undefined): string {
  if (!userAgent) return 'AI 助手';
  if (/claude/i.test(userAgent)) return 'Claude Code';
  if (/codex/i.test(userAgent)) return 'Codex';
  if (/cursor/i.test(userAgent)) return 'Cursor';
  if (/gemini/i.test(userAgent)) return 'Gemini CLI';
  return 'AI 助手';
}

/** A per-user sliding count, for the admin's compile and message limits (0 = unlimited). */
class Counter {
  readonly #hits = new Map<string, number[]>();
  hit(key: string, limit: number, windowMs: number): boolean {
    if (limit <= 0) return true;
    const now = Date.now();
    const times = (this.#hits.get(key) ?? []).filter(t => t > now - windowMs);
    if (times.length >= limit) {
      this.#hits.set(key, times);
      return false;
    }
    times.push(now);
    this.#hits.set(key, times);
    return true;
  }
}

/** Tool calls per user per minute, whatever they are (a runaway agent loop). */
const CALLS_PER_MIN = 300;

export function mcpRoutes(app: App, deps: Deps): void {
  const origin = new URL(deps.config.publicUrl).origin;
  const links = new PdfLinks(origin);
  const counter = new Counter();

  app.post('/mcp', async c => {
    // Browsers may not call it from other sites (DNS rebinding); MCP clients send no Origin.
    if (!originAllowed(deps.config, c.req.header('Origin'))) return jsonRpcHttpError(403, 'origin not allowed');
    const header = c.req.header('Authorization');
    const secret = header && /^Bearer\s+(\S+)\s*$/i.exec(header)?.[1];
    if (!secret) return unauthorized('需要个人访问令牌：Authorization: Bearer <令牌>（个人设置 → 访问令牌）');
    const who = deps.auth.verifyAccessToken(secret, clientIp(c));
    if (!who) return unauthorized('令牌不对、已吊销，或者账号已停用');
    if (!who.scopes.includes('mcp')) return jsonRpcHttpError(403, '这个令牌没有 MCP 权限');

    const max = Math.min((deps.settings.get().limits.maxTextFileMb + 1) * 1024 * 1024, deps.config.http.maxBodyBytes);
    const raw = await readBodyCapped(c.req.raw, max, () => new HttpError('too_large', '请求体太大'));
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return c.json(parseError(), 400);
    }
    if (!counter.hit(`calls:${who.userId}`, CALLS_PER_MIN, 60_000)) return jsonRpcHttpError(429, '调用太频繁，请稍后再试');

    const limits = deps.settings.get().limits;
    const ctx: McpContext = {
      deps, userId: who.userId, agent: agentName(c.req.header('User-Agent')), origin, links,
      limit(kind) {
        const ok = kind === 'compile'
          ? counter.hit(`compile:${who.userId}`, limits.manualCompilesPer10s, 10_000)
          : counter.hit(`message:${who.userId}`, limits.messagesPer10s, 10_000);
        if (!ok) throw new HttpError('rate_limited', kind === 'compile' ? 'Too many compiles; wait a few seconds.' : 'Too many messages; wait a few seconds.');
      },
    };
    const info: ServerInfo = {
      name: 'labtex', title: 'labtex', version: VERSION, instructions: INSTRUCTIONS,
      onInitialize(params, answered) {
        const p = params as { protocolVersion?: unknown; clientInfo?: { name?: unknown; version?: unknown } } | undefined;
        log.info('mcp: client connected', {
          userId: who.userId, tokenId: who.tokenId, userAgent: c.req.header('User-Agent') ?? null,
          client: `${String(p?.clientInfo?.name ?? '?')} ${String(p?.clientInfo?.version ?? '')}`.trim(),
          asked: typeof p?.protocolVersion === 'string' ? p.protocolVersion : null, answered,
        });
      },
    };
    const out = await handleMcpBody(body, info, TOOLS, ctx, (err, tool) => {
      const text = toolErrorText(err);
      if (text !== null) return text;
      log.error('mcp: tool failed', { tool, userId: who.userId, err });
      return 'Internal error in labtex; the paper was not changed by this call.';
    });
    if (out === null) return c.body(null, 202);
    return c.json(out as object, 200, { 'Cache-Control': 'no-store' });
  });

  app.on(['GET', 'DELETE', 'PUT', 'PATCH'], '/mcp', () =>
    new Response('labtex MCP: POST JSON-RPC here (stateless, no event stream)\n', { status: 405, headers: { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' } }));

  app.get('/mcp/pdf/:id/:name', async c => {
    const link = links.get(c.req.param('id'));
    if (!link) throw new HttpError('not_found', '链接不存在或已过期');
    if (!deps.access.projectRole(link.userId, link.projectId)) throw new HttpError('not_found', '链接不存在或已过期');
    const path = deps.compile.artifactPath(link.projectId, link.buildId, 'output.pdf');
    if (!path) throw new HttpError('not_found', '这次编译的 PDF 已经清理掉了');
    return sendFile(c.req.raw, path, {
      contentType: 'application/pdf', filename: link.filename, disposition: 'attachment', cacheControl: 'private, no-store',
      singleLink: true, within: join(deps.config.dataDir, 'builds'),
    });
  });

  // OAuth discovery: answered here so it does not fall through to the web app's index.html.
  app.get('/.well-known/oauth-protected-resource/*', notFoundJson);
  app.get('/.well-known/oauth-protected-resource', notFoundJson);
  app.get('/.well-known/oauth-authorization-server/*', notFoundJson);
  app.get('/.well-known/oauth-authorization-server', notFoundJson);
}

function notFoundJson(c: Context<AppEnv>): Response {
  return c.json({ error: 'not_found', message: 'labtex 用个人访问令牌，不支持 OAuth' }, 404);
}

function unauthorized(message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message } }), {
    status: 401,
    headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer realm="labtex"' },
  });
}

function jsonRpcHttpError(status: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}
