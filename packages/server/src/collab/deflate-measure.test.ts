// permessage-deflate on /collab, measured (ARCH §5.1: "量过首次同步的收益后决定"; the conclusion is in
// docs/wp/WP3.md and in the comment on COLLAB_PER_MESSAGE_DEFLATE).
//
//   1. bytes from core to the client for the first sync of a file (a cold open), deflate off vs on;
//   2. keystroke latency A → B on localhost, deflate off vs on (keystrokes are below the 1 KiB threshold).
//
// Opt-in (about 15 s, prints a table, asserts only what the decision rests on):
//   LABTEX_MEASURE=1 npx vitest run packages/server/src/collab/deflate-measure.test.ts --silent=false
// The text is the repository's own docs: mixed Chinese and ASCII prose with markup, like a Chinese LaTeX paper.

import { readFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { fileDoc } from '@labtex/shared';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { startTestServer, waitFor, type TestServer, type TestUser } from '../testing/server.ts';
import { setCollabDefaultsForTests } from './index.ts';

const docsDir = fileURLToPath(new URL('../../../../docs/', import.meta.url));
const corpus = Buffer.from(readFileSync(`${docsDir}ARCHITECTURE.md`, 'utf8') + readFileSync(`${docsDir}DESIGN.md`, 'utf8'), 'utf8');

/** About `bytes` bytes of the corpus, cut at a character boundary. */
function textOf(bytes: number): string {
  return corpus.subarray(0, bytes).toString('utf8').replace(/�+$/, '');
}

/** A TCP proxy in front of core that counts the bytes going to the client (handshake and frames). */
async function countingProxy(port: number): Promise<{ port: number; down(): number; close(): void }> {
  let down = 0;
  const sockets = new Set<Socket>();
  const srv = createServer(client => {
    const upstream = connect(port, '127.0.0.1');
    sockets.add(client).add(upstream);
    client.on('data', d => upstream.write(d));
    upstream.on('data', d => {
      down += d.length;
      client.write(d);
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('close', end).on('error', end);
    upstream.on('close', end).on('error', end);
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  return {
    port: (srv.address() as { port: number }).port,
    down: () => down,
    close: () => {
      for (const s of sockets) s.destroy();
      srv.close();
    },
  };
}

/** A provider on its own socket (Node's WebSocket offers permessage-deflate, as browsers do). */
async function open(url: string, u: TestUser, name: string): Promise<{ doc: Y.Doc; close(): void }> {
  const doc = new Y.Doc();
  const socket = new HocuspocusProviderWebsocket({ url });
  let synced = false;
  const provider = new HocuspocusProvider({ websocketProvider: socket, name, document: doc, token: u.token, onSynced: () => (synced = true) });
  provider.attach();
  await waitFor(() => synced, 20_000, `${name} synced`);
  return {
    doc,
    close: () => {
      provider.destroy();
      socket.destroy();
      doc.destroy();
    },
  };
}

let servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
  setCollabDefaultsForTests({});
});

async function server(deflate: boolean): Promise<TestServer> {
  setCollabDefaultsForTests({ perMessageDeflate: deflate });
  const s = await startTestServer();
  servers.push(s);
  return s;
}

async function firstSyncBytes(deflate: boolean, text: string): Promise<number> {
  const s = await server(deflate);
  const a = await s.createUser();
  const p = await s.createProject(a, { files: { 'main.tex': text } });
  const proxy = await countingProxy(Number(new URL(s.url).port));
  try {
    const c = await open(`ws://127.0.0.1:${proxy.port}/collab`, a, fileDoc(p.files[0]!.id));
    expect(c.doc.getText('content').length).toBe(text.length);
    await new Promise(r => setTimeout(r, 200));   // let late frames (awareness) arrive too
    c.close();
    return proxy.down();
  } finally {
    proxy.close();
  }
}

async function keystrokes(deflate: boolean, n: number): Promise<{ p50: number; p95: number }> {
  const s = await server(deflate);
  const [a, b] = [await s.createUser(), await s.createUser()];
  const p = await s.createProject(a, { files: { 'main.tex': textOf(200_000) } });
  s.addProjectMember(p.id, b, 'editor');
  const name = fileDoc(p.files[0]!.id);
  const [A, B] = [await open(`${s.wsUrl}/collab`, a, name), await open(`${s.wsUrl}/collab`, b, name)];
  const tb = B.doc.getText('content');
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const seen = new Promise<void>(r => {
      const h = () => {
        tb.unobserve(h);
        r();
      };
      tb.observe(h);
    });
    const t0 = performance.now();
    A.doc.getText('content').insert(0, String.fromCharCode(97 + (i % 26)));
    await seen;
    ms.push(performance.now() - t0);
    await new Promise(r => setTimeout(r, 5));
  }
  A.close();
  B.close();
  ms.sort((x, y) => x - y);
  return { p50: ms[Math.floor(n * 0.5)]!, p95: ms[Math.floor(n * 0.95)]! };
}

describe.skipIf(!process.env.LABTEX_MEASURE)('permessage-deflate on /collab', () => {
  test('first sync of a document: bytes on the wire', async () => {
    const rows: string[] = [];
    for (const size of [70_000, 300_000, 680_000]) {
      const text = textOf(size);
      const off = await firstSyncBytes(false, text);
      const on = await firstSyncBytes(true, text);
      rows.push(`${String(Buffer.byteLength(text)).padStart(7)} B text: off ${String(off).padStart(7)} B, on ${String(on).padStart(7)} B` +
        ` (${(off / on).toFixed(2)}x, ${((off - on) / 1024).toFixed(0)} KiB less)`);
      expect(on).toBeLessThan(off / 1.5);
    }
    console.log(`first sync, core → client:\n  ${rows.join('\n  ')}`);
  }, 60_000);

  test('keystroke latency A → B on localhost', async () => {
    const off = await keystrokes(false, 300);
    const on = await keystrokes(true, 300);
    console.log(`keystroke A → B: off p50 ${off.p50.toFixed(2)} / p95 ${off.p95.toFixed(2)} ms; on p50 ${on.p50.toFixed(2)} / p95 ${on.p95.toFixed(2)} ms`);
    // Keystrokes stay below the threshold and go out uncompressed: any difference is noise-sized.
    expect(on.p50 - off.p50).toBeLessThan(2);
  }, 60_000);
});
