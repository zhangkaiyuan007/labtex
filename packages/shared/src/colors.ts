// User colours (ARCH §8.11, DESIGN §3.4). Every user owns one colour index 0–7, used everywhere that
// person appears: editor caret, selection and name tag, chat name, avatar, presence badges. Colour values
// live only in tokens.css (`--lt-user-N`, one value per theme); TS hands out CSS variables so a person
// follows the active theme. The only hex copy is userHex(), the fallback for y-codemirror.next should it
// reject CSS variables (§5.3, UNVERIFIED); a unit test keeps it equal to DESIGN §3.11 / tokens.css.

import { z } from 'zod';
import type { ColorIndex } from './types.ts';

export const COLOR_COUNT = 8;

export const ColorIndexSchema: z.ZodType<ColorIndex> = z.literal([0, 1, 2, 3, 4, 5, 6, 7]);

export function isColorIndex(v: unknown): v is ColorIndex {
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) < COLOR_COUNT;
}

/** 写进 awareness 的 user.color / colorLight（§5.3）：CSS 变量，跟随当前主题 */
export function awarenessColors(i: ColorIndex): { color: string; colorLight: string } {
  return { color: `var(--lt-user-${i})`,
           colorLight: `color-mix(in srgb, var(--lt-user-${i}) var(--lt-user-sel-alpha), transparent)` };
}

/**
 * 注册时的默认色号：使用人数最少的色号，平局取最小（counts[i] = 当前用这个色号的未禁用用户数）.
 * Missing entries count as 0, so `pickColorIndex([])` is 0 and a short array prefers the unused tail.
 */
export function pickColorIndex(counts: readonly number[]): ColorIndex {
  let best = 0;
  for (let i = 1; i < COLOR_COUNT; i++) {
    if ((counts[i] ?? 0) < (counts[best] ?? 0)) best = i;
  }
  return best as ColorIndex;
}

/** DESIGN §3.4 table: [light, dark] per colour index (red, orange, amber, green, teal, blue, violet, pink). */
const USER_HEX: readonly (readonly [light: string, dark: string])[] = [
  ['#bf3e34', '#fe8576'],
  ['#af5000', '#f68c4d'],
  ['#906301', '#da9c2d'],
  ['#017d07', '#59bd55'],
  ['#04796d', '#34baaa'],
  ['#216eb1', '#6caded'],
  ['#6559d6', '#9f9efe'],
  ['#bd3b5d', '#fc829a'],
];

/** y-codemirror.next 不接受 CSS 变量时的退路（§5.3 UNVERIFIED）：按当前主题返回 DESIGN §3.4 表里的 hex */
export function userHex(i: ColorIndex, theme: 'light' | 'dark'): string {
  const pair = USER_HEX[i];
  if (!pair) throw new RangeError(`colour index out of range: ${String(i)}`);
  return pair[theme === 'light' ? 0 : 1];
}
