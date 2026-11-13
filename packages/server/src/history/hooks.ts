// The receive hooks of git push (ARCH §7.6).
//
// `git http-backend` runs `git receive-pack`, which runs the hooks in core.hooksPath ($dataDir/git-hooks, set
// for that one process). Both hooks are the same small Node script: it reads the ref updates from stdin and
// asks core what to do, over a loopback HTTP server that only core's own hooks know of — it listens on a
// random port of 127.0.0.1, and every request carries the push's ticket (32 random bytes that core put into
// the environment of that one http-backend). Caddy proxies to core's main port only; this one is never public.
//
//   pre-receive   core checks the push, merges it into the live documents and answers ok (exit 0, receive-pack
//                 then moves refs/heads/main) or a reason (printed to the client as "remote: …", exit 1);
//   post-receive  core records the new head in its history index.
//
// The script's lines on stdout reach the client as `remote:` lines. A hook that cannot reach core refuses
// the push: nothing is merged that core did not see.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { log } from '../log.ts';

export interface RefUpdate { oldSha: string; newSha: string; ref: string }
export interface HookRequest { phase: 'pre' | 'post'; updates: RefUpdate[]; quarantine: string | null }
export interface HookAnswer { ok: boolean; lines: string[] }

/** What core does for one push; registered under its ticket while that push's http-backend runs. */
export interface PushHandler {
  hook(req: HookRequest): Promise<HookAnswer>;
}

/** The hook script. `node` is the absolute path of the Node binary running core. */
export function hookScript(node: string): string {
  return `#!${node}
// labtex receive hook (ARCH §7.6): asks core whether to accept a git push. Written by core at startup.
// getBuiltinModule: works whether Node reads this extensionless file as CommonJS or as a module.
const http = process.getBuiltinModule('node:http');
const phase = process.argv[1].endsWith('pre-receive') ? 'pre' : 'post';
const url = process.env.LABTEX_HOOK_URL;
const ticket = process.env.LABTEX_PUSH_TICKET;
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  if (!url || !ticket) {
    console.log('labtex: 推送没有经过 labtex，已拒绝');
    process.exit(1);
  }
  const updates = input.split('\\n').filter(Boolean).map(l => {
    const [oldSha, newSha, ref] = l.split(' ');
    return { oldSha, newSha, ref };
  });
  const body = JSON.stringify({ phase, updates, quarantine: process.env.GIT_QUARANTINE_PATH || null });
  const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Labtex-Ticket': ticket } }, res => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', d => { text += d; });
    res.on('end', () => {
      let answer = { ok: false, lines: ['labtex: 服务器没有给出答复，推送已拒绝'] };
      try { answer = JSON.parse(text); } catch {}
      for (const line of answer.lines || []) console.log(line);
      process.exit(answer.ok ? 0 : 1);
    });
  });
  req.on('error', () => {
    console.log('labtex: 连不上 labtex，推送已拒绝');
    process.exit(1);
  });
  req.setTimeout(10 * 60 * 1000, () => req.destroy());
  req.end(body);
});
`;
}

/** Writes both hooks into `dir` (mode 0700) unless they are already there with this content. */
export function installHooks(dir: string, node = process.execPath): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const script = hookScript(node);
  for (const name of ['pre-receive', 'post-receive']) {
    const path = join(dir, name);
    let current: string | null = null;
    try {
      current = readFileSync(path, 'utf8');
    } catch {
      // missing
    }
    if (current !== script) writeFileSync(path, script, { mode: 0o700 });
  }
}

/** The loopback server the hooks talk to, and the tickets of the pushes running now. */
export class HookServer {
  readonly #handlers = new Map<string, PushHandler>();
  #server: http.Server | null = null;
  #url: Promise<string> | null = null;

  /** http://127.0.0.1:<port>/hook, listening once this resolves. */
  url(): Promise<string> {
    this.#url ??= new Promise<string>((resolve, reject) => {
      const server = http.createServer((req, res) => void this.#serve(req, res));
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`);
      });
      this.#server = server;
    });
    return this.#url;
  }

  /** A ticket for one push; `release` it when its http-backend has exited. */
  register(handler: PushHandler): { ticket: string; release(): void } {
    const ticket = randomBytes(32).toString('base64url');
    this.#handlers.set(ticket, handler);
    return { ticket, release: () => this.#handlers.delete(ticket) };
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#url = null;
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }

  #handlerFor(ticket: string | undefined): PushHandler | null {
    if (!ticket) return null;
    const given = Buffer.from(ticket);
    for (const [t, h] of this.#handlers) {
      const known = Buffer.from(t);
      if (known.length === given.length && timingSafeEqual(known, given)) return h;
    }
    return null;
  }

  async #serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, answer: HookAnswer) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer));
    };
    const ticket = req.headers['x-labtex-ticket'];
    const handler = req.method === 'POST' && req.url === '/hook' ? this.#handlerFor(typeof ticket === 'string' ? ticket : undefined) : null;
    if (!handler) {
      req.resume();
      send(403, { ok: false, lines: ['labtex: 推送没有经过 labtex，已拒绝'] });
      return;
    }
    let body = '';
    for await (const chunk of req) {
      body += String(chunk);
      if (body.length > 1024 * 1024) break;
    }
    let parsed: HookRequest;
    try {
      parsed = parseHookRequest(JSON.parse(body));
    } catch {
      send(400, { ok: false, lines: ['labtex: 钩子请求不完整，推送已拒绝'] });
      return;
    }
    try {
      send(200, await handler.hook(parsed));
    } catch (err) {
      log.error('git push: hook failed', { err, phase: parsed.phase });
      send(200, { ok: false, lines: ['labtex: 服务器出错，推送已拒绝。网页上的论文没有改动。'] });
    }
  }
}

const SHA_OR_ZERO = /^[0-9a-f]{40}$/;

function parseHookRequest(v: unknown): HookRequest {
  const o = v as { phase?: unknown; updates?: unknown; quarantine?: unknown };
  if (o.phase !== 'pre' && o.phase !== 'post') throw new Error('phase');
  if (!Array.isArray(o.updates) || o.updates.length > 100) throw new Error('updates');
  const updates = o.updates.map((u: { oldSha?: unknown; newSha?: unknown; ref?: unknown }) => {
    if (typeof u.oldSha !== 'string' || !SHA_OR_ZERO.test(u.oldSha)) throw new Error('oldSha');
    if (typeof u.newSha !== 'string' || !SHA_OR_ZERO.test(u.newSha)) throw new Error('newSha');
    if (typeof u.ref !== 'string' || u.ref.length > 1024) throw new Error('ref');
    return { oldSha: u.oldSha, newSha: u.newSha, ref: u.ref };
  });
  const quarantine = typeof o.quarantine === 'string' && o.quarantine !== '' ? o.quarantine : null;
  return { phase: o.phase, updates, quarantine };
}
