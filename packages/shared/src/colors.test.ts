import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { COLOR_COUNT, ColorIndexSchema, awarenessColors, isColorIndex, pickColorIndex, userHex } from './colors.ts';
import type { ColorIndex } from './types.ts';

const repo = (p: string) => new URL(`../../../${p}`, import.meta.url);

/** The ```css block of DESIGN §3.11, which tokens.css copies verbatim (ARCH §8.11). */
function designTokensCss(): string {
  const design = readFileSync(repo('docs/DESIGN.md'), 'utf8');
  const heading = design.indexOf('### 3.11');
  const start = design.indexOf('```css\n', heading);
  const end = design.indexOf('\n```', start + 1);
  expect(heading, 'DESIGN.md §3.11 not found').toBeGreaterThan(0);
  return design.slice(start + '```css\n'.length, end);
}

/** `--lt-user-N: light-dark(#light, #dark)` → [[light, dark], …] by index. */
function userColorsFrom(css: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  for (const m of css.matchAll(/--lt-user-(\d+):\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)/g)) {
    found[Number(m[1])] = [m[2]!.toLowerCase(), m[3]!.toLowerCase()];
  }
  return found;
}

const indices = Array.from({ length: COLOR_COUNT }, (_, i) => i as ColorIndex);

describe('user colours', () => {
  it('hands out CSS variables, not colour values', () => {
    expect(awarenessColors(3)).toEqual({
      color: 'var(--lt-user-3)',
      colorLight: 'color-mix(in srgb, var(--lt-user-3) var(--lt-user-sel-alpha), transparent)',
    });
  });

  it('keeps userHex equal to the --lt-user-N tokens of DESIGN §3.11', () => {
    const tokens = userColorsFrom(designTokensCss());
    expect(tokens).toHaveLength(COLOR_COUNT);
    for (const i of indices) {
      expect([userHex(i, 'light'), userHex(i, 'dark')], `colour ${i}`).toEqual(tokens[i]);
    }
  });

  // tokens.css (the web app's copy of the DESIGN §3.11 tokens) must agree too; a missing file is a failure.
  it('keeps userHex equal to tokens.css', () => {
    const tokens = userColorsFrom(readFileSync(repo('packages/web/src/app/styles/tokens.css'), 'utf8'));
    expect(tokens).toHaveLength(COLOR_COUNT);
    for (const i of indices) expect([userHex(i, 'light'), userHex(i, 'dark')]).toEqual(tokens[i]);
  });

  it('picks the least used colour, lowest index on ties', () => {
    expect(pickColorIndex([])).toBe(0);
    expect(pickColorIndex([0, 0, 0, 0, 0, 0, 0, 0])).toBe(0);
    expect(pickColorIndex([1, 0, 0, 0, 0, 0, 0, 0])).toBe(1);
    expect(pickColorIndex([2, 2, 1, 1, 2, 2, 2, 2])).toBe(2);
    expect(pickColorIndex([3, 3, 3, 3, 3, 3, 3, 2])).toBe(7);
    expect(pickColorIndex([1, 1, 1])).toBe(3);   // missing entries count as unused
  });

  it('validates colour indices', () => {
    expect(indices.every(isColorIndex)).toBe(true);
    expect([-1, 8, 1.5, '1', null].some(isColorIndex)).toBe(false);
    expect(ColorIndexSchema.safeParse(7).success).toBe(true);
    expect(ColorIndexSchema.safeParse(8).success).toBe(false);
  });
});
