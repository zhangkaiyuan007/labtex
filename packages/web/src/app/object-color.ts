// Object colours of papers and channels (DESIGN §3.5): a stable hash of the id over the first five object
// colours, so every reader sees the same paper or channel in the same colour on every page (the topic panel,
// the right column, the workspace, the quick switcher, the invite card). Shared by the features that draw
// them; never re-implemented per feature (the invite card once used the low bits and disagreed).

/** The five object colours papers and topics rotate through; grey is kept for "general" and unknowns. */
export const OBJECT_COLORS = ['blue', 'orange', 'violet', 'green', 'rose'] as const;
export type ObjectColor = (typeof OBJECT_COLORS)[number] | 'grey';

/**
 * Fibonacci hashing: multiply by 2^32/φ and take the *high* bits, so neighbouring ids land far apart.
 * (The low bits modulo 5 cluster: 2654435761 ≡ 1 and 2^32 ≡ 1 (mod 5), so ids 1 and 2 both gave index 1.)
 */
export function hashIndex(id: number, n: number): number {
  return Math.floor(((Math.imul(id, 0x9e3779b1) >>> 0) / 2 ** 32) * n);
}

/** A paper's or a channel's colour, from its id. */
export function objectColorOf(id: number): (typeof OBJECT_COLORS)[number] {
  return OBJECT_COLORS[hashIndex(id, OBJECT_COLORS.length)]!;
}
