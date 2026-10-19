// @-mentions in comment bodies (ARCH §8.7 "批注里的 @"). A mention is `@username` (the username rule of
// shared/schemas.ts: lower-case letters, digits and _ . -, starting with a letter or digit) that is not
// glued to a preceding word character, so `bob@example.com` mentions nobody. A sentence-ending '.', '-' or
// '_' right after a name is tolerated: `@bob.` tries `bob.` first and then `bob`.

import type { Db } from '../contracts.ts';

const MENTION_RE = /(?<![\p{L}\p{N}_@])@([a-z0-9][a-z0-9_.-]{0,40})/giu;

/** Candidate usernames in order of first appearance, lower-cased, each with its trimmed variants. */
export function mentionCandidates(body: string): string[][] {
  const out: string[][] = [];
  const seen = new Set<string>();
  for (const m of body.matchAll(MENTION_RE)) {
    const raw = m[1]!.toLowerCase();
    if (seen.has(raw)) continue;
    seen.add(raw);
    const variants = [raw];
    for (let s = raw; /[._-]$/.test(s); ) {
      s = s.slice(0, -1);
      if (s.length >= 2) variants.push(s);
    }
    out.push(variants);
  }
  return out;
}

/**
 * Ids of the enabled users mentioned in `body`, in order of first mention, without duplicates. For each
 * mention the longest variant that names an existing user wins.
 */
export function resolveMentions(db: Db, body: string): number[] {
  const ids: number[] = [];
  for (const variants of mentionCandidates(body)) {
    for (const name of variants) {
      const u = db.get<{ id: number }>(`SELECT id FROM users WHERE username = ? AND disabled_at IS NULL`, name);
      if (u) {
        if (!ids.includes(u.id)) ids.push(u.id);
        break;
      }
    }
  }
  return ids;
}
