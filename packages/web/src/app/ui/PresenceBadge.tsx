// Presence badge on file-tree and outline rows (DESIGN §4.5): up to three 16px avatars (more → "+N") of
// the people whose presence is on that row, never including me. The person I follow gets an accent
// ring. One tooltip lists everyone ("张三 · 正在编辑（12 秒前）"). Clicking an avatar follows that person;
// clicking "+N" asks for the full list. Optional markers on the same row: the compile error count pill
// and the main-file dot. On file tabs the `dots` variant shows 6px colour dots instead of avatars.
// The tooltip also opens when keyboard focus reaches one of the avatar buttons, and every button's hit
// area is at least 24 × 24 (44 × 44 on touch screens) although the avatar is 16.
//
// The caller decides who belongs on the row (fileId and section matching, ARCH §5.3, DESIGN §4.5);
// this component only displays them.

import type { ColorIndex } from '@labtex/shared';
import { useEffect, useState } from 'react';
import { formatElapsed, joinNames } from '../format.ts';
import { serverNow } from '../server-clock.ts';
import { useSession } from '../stores/session.ts';
import { Avatar } from './Avatar.tsx';
import { cx, readTimeToken } from './internal.ts';
import './PresenceBadge.css';
import { Tooltip } from './Tooltip.tsx';

export interface PresencePerson {
  userId: number;
  name: string;
  colorIndex: ColorIndex;
  mode: 'editing' | 'viewing' | 'idle';
  lastInputAt: number;
}

export interface PresenceBadgeProps {
  people: readonly PresencePerson[];
  /** The user I am following, if any (gets the accent ring). */
  followingId?: number | null;
  /** Left out of the badge; defaults to the signed-in user. */
  selfId?: number | null;
  variant?: 'avatars' | 'dots';
  onFollow?: (userId: number) => void;
  onShowAll?: () => void;
  /** Compile errors on this row (DESIGN §4.5, labtex addition); 0 hides the pill. */
  errorCount?: number;
  /** Main-file dot with the tooltip "主文件". */
  isMain?: boolean;
  /** data-testid per avatar (ARCH §8.10), e.g. id => T.fileAvatar(path, id). */
  avatarTestId?: (userId: number) => string;
  /** Overrides the computed accessible label. */
  label?: string;
  /** Clock for the tooltip's "N 秒前" (tests); default the server's (people's lastInputAt is server-stamped). */
  now?: () => number;
  className?: string;
}

const MAX_SLOTS = 3;
const EXIT_MS = 150;

/** One tooltip line per person (DESIGN §4.5). */
export function presenceLine(p: PresencePerson, now: number): string {
  const ago = formatElapsed(now - p.lastInputAt);
  return p.mode === 'editing' ? `${p.name} · 正在编辑（${ago}前）` : `${p.name} · 光标在这里（${ago}没动）`;
}

/**
 * Keeps people that just left for the 150 ms fade-out (DESIGN §4.5) and marks them `leaving`.
 * Moving from one row to another is not animated: each row simply gains or loses a person.
 * Tracked by the list of ids, since callers usually pass a freshly filtered array on every render.
 */
function useLeaving(people: readonly PresencePerson[]): (PresencePerson & { leaving?: boolean })[] {
  const ids = people.map(p => p.userId).join(',');
  const [seen, setSeen] = useState({ ids, people, leaving: [] as readonly PresencePerson[] });
  if (seen.ids !== ids) {
    // Adjusting state during render: React's documented pattern for deriving state from changed props.
    const present = new Set(people.map(p => p.userId));
    const gone = seen.people.filter(p => !present.has(p.userId) && !seen.leaving.some(l => l.userId === p.userId));
    setSeen({ ids, people, leaving: [...seen.leaving.filter(p => !present.has(p.userId)), ...gone] });
  }
  useEffect(() => {
    if (seen.leaving.length === 0) return;
    const t = setTimeout(() => setSeen(s => ({ ...s, leaving: [] })), readTimeToken('--lt-dur-fast', EXIT_MS));
    return () => clearTimeout(t);
  }, [seen.leaving]);
  return [...people, ...seen.leaving.map(p => ({ ...p, leaving: true }))];
}

export function PresenceBadge({
  people,
  followingId = null,
  selfId,
  variant = 'avatars',
  onFollow,
  onShowAll,
  errorCount = 0,
  isMain = false,
  avatarTestId,
  label,
  now = serverNow,
  className,
}: PresenceBadgeProps) {
  const meId = useSession(s => s.me?.id ?? null);
  const self = selfId === undefined ? meId : selfId;
  const others = people.filter(p => p.userId !== self);
  const shown = useLeaving(others);
  const present = shown.filter(p => !p.leaving);

  // Three slots; with more people, two avatars and "+N". People fading out follow the visible ones.
  const slots = present.length > MAX_SLOTS ? MAX_SLOTS - 1 : MAX_SLOTS;
  const visible = [...present.slice(0, slots), ...shown.filter(p => p.leaving)];
  const more = Math.max(0, present.length - slots);

  const t = now();
  const tooltip = present.map(p => presenceLine(p, t)).join('\n');
  const aria = label ?? (present.length ? `${joinNames(present.map(p => p.name))} 在这里` : undefined);

  return (
    <span className={cx('lt-presence', className)} data-variant={variant}>
      {shown.length > 0 && (
        <Tooltip content={tooltip} describe={false} disabled={present.length === 0}>
          <span className="lt-presence-people" role="group" aria-label={aria}>
            {visible.map((p, i) =>
              variant === 'dots' ? (
                <span
                  key={p.userId}
                  className="lt-presence-dot"
                  data-ucolor={p.colorIndex}
                  data-leaving={p.leaving || undefined}
                  aria-hidden="true"
                />
              ) : (
                <button
                  key={p.userId}
                  type="button"
                  className="lt-presence-item"
                  style={{ zIndex: visible.length - i }}
                  data-leaving={p.leaving || undefined}
                  data-following={p.userId === followingId || undefined}
                  data-testid={avatarTestId?.(p.userId)}
                  aria-label={`跟随 ${p.name}`}
                  tabIndex={p.leaving ? -1 : undefined}
                  onClick={() => onFollow?.(p.userId)}
                >
                  <Avatar user={p} size={16} decorative />
                </button>
              ),
            )}
            {more > 0 && variant === 'avatars' && (
              <button type="button" className="lt-presence-item lt-presence-more" aria-label={`另外 ${more} 人`} onClick={() => onShowAll?.()}>
                +{more}
              </button>
            )}
          </span>
        </Tooltip>
      )}
      {errorCount > 0 && (
        <span className="lt-presence-errors" role="img" aria-label={`${errorCount} 个编译错误`}>
          {errorCount > 99 ? '99+' : errorCount}
        </span>
      )}
      {isMain && (
        <Tooltip content="主文件" describe={false}>
          <span className="lt-presence-main" role="img" aria-label="主文件" />
        </Tooltip>
      )}
    </span>
  );
}
