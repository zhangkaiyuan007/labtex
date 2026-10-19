// Reading files the worker wrote into a build directory (ARCH §6.7, §6.12). The worker runs TeX in a
// sandbox that can create symbolic links and hard links in its work directory, and the worker only copies
// regular single-link files out of it — core checks the same again before it reads or lists anything:
// no symbolic link is followed, and only a regular file with one link is accepted.
//
// Kept free of other imports: the parser thread (thread-worker.ts) loads it through synctex/read.ts.

import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

/**
 * Reads a worker-written file without following a symbolic link and only when it is a regular file with
 * one link: at most `max` bytes from the start, and optionally the last `tail` bytes.
 * Returns null when the file is missing or not acceptable.
 */
export async function readWorkerFile(path: string, max: number, tail = 0): Promise<{ head: Buffer; tail: Buffer; size: number } | null> {
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.nlink !== 1) return null;
    const headLen = Math.min(max, st.size);
    const head = Buffer.alloc(headLen);
    if (headLen) await fh.read(head, 0, headLen, 0);
    let tailBuf: Buffer<ArrayBuffer> = Buffer.alloc(0);
    if (tail > 0 && st.size > headLen) {
      const len = Math.min(tail, st.size - headLen);
      tailBuf = Buffer.alloc(len);
      await fh.read(tailBuf, 0, len, st.size - len);
    }
    return { head, tail: tailBuf, size: st.size };
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

/** Size of a regular, single-link file in a build directory (not followed when it is a link); null otherwise. */
export async function regularFileSize(path: string): Promise<number | null> {
  try {
    const st = await lstat(path);
    return st.isFile() && st.nlink === 1 ? st.size : null;
  } catch {
    return null;
  }
}
