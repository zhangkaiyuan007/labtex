// The verbatim code blocks of docs/ARCHITECTURE.md and docs/DESIGN.md must equal the files they quote (the
// WP0.5-docs convention, docs/contract-changes.md "ARCH 的代码块约定与比对脚本"). Code is the source: when a
// file changes, splice its text into the document, never the reverse. This is the scratchpad's cmp.py as a test,
// so a contract edit that forgets the document fails here instead of drifting.
//
// A block is found by the heading it sits under, its fence language and its first line, so line numbers in the
// documents may move. It matches when its lines appear contiguously in the file (a file may carry a header
// comment or extra code around the quoted part).
//
// ARCH §2.2 item 3 declares which sections hold verbatim blocks and how many there are. The last test holds that
// declaration and BLOCKS to each other, so a block the document starts calling verbatim cannot go unchecked, and
// a block dropped from the document cannot linger here.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const DOCS = { ARCH: 'docs/ARCHITECTURE.md', DESIGN: 'docs/DESIGN.md' } as const;
const CODE_LANGUAGES = new Set(['ts', 'tsx', 'sql', 'css', 'ini', 'caddyfile', 'perl', 'nft']);

/** [document, heading prefix, first line of the block, the file it quotes] */
const BLOCKS: ReadonlyArray<readonly [keyof typeof DOCS, string, RegExp, string]> = [
  ['ARCH', '### 2.3', /^import type \* as Y/, 'packages/server/src/contracts.ts'],
  ['ARCH', '### 3.3', /^-{20,} 用户与会话/, 'packages/server/src/db/migrations/0000-init.sql'],
  ['ARCH', '### 4.6', /^import type \* as T/, 'packages/shared/src/api.ts'],
  ['ARCH', '### 4.7', /^import type \{ DEFAULT_RUNTIME_SETTINGS/, 'packages/shared/src/types.ts'],
  ['ARCH', '### 5.2', /^export const fileDoc/, 'packages/shared/src/docnames.ts'],
  ['ARCH', '### 5.3', /^export type RelPosJSON/, 'packages/shared/src/awareness.ts'],
  ['ARCH', '### 5.5', /^export type CollabStatus/, 'packages/web/src/app/contracts.ts'],
  ['ARCH', '### 5.6', /^\/\/ packages\/shared\/src\/events\.ts/, 'packages/shared/src/events.ts'],
  ['ARCH', '### 6.2', /^import type \{ Compiler, ShellEscape \} from .\.\/types\.ts.;$/, 'packages/shared/src/compile.ts'],
  ['ARCH', '### 6.6', /^\/\/ packages\/shared\/src\/worker-protocol\.ts/, 'packages/shared/src/worker-protocol.ts'],
  ['ARCH', '### 8.4', /^export interface EditorBus/, 'packages/web/src/app/contracts.ts'],
  ['ARCH', '### 8.10', /^export const T = /, 'packages/web/src/app/testids.ts'],
  ['ARCH', '### 8.11', /^export const COLOR_COUNT/, 'packages/shared/src/colors.ts'],
  ['ARCH', '### 9.6', /^import \{ defineConfig \}/, 'playwright.config.ts'],
  ['ARCH', '### 10.5', /^export const DEFAULT_RUNTIME_SETTINGS/, 'packages/shared/src/settings.ts'],
  ['ARCH', '### 10.5', /^export type SettingsGroup/, 'packages/shared/src/settings.ts'],
  // Deployment files. The site latexmkrc's rules (§6.8): its sha256 is part of every compile cache key.
  ['ARCH', '### 6.8', /^\$max_repeat = 5;$/, 'deploy/latexmkrc'],
  // The host's firewall and transport tuning (§10.0), which replaced the heredocs the document used to carry.
  ['ARCH', '### 10.0', /^#!\/usr\/sbin\/nft -f$/, 'deploy/nftables.conf'],
  ['ARCH', '### 10.0', /^# Transport tuning for a labtex host/, 'deploy/sysctl-labtex.conf'],
  // The two units and the Caddyfile, shown in full (spliced at the integration gate, 2026-10-19).
  ['ARCH', '### 10.1', /^# labtex core: HTTP API/, 'deploy/labtex-core.service'],
  ['ARCH', '### 10.1', /^# labtex compile worker/, 'deploy/labtex-worker.service'],
  ['ARCH', '### 10.1', /^# Caddy in front of labtex core/, 'deploy/Caddyfile'],
  ['DESIGN', '### 3.11', /^\/\* packages\/web\/src\/app\/styles\/tokens\.css/, 'packages/web/src/app/styles/tokens.css'],
];

interface Block { start: number; heading: string; info: string; body: string[] }

const lines = (path: string) => readFileSync(`${ROOT}${path}`, 'utf8').split('\n');

/** Every fenced block of a Markdown file with the heading it sits under (1-based line of its fence). */
function blocksOf(path: string): Block[] {
  const text = lines(path);
  const out: Block[] = [];
  let heading = '';
  for (let i = 0; i < text.length; i++) {
    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(text[i]!);
    if (fence) {
      const close = new RegExp(`^\\s*${fence[1]![0] === '`' ? '`' : '~'}{${fence[1]!.length},}\\s*$`);
      let j = i + 1;
      while (j < text.length && !close.test(text[j]!)) j++;
      out.push({ start: i + 1, heading, info: fence[2]!.trim(), body: text.slice(i + 1, j) });
      i = j;
      continue;
    }
    if (/^#{1,6} /.test(text[i]!)) heading = text[i]!;
  }
  return out;
}

/** Where `body` appears contiguously in `file`, or a description of the first difference from the closest start. */
function locate(body: readonly string[], file: readonly string[]): { at: number } | { diff: string } {
  for (let k = 0; k + body.length <= file.length; k++) {
    if (body.every((l, n) => file[k + n] === l)) return { at: k };
  }
  const starts = file.flatMap((l, k) => (l === body[0] ? [k] : []));
  if (starts.length === 0) return { diff: `the file has no line ${JSON.stringify(body[0])}` };
  const reach = (k: number) => {
    let n = 0;
    while (n < body.length && file[k + n] === body[n]) n++;
    return n;
  };
  const best = starts.reduce((a, b) => (reach(b) > reach(a) ? b : a));
  const n = reach(best);
  return { diff: `block line ${n + 1}: ${JSON.stringify(body[n])}\n   file line ${best + n + 1}: ${JSON.stringify(file[best + n] ?? '<end of file>')}` };
}

describe('verbatim ARCH / DESIGN blocks equal the files they quote', () => {
  const parsed = { ARCH: blocksOf(DOCS.ARCH), DESIGN: blocksOf(DOCS.DESIGN) };

  test.each(BLOCKS.map(([doc, heading, first, file]) => ({ name: `${doc} ${heading} ${file}`, doc, heading, first, file })))(
    '$name', ({ doc, heading, first, file }) => {
      const candidates = parsed[doc].filter(b =>
        b.heading.startsWith(`${heading} `) && CODE_LANGUAGES.has(b.info) && b.body.length > 0 && first.test(b.body[0]!));
      expect(candidates.map(b => b.start), `exactly one block under "${heading}" starting with ${first}`).toHaveLength(1);
      const block = candidates[0]!;
      const fileLines = lines(file);
      if (fileLines.at(-1) === '') fileLines.pop();
      const found = locate(block.body, fileLines);
      expect('at' in found ? 'matches' : `${DOCS[doc]}:${block.start} differs from ${file}:\n${found.diff}`).toBe('matches');
    });

  test('ARCH §2.2 item 3 declares exactly the sections and the number of blocks checked here', () => {
    const rule = lines(DOCS.ARCH).find(l => l.includes('**代码块与文件逐字节一致**'));
    expect(rule, 'ARCH §2.2 item 3 ("代码块与文件逐字节一致")').toBeDefined();
    // "…的代码块（§2.3、§3.3、…，以及部署文件：§6.8 的 …）和 DESIGN §3.11，都是对应文件里…"
    const list = /代码块（(.*?)，都是对应文件里/.exec(rule!)?.[1] ?? '';
    const design = [...list.matchAll(/DESIGN §(\d+\.\d+)/g)].map(m => m[1]!);
    const arch = [...list.replace(/DESIGN §\d+\.\d+/g, '').matchAll(/§(\d+\.\d+)/g)].map(m => m[1]!);
    const declared = (refs: string[]) => [...new Set(refs)].sort();
    const checked = (doc: keyof typeof DOCS) =>
      declared(BLOCKS.filter(([d]) => d === doc).map(([, heading]) => heading.replace(/^#+ /, '')));
    expect(declared(arch), 'ARCH sections declared verbatim vs. checked').toEqual(checked('ARCH'));
    expect(declared(design), 'DESIGN sections declared verbatim vs. checked').toEqual(checked('DESIGN'));
    expect(Number(/这 (\d+) 个代码块/.exec(rule!)?.[1]), 'the number of blocks ARCH §2.2 item 3 states').toBe(BLOCKS.length);
  });
});
