// WP0 acceptance for the design tokens (ARCH §8.11):
// 1. tokens.css is the DESIGN §3.11 code block, verbatim;
// 2. the §8.11 grep — no custom property in packages/web/src other than --lt-*, --u, --o, --o-top;
// 3. shared userHex() equals --lt-user-N in tokens.css;
// plus: every var(--lt-…) used by the web sources is defined (by tokens.css or locally, or has a fallback).

import { COLOR_COUNT, userHex, type ColorIndex } from '@labtex/shared';
import { describe, expect, it } from 'vitest';
import { listRepoFiles, readRepoFile } from '../testing/files.ts';

const WEB_SRC = 'packages/web/src';
const design = readRepoFile('docs/DESIGN.md');
const tokensCss = readRepoFile(`${WEB_SRC}/app/styles/tokens.css`);
/** Every .css / .ts / .tsx file under packages/web/src, as the §8.11 grep sees them. */
const sources: Record<string, string> = Object.fromEntries(
  listRepoFiles(WEB_SRC)
    .filter(p => /\.(css|tsx?)$/.test(p))
    .map(p => [p, readRepoFile(`${WEB_SRC}/${p}`)]),
);

function designBlock(): string {
  const heading = design.indexOf('### 3.11');
  expect(heading, 'DESIGN.md §3.11 not found').toBeGreaterThan(0);
  const start = design.indexOf('```css\n', heading);
  const end = design.indexOf('\n```', start + 1);
  return design.slice(start + '```css\n'.length, end);
}

describe('tokens.css', () => {
  it('is the DESIGN §3.11 block verbatim', () => {
    expect(tokensCss.replace(/\n$/, '')).toBe(designBlock());
  });

  it('defines --lt-user-N with the same light/dark values as shared userHex()', () => {
    const found = new Map<number, [string, string]>();
    for (const m of tokensCss.matchAll(/--lt-user-(\d+):\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)/g)) {
      found.set(Number(m[1]), [m[2]!.toLowerCase(), m[3]!.toLowerCase()]);
    }
    expect(found.size).toBe(COLOR_COUNT);
    for (let i = 0; i < COLOR_COUNT; i++) {
      expect([userHex(i as ColorIndex, 'light'), userHex(i as ColorIndex, 'dark')], `colour ${i}`).toEqual(found.get(i));
    }
  });
});

describe('ARCH §8.11 custom property check', () => {
  // The pattern and file set of the grep in ARCH §8.11 (.css, .ts, .tsx under packages/web/src).
  // Note that this file is scanned too, so it never spells a flagged name literally.
  const pattern = /--[a-zA-Z][a-zA-Z0-9-]*/g;
  const allowed = (name: string) => name.startsWith('--lt-') || name === '--u' || name === '--o' || name === '--o-top';

  it('scans the web sources', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    expect(Object.keys(sources)).toContain('app/styles/tokens.css');
  });

  it('finds no custom property outside --lt-*, --u, --o, --o-top', () => {
    const offenders: string[] = [];
    for (const [path, text] of Object.entries(sources)) {
      for (const m of text.matchAll(pattern)) if (!allowed(m[0])) offenders.push(`${path}: ${m[0]}`);
    }
    expect(offenders).toEqual([]);
  });

  it('flags a stray name (the check itself works)', () => {
    const stray = `${'-'.repeat(2)}accent-color`;
    expect([...`a { color: var(${stray}); }`.matchAll(pattern)].map(m => m[0]).filter(n => !allowed(n))).toEqual([stray]);
  });
});

describe('token references', () => {
  it('every var(--lt-…) in the web sources is defined somewhere or has a fallback', () => {
    const defined = new Set<string>();
    for (const text of Object.values(sources)) {
      for (const m of text.matchAll(/(--lt-[a-zA-Z0-9-]+)\s*:/g)) defined.add(m[1]!);
      for (const m of text.matchAll(/['"](--lt-[a-zA-Z0-9-]+)['"]\s*:/g)) defined.add(m[1]!);
    }
    const missing = new Set<string>();
    for (const [path, text] of Object.entries(sources)) {
      if (path.endsWith('.test.ts') || path.endsWith('.test.tsx')) continue;
      for (const m of text.matchAll(/var\(\s*(--lt-[a-zA-Z0-9-]+)\s*(,)?/g)) {
        if (!defined.has(m[1]!) && !m[2]) missing.add(`${path}: ${m[1]}`);
      }
      // readTimeToken('--lt-…') reads a token at runtime: it must exist too.
      for (const m of text.matchAll(/readTimeToken\(\s*'(--lt-[a-zA-Z0-9-]+)'/g)) {
        if (!defined.has(m[1]!)) missing.add(`${path}: ${m[1]}`);
      }
    }
    expect([...missing]).toEqual([]);
  });
});
