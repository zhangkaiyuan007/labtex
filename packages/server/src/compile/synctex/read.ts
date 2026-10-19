// Reading a build's output.synctex.gz (ARCH §6.14) the way core reads every file the worker wrote (§6.7):
// opened without following a symbolic link, accepted only as a regular file with one link, and inflated
// with a cap, so a build cannot point core at another file or make it inflate a gzip bomb. Used inline by
// SynctexCache and inside the parser thread (thread-worker.ts) alike.

import { gunzipSync } from 'node:zlib';
import { readWorkerFile } from '../worker-files.ts';
import { parseSynctex, type SynctexData } from './parse.ts';

/**
 * Largest SyncTeX text (decompressed) core parses. A 300-page thesis stays well below 100 MiB; the parsed
 * records take a few times the text, and the LRU keeps eight builds.
 */
export const SYNCTEX_MAX_TEXT_BYTES = 256 * 1024 * 1024;

/** The file cannot be used: not a regular single-link file, not gzip, or larger than the cap. Queries answer 404. */
export class SynctexUnreadableError extends Error {
  override readonly name = 'SynctexUnreadableError';
}

/** Reads, inflates and parses one output.synctex.gz. Throws SynctexUnreadableError for a file it refuses. */
export async function loadSynctexFile(path: string, maxTextBytes = SYNCTEX_MAX_TEXT_BYTES): Promise<SynctexData> {
  // The compressed file can never be larger than its text, so the same cap bounds the read.
  const file = await readWorkerFile(path, maxTextBytes);
  if (!file) throw new SynctexUnreadableError(`${path}: missing, or not a regular file with a single link`);
  if (file.size > maxTextBytes) throw new SynctexUnreadableError(`${path}: ${file.size} bytes, over the ${maxTextBytes}-byte cap`);
  let text: string;
  try {
    text = gunzipSync(file.head, { maxOutputLength: maxTextBytes }).toString('utf8');
  } catch (err) {
    throw new SynctexUnreadableError(`${path}: ${(err as Error).message}`);
  }
  return parseSynctex(text);
}
