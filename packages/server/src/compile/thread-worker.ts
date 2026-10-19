// Entry point of the parser thread (threads.ts). Runs as a worker_threads module under Node's type
// stripping, so it only imports erasable TypeScript.

import { parentPort } from 'node:worker_threads';
import { parseCompileLog } from '@labtex/shared/latex';
import { transferables } from './synctex/parse.ts';
import { loadSynctexFile, SynctexUnreadableError } from './synctex/read.ts';
import type { ThreadReply, ThreadTask } from './threads.ts';

const port = parentPort;
if (!port) throw new Error('thread-worker.ts must run in a worker thread');

port.on('message', async ({ id, task }: { id: number; task: ThreadTask }) => {
  try {
    if (task.kind === 'synctex') {
      const data = await loadSynctexFile(task.path);
      const reply: ThreadReply = { id, ok: true, kind: 'synctex', data };
      port.postMessage(reply, transferables(data));
    } else {
      const reply: ThreadReply = { id, ok: true, kind: 'log', data: parseCompileLog(task.input) };
      port.postMessage(reply);
    }
  } catch (err) {
    const reply: ThreadReply = {
      id, ok: false, error: err instanceof Error ? err.message : String(err), unreadable: err instanceof SynctexUnreadableError,
    };
    port.postMessage(reply);
  }
});
