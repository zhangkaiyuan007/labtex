// freshServer() (ARCH §9.6): a second core with an empty dataDir, for specs that need a database without the
// seeded users — registering the first administrator through the bootstrap invite (auth/*, WP1).
//
//   const fresh = await freshServer();
//   const invite = await fresh.bootstrapInvite();     // <url>/invite/<token>, printed by core at first start
//   await page.goto(invite);                           // absolute URLs: baseURL is the seeded server
//   …
//   await fresh.close();
//
// It always uses the in-process fake runner and the same web build as the main server. Its state lives under
// E2E_DIR (fresh-*), so a run that crashes before close() is cleaned up by the next server.mjs start.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { E2E_DIR, E2E_HOST, REPO_ROOT, WEB_DIST } from './env.ts';

export interface FreshServer {
  /** http://127.0.0.1:<port>, also its publicUrl (Origin checks accept exactly this). */
  url: string;
  dataDir: string;
  /** The administrator invite URL core printed because the user table was empty (auth.bootstrapIfEmpty, §4.2). */
  bootstrapInvite(timeoutMs?: number): Promise<string>;
  /** Everything core wrote to stdout and stderr so far (for failure messages). */
  output(): string;
  close(): Promise<void>;
}

const INVITE_RE = /https?:\/\/\S+\/invite\/[A-Za-z0-9_-]+/;
const OUTPUT_LIMIT = 256 * 1024;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, E2E_HOST, () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export async function freshServer(): Promise<FreshServer> {
  mkdirSync(E2E_DIR, { recursive: true });
  const dir = mkdtempSync(join(E2E_DIR, 'fresh-'));
  const dataDir = join(dir, 'data');
  const port = await freePort();
  const url = `http://${E2E_HOST}:${port}`;
  const configFile = join(dir, 'core.json');
  writeFileSync(configFile, JSON.stringify({
    listen: { host: E2E_HOST, port }, publicUrl: url, devOrigins: [], dataDir, webDist: WEB_DIST, cookieSecure: false,
    worker: { runner: 'fake' },
  }, null, 2));

  const env = { ...process.env };
  for (const key of ['LABTEX_CONFIG', 'LABTEX_PORT', 'LABTEX_DATA_DIR', 'LABTEX_WORKER_URL']) delete env[key];
  const child: ChildProcess = spawn(process.execPath, ['packages/server/src/main.ts', '--config', configFile], {
    cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const collect = (b: Buffer) => {
    output = (output + b.toString()).slice(-OUTPUT_LIMIT);
  };
  child.stdout!.on('data', collect);
  child.stderr!.on('data', collect);

  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(r => child.once('exit', r));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(timer);
    }
    rmSync(dir, { recursive: true, force: true });
  };

  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) {
      await close();
      throw new Error(`freshServer: core exited with ${child.exitCode}:\n${output}`);
    }
    try {
      if ((await fetch(`${url}/healthz`)).ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      await close();
      throw new Error(`freshServer: ${url}/healthz did not answer within 20 s:\n${output}`);
    }
    await sleep(100);
  }

  return {
    url,
    dataDir,
    output: () => output,
    async bootstrapInvite(timeoutMs = 5000) {
      // main.ts prints the invite right after it starts listening; the pipe may deliver it a moment after /healthz.
      const until = Date.now() + timeoutMs;
      for (;;) {
        const m = INVITE_RE.exec(output);
        if (m) return m[0];
        if (Date.now() > until) throw new Error(`freshServer: no bootstrap invite in core's output (is WP1's bootstrapIfEmpty there?):\n${output}`);
        await sleep(50);
      }
    },
    close,
  };
}
