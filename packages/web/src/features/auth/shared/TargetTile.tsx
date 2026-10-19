// The invite target's tile (DESIGN §1.4 shapes, §2.1 目标卡): a paper is a "document tile" (radius 6, the
// top-right 25% folded) with a two-character abbreviation; a channel or the group is a squircle with its
// first character. Object colours (DESIGN §3.5) are a gradient --o-top → --o.
//
// DESIGN §3.5 colours a paper by a hash of its id over the first five object colours; there is no stored
// channel colour (ARCH §3.3), so channels use the same id hash and the group uses grey. The hash is the
// app's one (app/object-color.ts), so the card shows the colour the rest of the app shows.

import type { InviteKind } from '@labtex/shared';
import { objectColorOf } from '../../../app/object-color.ts';
import { avatarInitials } from '../../../app/ui/index.ts';
import './TargetTile.css';

/** DESIGN §3.5: one of the first five object colours by a hash of the id, as everywhere else. */
export const objectColor = objectColorOf;

/** "主稿 v3" → "主稿"; "Thesis draft" → "TD". */
export function tileAbbreviation(name: string, count: 1 | 2): string {
  const compact = name.trim();
  if (compact === '') return '?';
  if (/\p{Script=Han}/u.test(compact)) return Array.from(compact.replace(/\s+/g, '')).slice(0, count).join('');
  return avatarInitials(compact, count);
}

export interface TargetTileProps {
  kind: InviteKind;
  id: number | null;
  name: string;
  size?: 40;
}

export function TargetTile({ kind, id, name, size = 40 }: TargetTileProps) {
  const color = kind === 'site' || id === null ? 'grey' : objectColor(id);
  return (
    <span className="lt-tile" data-shape={kind === 'project' ? 'document' : 'squircle'} data-ocolor={color} data-size={size} aria-hidden="true">
      {tileAbbreviation(name, kind === 'project' ? 2 : 1)}
    </span>
  );
}
