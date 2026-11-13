// git over HTTPS (ARCH §4.4 #88, §7.6): `git clone`, `git pull` and `git push` against
//
//   <publicUrl>/git/<projectId>.git
//
// with a personal access token as the password (any user name). Only git's smart protocol is served:
//
//   GET  /git/<id>.git/info/refs?service=git-upload-pack | git-receive-pack
//   POST /git/<id>.git/git-upload-pack
//   POST /git/<id>.git/git-receive-pack
//
// Everything else under /git/ is 404 (no "dumb" HTTP: objects are never served as plain files).
//
// Order, as route() does for the JSON endpoints: path → token (401 with a Basic challenge, so git asks for
// it; 429 after too many wrong ones) → the token's scope (git:read, or git:write for a push; 403) → the owner's
// role on the paper (404 without one; project.read to fetch, file.write to push, so not on an archived paper;
// 403) → `git http-backend` as a CGI program, with the isolated git environment of §7.1.
//
// Before the refs are advertised, history.prepareRefs() makes a fetch see the web edits up to now. A push runs
// its receive hooks (hooks.ts) under a ticket that ties them to this request; the hooks call back into
// GitHistory.pushSession(), which merges the push into the live documents (push.ts) or refuses it.

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { can } from '@labtex/shared';
import type { Context } from 'hono';
import type { Deps } from '../contracts.ts';
import type { App, AppEnv } from '../http/app.ts';
import { clientIp } from '../http/client-ip.ts';
import { log } from '../log.ts';
import { HookServer, installHooks } from './hooks.ts';
import type { GitHistory } from './service.ts';

/** The repository path below /git/ and the part of the protocol asked for. */
const GIT_PATH_RE = /^\/git\/([1-9]\d{0,15})\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/;
/** http-backend producing no output and reading no input for this long is killed. */
const BACKEND_IDLE_MS = 120_000;
const GIT_PROTOCOL_RE = /^[A-Za-z0-9=:,._-]{1,256}$/;

type Service = 'upload-pack' | 'receive-pack';

/** Hooks are installed once per data directory; the loopback hook server is shared by everything in-process. */
const hookServers = new WeakMap<GitHistory, HookServer>();

function hooksDir(deps: Deps): string {
  return join(deps.config.dataDir, 'git-hooks');
}

function hookServerOf(h: GitHistory, deps: Deps): HookServer {
  let s = hookServers.get(h);
  if (!s) {
    installHooks(hooksDir(deps));
    s = new HookServer();
    hookServers.set(h, s);
  }
  return s;
}

/** The token from `Authorization: Basic` (the password; the user name when the password is empty) or `Bearer`. */
export function tokenFromAuthorization(header: string | undefined): string | null {
  if (!header) return null;
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (basic) {
    const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    const user = colon < 0 ? decoded : decoded.slice(0, colon);
    const password = colon < 0 ? '' : decoded.slice(colon + 1);
    return password !== '' ? password : user !== '' ? user : null;
  }
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return bearer ? bearer[1]! : null;
}

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(`${body}\n`, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
}

export function registerGitRoutes(app: App, historyOf: (deps: Deps) => GitHistory): void {
  app.on(['GET', 'POST'], '/git/*', c => serveGit(c, historyOf(c.get('deps'))));
  // HEAD, PUT, … and every other path under /git/.
  app.all('/git/*', () => text(404, 'Not Found'));
}

async function serveGit(c: Context<AppEnv>, h: GitHistory): Promise<Response> {
  const deps = c.get('deps');
  const m = GIT_PATH_RE.exec(c.req.path);
  if (!m) return text(404, 'Not Found');
  const projectId = Number(m[1]);
  const rest = m[2]!;
  const service: Service | null = rest === 'info/refs'
    ? (c.req.query('service') === 'git-upload-pack' ? 'upload-pack' : c.req.query('service') === 'git-receive-pack' ? 'receive-pack' : null)
    : rest === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
  if (service === null) return text(404, '只支持 git 的 smart HTTP 协议');
  if ((rest === 'info/refs') !== (c.req.method === 'GET')) return text(405, 'Method Not Allowed');

  const secret = tokenFromAuthorization(c.req.header('Authorization'));
  const challenge = { 'WWW-Authenticate': 'Basic realm="labtex", charset="UTF-8"' };
  if (secret === null) return text(401, '需要个人访问令牌：用户名随便填，密码填令牌（个人设置 → 访问令牌）', challenge);
  const who = deps.auth.verifyAccessToken(secret, clientIp(c));
  if (!who) return text(401, '令牌不对、已吊销，或者账号已停用', challenge);
  const scope = service === 'receive-pack' ? 'git:write' : 'git:read';
  if (!(who.scopes.includes(scope) || (scope === 'git:read' && who.scopes.includes('git:write')))) {
    return text(403, service === 'receive-pack' ? '这个令牌没有「Git 推送」权限' : '这个令牌没有 Git 权限');
  }

  const role = deps.access.projectRole(who.userId, projectId);
  const project = deps.projects.get(projectId);
  if (!role || !project) return text(404, '论文不存在，或者你没有访问权限');
  const archived = project.archivedAt !== null;
  if (service === 'receive-pack' && !can(role, 'file.write', { archived })) {
    return text(403, archived ? '这篇论文已归档，不能推送' : '你对这篇论文没有编辑权限，不能推送');
  }
  if (!can(role, 'project.read', { archived })) return text(404, '论文不存在，或者你没有访问权限');

  if (rest === 'info/refs') await h.prepareRefs(projectId, service);

  const hooks = service === 'receive-pack' ? hookServerOf(h, deps) : null;
  const session = service === 'receive-pack' && rest !== 'info/refs' ? h.pushSession(projectId, who.userId) : null;
  const ticket = session && hooks ? hooks.register(session) : null;
  const env: Record<string, string> = {
    ...h.repos.git.env,
    GIT_PROJECT_ROOT: join(deps.config.dataDir, 'git'),
    GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: `/${projectId}.git/${rest}`,
    REQUEST_METHOD: c.req.method,
    QUERY_STRING: new URL(c.req.url).search.slice(1),
    CONTENT_TYPE: c.req.header('Content-Type') ?? '',
    REMOTE_USER: who.user.username,
    REMOTE_ADDR: clientIp(c) ?? '',
    ...gitConfig({
      'core.hooksPath': hooksDir(deps),
      'http.uploadpack': 'true',
      'http.receivepack': service === 'receive-pack' ? 'true' : 'false',
      'receive.denyNonFastForwards': 'true',
      'receive.denyDeletes': 'true',
      'receive.fsckObjects': 'true',
      'receive.autogc': 'false',
      'receive.advertisePushOptions': 'false',
    }),
  };
  const protocol = c.req.header('Git-Protocol');
  if (protocol && GIT_PROTOCOL_RE.test(protocol)) env.GIT_PROTOCOL = protocol;
  const encoding = c.req.header('Content-Encoding');
  if (encoding === 'gzip') env.HTTP_CONTENT_ENCODING = 'gzip';
  const length = c.req.header('Content-Length');
  if (length && /^\d+$/.test(length)) env.CONTENT_LENGTH = length;
  if (ticket && hooks) {
    env.LABTEX_HOOK_URL = await hooks.url();
    env.LABTEX_PUSH_TICKET = ticket.ticket;
  }

  return runBackend(h.repos.git.binary, env, c.req.method === 'POST' ? c.req.raw.body : null, () => {
    session?.end();
    ticket?.release();
  });
}

/** git configuration for one process through GIT_CONFIG_COUNT (no file is read or written). */
function gitConfig(pairs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = Object.entries(pairs);
  out.GIT_CONFIG_COUNT = String(entries.length);
  entries.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = k;
    out[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return out;
}

/**
 * Runs `git http-backend` (CGI): the request body goes to its stdin, its stdout is CGI headers, a blank line and
 * the body, streamed back as it comes. `done` runs once the process has exited.
 */
function runBackend(binary: string, env: Record<string, string>, body: ReadableStream<Uint8Array> | null, done: () => void): Promise<Response> {
  return new Promise<Response>(resolve => {
    const child = spawn(binary, ['http-backend'], { env, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    let stderr = '';
    let finished = false;
    let closed = false;
    const fail = () => {
      if (!finished) {
        finished = true;
        resolve(text(500, 'git 出错了'));
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => child.kill('SIGKILL'), BACKEND_IDLE_MS);
      timer.unref?.();
    };
    arm();
    child.stderr.on('data', (b: Buffer) => {
      if (stderr.length < 16 * 1024) stderr += b.toString('utf8');
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (closed) return;
      closed = true;
      if (code !== 0) log.warn('git http-backend failed', { code, stderr: stderr.trim().slice(0, 1000) });
      done();
      fail();
    });
    child.on('error', err => {
      log.error('git http-backend did not start', { err });
      fail();
    });

    child.stdin.on('error', () => {});
    if (body) {
      const src = Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>);
      src.on('data', () => arm());
      src.on('error', () => child.kill('SIGKILL'));
      src.pipe(child.stdin);
    } else {
      child.stdin.end();
    }

    // Headers first: everything up to the first empty line.
    let head = Buffer.alloc(0);
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let streamClosed = false;   // the client went away (cancel) or the output ended
    const onData = (b: Buffer) => {
      arm();
      if (streamClosed) return;
      if (controller) {
        controller.enqueue(new Uint8Array(b));
        if ((controller.desiredSize ?? 1) <= 0) child.stdout.pause();
        return;
      }
      head = Buffer.concat([head, b]);
      const crlf = head.indexOf('\r\n\r\n');
      const lf = head.indexOf('\n\n');
      const end = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf + 4 : lf >= 0 ? lf + 2 : -1;
      if (end < 0) {
        if (head.length > 64 * 1024) child.kill('SIGKILL');
        return;
      }
      const headers = new Headers({ 'Cache-Control': 'no-cache, max-age=0, must-revalidate' });
      let status = 200;
      for (const line of head.subarray(0, end).toString('latin1').split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10) || 500;
        else headers.set(name, value);
      }
      const rest = head.subarray(end);
      const stream = new ReadableStream<Uint8Array>({
        start(ctl) {
          controller = ctl;
          if (rest.length > 0) ctl.enqueue(new Uint8Array(rest));
        },
        pull() {
          child.stdout.resume();
        },
        cancel() {
          streamClosed = true;
          child.kill('SIGKILL');
        },
      });
      finished = true;
      resolve(new Response(stream, { status, headers }));
    };
    child.stdout.on('data', onData);
    child.stdout.on('end', () => {
      if (streamClosed) return;
      streamClosed = true;
      controller?.close();
    });
  });
}
