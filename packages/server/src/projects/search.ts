// Project-wide search (#97, ARCH §11 WP3): a literal substring over every text file, optionally
// case-sensitive, at most PROJECT_SEARCH_MAX_HITS hits. No user regular expressions: a pattern from a user
// could backtrack for minutes on core's single event loop (ReDoS, §12.1 R1). The case-insensitive match is
// an escaped literal with the `i` flag, which matches in linear time and keeps offsets into the original text.

import { PROJECT_SEARCH_MAX_HITS } from '@labtex/shared';
import type { DocService } from '../contracts.ts';

export interface SearchHit { fileId: number; path: string; line: number; column: number; preview: string }

/**
 * Characters of the line shown around a hit. A longer line is cut to a window that starts PREVIEW_BEFORE
 * characters before the hit (marked with a leading '…'), so the hit sits at a known offset of the preview:
 * `column - 1` without the '…', `PREVIEW_BEFORE + 1` with it. The search panel (web
 * features/projects/search) relies on that to highlight the right occurrence.
 */
export const PREVIEW_MAX = 160;
export const PREVIEW_BEFORE = 40;

// Only SyntaxCharacter and '/' may be escaped under the u flag.
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Lines are 1-based; columns are 1-based UTF-16 offsets (what the editor counts). */
export function searchProject(
  docs: Pick<DocService, 'getText'>,
  files: ReadonlyArray<{ id: number; path: string }>,
  q: string,
  caseSensitive: boolean,
  max = PROJECT_SEARCH_MAX_HITS,
): { hits: SearchHit[]; truncated: boolean } {
  const hits: SearchHit[] = [];
  const re = new RegExp(escapeRegExp(q), caseSensitive ? 'gu' : 'giu');
  for (const f of files) {
    const text = docs.getText(f.id);
    let lineNo = 0;
    for (const rawLine of text.split('\n')) {
      lineNo++;
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      re.lastIndex = 0;
      for (let m = re.exec(line); m !== null; m = re.exec(line)) {
        if (hits.length >= max) return { hits, truncated: true };
        hits.push({ fileId: f.id, path: f.path, line: lineNo, column: m.index + 1, preview: previewOf(line, m.index) });
        if (m[0].length === 0) re.lastIndex++;
      }
    }
  }
  return { hits, truncated: false };
}

export function previewOf(line: string, at: number): string {
  if (line.length <= PREVIEW_MAX) return line;
  const start = Math.max(0, at - PREVIEW_BEFORE);
  const end = start + PREVIEW_MAX;
  return `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
}
