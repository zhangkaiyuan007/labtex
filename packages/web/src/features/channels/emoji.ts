// The emoji table (ARCH §1.4: about 200 common emoji in a static JSON, no dependency) and the four preset
// reactions of the hover bar (DESIGN §2.3: 同意 / 已改 / 在看 / 有疑问).

import table from './emoji.json';

export interface EmojiEntry {
  /** The emoji itself. */
  e: string;
  /** Short English name, used after ":" in the composer. */
  n: string;
  /** Chinese keywords, space separated. */
  k: string;
  /** Picker category. */
  c: string;
}

export const EMOJI: readonly EmojiEntry[] = table as EmojiEntry[];

export const PRESET_REACTIONS = [
  { emoji: '👍', label: '同意' },
  { emoji: '✅', label: '已改' },
  { emoji: '👀', label: '在看' },
  { emoji: '❓', label: '有疑问' },
] as const;

export const EMOJI_CATEGORIES: readonly string[] = [...new Set(EMOJI.map(x => x.c))];

/** Entries whose name starts with, or whose keywords contain, `q` (names first); at most `limit`. */
export function searchEmoji(q: string, limit = 6): EmojiEntry[] {
  const s = q.trim().toLowerCase();
  if (s === '') return EMOJI.slice(0, limit);
  const prefix: EmojiEntry[] = [];
  const other: EmojiEntry[] = [];
  for (const x of EMOJI) {
    if (x.n.startsWith(s)) prefix.push(x);
    else if (x.n.includes(s) || x.k.split(' ').some(k => k.includes(s))) other.push(x);
  }
  return [...prefix, ...other].slice(0, limit);
}
