// The memory bound of zip import (ARCH §11 WP3: "内存峰值 < 2 × maxUploadMb"): each bomb is opened and read
// the way an import reads it (projects/zip.ts openZip → read every entry), in a child process of its own, and
// the child reports how far its peak RSS rose above a warmed-up baseline. Each bomb would inflate to 256 MiB;
// the bound for maxUploadMb = 16 is 32 MiB.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zipSync, type Zippable } from 'fflate';
import { afterAll, describe, expect, test } from 'vitest';
import { ZIP_MAX_RATIO, RATIO_MIN_BYTES, type ZipLimits } from './zip-format.ts';
import { prose, zerosZip } from './zip-testing.ts';

const MIB = 1024 * 1024;
const UPLOAD_MB = 16;
const LIMITS: ZipLimits = {
  maxEntries: 2000, maxEntryBytes: UPLOAD_MB * MIB, maxTotalBytes: 10 * UPLOAD_MB * MIB, maxRatio: ZIP_MAX_RATIO, ratioMinBytes: RATIO_MIN_BYTES,
};
const BOMB_BYTES = 256 * MIB;

const dir = mkdtempSync(join(tmpdir(), 'labtex-zipmem-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function patchDeclaredSize(buf: Uint8Array, size: number): Uint8Array {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = buf.length - 22;
  while (v.getUint32(eocd, true) !== 0x06054b50) eocd--;
  const cd = v.getUint32(eocd + 16, true);
  v.setUint32(cd + 24, size, true);
  return buf;
}

/** Opens and reads `file` like an import, in a fresh Node process; returns the outcome and the RSS rise in MiB. */
function probe(file: string): { result: string; growthMb: number } {
  const zipUrl = pathToFileURL(join(import.meta.dirname, 'zip.ts')).href;
  const benign = join(dir, 'benign.zip');
  const script = `
    import { readFileSync } from 'node:fs';
    const { openZip } = await import(${JSON.stringify(zipUrl)});
    const limits = ${JSON.stringify(LIMITS)};
    const readAll = async path => {
      const r = await openZip(new Uint8Array(readFileSync(path)), limits);
      try { for (const e of r.entries) if (!e.isDir) await r.read(e.index); } finally { r.close(); }
    };
    // Warm up: the worker thread, fflate and the allocator, so the baseline is a process that has imported before.
    for (let i = 0; i < 3; i++) await readAll(${JSON.stringify(benign)});
    await new Promise(r => setTimeout(r, 100));
    const base = process.resourceUsage().maxRSS;
    let result = 'accepted';
    try { await readAll(${JSON.stringify(file)}); } catch (err) { result = (err.code ?? 'error') + ':' + (err.details?.problem ?? '') + ':' + err.message; }
    const peak = process.resourceUsage().maxRSS;
    process.stdout.write(JSON.stringify({ result, growthMb: (peak - base) / 1024 }));
    process.exit(0);
  `;
  // A script file, not --eval: the zip worker thread inherits the process's flags, and --input-type would break it.
  const scriptFile = join(dir, 'probe.mjs');
  writeFileSync(scriptFile, script);
  const r = spawnSync(process.execPath, [scriptFile], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, LABTEX_LOG_LEVEL: 'silent' } });
  if (r.status !== 0) throw new Error(`probe failed (${r.status}): ${r.stderr}`);
  return JSON.parse(r.stdout) as { result: string; growthMb: number };
}

describe('zip import memory', () => {
  test(`bombs that would inflate to ${BOMB_BYTES / MIB} MiB are refused while the peak stays below 2 × maxUploadMb`, () => {
    writeFileSync(join(dir, 'benign.zip'), zipSync({ 'main.tex': new TextEncoder().encode(prose(2 * MIB)), 'b.tex': new TextEncoder().encode(prose(MIB, 3)) }));
    const leaf = zerosZip('zeros.dat', BOMB_BYTES);
    const bombs: Record<string, Uint8Array> = {
      // Declared at the per-entry limit (a believable ratio of ~64): only counting real bytes stops it.
      'lying at the limit': patchDeclaredSize(zerosZip('liar.dat', BOMB_BYTES), UPLOAD_MB * MIB),
      // Declared tiny (below the ratio threshold).
      'lying small': patchDeclaredSize(zerosZip('liar.dat', BOMB_BYTES), 60 * 1024),
      // 42.zip-style: archives inside archives, the innermost honest about its 256 MiB.
      nested: zipSync({
        'main.tex': new TextEncoder().encode('x'),
        'data.zip': [zipSync(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`part${i}.zip`, [leaf, { level: 0 }]])) as Zippable), { level: 0 }],
      } as Zippable),
    };
    const report: Record<string, { result: string; growthMb: number }> = {};
    for (const [name, bytes] of Object.entries(bombs)) {
      const file = join(dir, `${name.replace(/\W+/g, '-')}.zip`);
      writeFileSync(file, bytes);
      report[name] = probe(file);
    }
    for (const [name, r] of Object.entries(report)) {
      expect(r.result, name).toMatch(/^(invalid|too_large):/);
      expect(r.growthMb, `${name}: ${r.result}`).toBeLessThan(2 * UPLOAD_MB);
    }
    expect(report['lying at the limit']!.result).toContain(':size:');
    expect(report.nested!.result).toContain(':nested:');
  }, 120_000);
});
