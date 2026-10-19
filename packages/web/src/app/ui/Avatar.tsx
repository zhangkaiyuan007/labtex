// Avatar and AvatarStack (DESIGN §4.4). A coloured circle in the person's user colour (data-ucolor →
// var(--u)) with initials in --lt-user-on. Decorations: online dot (24/32/40), "editing" ring (32/40),
// idle dimming (in stacks). Photos are v2 (ARCH §0.4).

import type { ColorIndex } from '@labtex/shared';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import './Avatar.css';
import { avatarInitials, initialsCount } from './initials.ts';
import { cx } from './internal.ts';
import { Tooltip } from './Tooltip.tsx';

export type AvatarSize = 16 | 20 | 24 | 32 | 40 | 64;

export interface AvatarPerson {
  /** User id; used as React key in stacks. */
  id: number;
  name: string;
  colorIndex: ColorIndex;
}

export interface AvatarProps {
  user: Pick<AvatarPerson, 'name' | 'colorIndex'>;
  size?: AvatarSize;
  /** Green online dot (24, 32 and 40 only, DESIGN §4.4). */
  online?: boolean;
  /** Ring in the person's colour: "editing right now" (32 and 40, list avatars). */
  editing?: boolean;
  /** Dimmed: present but idle (lastInputAt older than editor.activeThresholdMs). */
  idle?: boolean;
  /** Hide from assistive technology (inside a labelled stack, or next to the visible name). */
  decorative?: boolean;
  className?: string;
  style?: CSSProperties;
}

export function Avatar({ user, size = 24, online = false, editing = false, idle = false, decorative = false, className, style }: AvatarProps) {
  const a11y = decorative ? { 'aria-hidden': true as const } : { role: 'img', 'aria-label': user.name };
  return (
    <span
      className={cx('lt-avatar', className)}
      data-ucolor={user.colorIndex}
      data-size={size}
      data-editing={(editing && size >= 32) || undefined}
      data-idle={idle || undefined}
      style={style}
      {...a11y}
    >
      <span className="lt-avatar-initials">{avatarInitials(user.name, initialsCount(size))}</span>
      {online && (size === 24 || size === 32 || size === 40) && <span className="lt-avatar-online" />}
    </span>
  );
}

export interface StackPerson extends AvatarPerson {
  idle?: boolean;
  editing?: boolean;
}

export interface AvatarStackProps {
  /** Most recently active first: the first is leftmost and on top (DESIGN §4.4). */
  users: readonly StackPerson[];
  size?: 16 | 20 | 24 | 32;
  /**
   * Visible slots including the "+N" circle: with more people than `max`, `max − 1` avatars and "+N"
   * are shown (top bar 5 → 4 + "+N"; list rows 3; recent-conversation table 5 for 4 + "+N").
   */
  max?: number;
  /** One accessible label for the whole group, e.g. "张三、李四 等 3 人正在编辑 §3.2". */
  label: string;
  /** Recent-conversation table: later avatars overlap earlier ones and "+N" comes first (DESIGN §2.2). */
  direction?: 'first-on-top' | 'last-on-top';
  /** Avatar tooltip text; default is the name. */
  tooltip?: (u: StackPerson) => ReactNode;
  onAvatarClick?: (u: StackPerson, e: MouseEvent) => void;
  onMoreClick?: (e: MouseEvent) => void;
  /** Extra data-testid per avatar (ARCH §8.10), e.g. u => T.presenceAvatar(u.id). */
  avatarTestId?: (u: StackPerson) => string;
  className?: string;
}

/** Splits `users` into the visible ones and the overflow count for a stack of `max` slots. */
export function stackSlots<U>(users: readonly U[], max: number): { visible: readonly U[]; more: number } {
  const slots = Math.max(1, Math.floor(max));
  if (users.length <= slots) return { visible: users, more: 0 };
  const visible = users.slice(0, Math.max(1, slots - 1));
  return { visible, more: users.length - visible.length };
}

export function AvatarStack({
  users,
  size = 24,
  max = 5,
  label,
  direction = 'first-on-top',
  tooltip,
  onAvatarClick,
  onMoreClick,
  avatarTestId,
  className,
}: AvatarStackProps) {
  const { visible, more } = stackSlots(users, max);
  const moreChip = more > 0 && (
    <MoreChip key="more" size={size} count={more} onClick={onMoreClick} />
  );
  const avatars = visible.map((u, i) => {
    const z = direction === 'first-on-top' ? visible.length - i : i + 1;
    const avatar = (
      <Avatar user={u} size={size} idle={u.idle} editing={u.editing} decorative />
    );
    const content = onAvatarClick ? (
      <button
        type="button"
        className="lt-stack-item"
        style={{ zIndex: z }}
        aria-label={u.name}
        data-testid={avatarTestId?.(u)}
        onClick={e => onAvatarClick(u, e)}
      >
        {avatar}
      </button>
    ) : (
      <span className="lt-stack-item" style={{ zIndex: z }} data-testid={avatarTestId?.(u)}>
        {avatar}
      </span>
    );
    return (
      <Tooltip key={u.id} content={tooltip ? tooltip(u) : u.name} describe={false}>
        {content}
      </Tooltip>
    );
  });
  return (
    <span
      className={cx('lt-stack', className)}
      data-size={size}
      role={onAvatarClick ? 'group' : 'img'}
      aria-label={label}
    >
      {direction === 'last-on-top' && moreChip}
      {avatars}
      {direction === 'first-on-top' && moreChip}
    </span>
  );
}

function MoreChip({ size, count, onClick }: { size: number; count: number; onClick?: (e: MouseEvent) => void }) {
  const text = `+${count}`;
  return onClick ? (
    <button type="button" className="lt-stack-item lt-stack-more" data-size={size} aria-label={`另外 ${count} 人`} onClick={onClick}>
      {text}
    </button>
  ) : (
    <span className="lt-stack-item lt-stack-more" data-size={size} aria-hidden="true">
      {text}
    </span>
  );
}
