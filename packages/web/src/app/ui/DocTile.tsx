// A paper's document tile (DESIGN §1.4 shapes, §3.5 colours): radius 6, the top-right 25% folded, the object
// colour of the paper's id (app/object-color.ts) as a gradient, and its abbreviation: two characters from
// 32 px, one up to 24 px (DESIGN §4.2 "20px 文档图块 + 首字"; two would collide with the fold), none at 16.
// Shared by every feature that shows papers (channels, /projects), so they agree on shape and colour.

import { objectColorOf } from '../object-color.ts';
import './DocTile.css';

export type DocTileSize = 16 | 20 | 24 | 32 | 36 | 40 | 48 | 64;

/** Two-character abbreviation of a paper title for its document tile ("ACL 主稿" → "AC", "主稿 v3" → "主稿"). */
export function paperAbbrev(title: string): string {
  const t = title.trim();
  if (/^[\p{Script=Han}]/u.test(t)) return Array.from(t.replace(/\s+/g, '')).slice(0, 2).join('');
  const words = t.split(/[\s_-]+/).filter(Boolean);
  if (words.length >= 2) return (Array.from(words[0]!)[0]! + Array.from(words[1]!)[0]!).toUpperCase();
  return Array.from(t).slice(0, 2).join('').toUpperCase() || '··';
}

export function DocTile({ projectId, title, size = 32, live = false }: { projectId: number; title: string; size?: DocTileSize; live?: boolean }) {
  return (
    <span className="lt-doc-tile" data-size={size} data-ocolor={objectColorOf(projectId)} data-live={live || undefined} aria-hidden="true">
      {size < 20 ? '' : size <= 24 ? (Array.from(paperAbbrev(title))[0] ?? '') : paperAbbrev(title)}
    </span>
  );
}
