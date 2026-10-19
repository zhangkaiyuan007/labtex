// Tests only: archives for the zip import tests (zip.test.ts, zip-memory.test.ts) — prose that compresses like
// real text, and zip bombs of zeros built step by step so that the test never holds what they inflate to.

import { Zip, ZipDeflate } from 'fflate';

const MIB = 1024 * 1024;

/** Text that compresses like prose (about 2–3×), deterministic. */
export function prose(bytes: number, seed = 1): string {
  const words = ['the', 'compile', 'cache', 'section', 'result', 'we', 'show', 'that', 'model', 'data', '实验', '结果', 'Table', 'figure', 'of'];
  let x = seed;
  let out = '';
  while (out.length < bytes) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += words[x % words.length] + (x % 7 === 0 ? '.\n' : ' ');
  }
  return out.slice(0, bytes);
}

/** A zip whose one entry inflates to `inflated` zero bytes, built in 1 MiB steps (nothing that size is held). */
export function zerosZip(name: string, inflated: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((err, chunk) => {
    if (err) throw err;
    chunks.push(chunk);
  });
  const f = new ZipDeflate(name, { level: 9 });
  zip.add(f);
  const step = new Uint8Array(MIB);
  for (let done = 0; done < inflated; done += MIB) f.push(step.subarray(0, Math.min(MIB, inflated - done)), done + MIB >= inflated);
  zip.end();
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
