// Role label (DESIGN §4.0): 20 high, radius 4, 12/16 500, muted background, a 12px Lucide icon per role.
// The 24-high size is the role badge of the invite page (DESIGN §2.1). Viewers get no label in chat.

import type { ProjectRole } from '@labtex/shared';
import { Eye, KeyRound, MessageSquare, Pencil, type LucideIcon } from 'lucide-react';
import './RoleBadge.css';
import { cx } from './internal.ts';

/** Role names as DESIGN §2.1 writes them. */
export const ROLE_LABELS: Readonly<Record<ProjectRole, string>> = {
  owner: '所有者',
  editor: '编辑者',
  commenter: '评论者',
  viewer: '查看者',
};

const ROLE_ICONS: Readonly<Record<ProjectRole, LucideIcon>> = {
  owner: KeyRound,
  editor: Pencil,
  commenter: MessageSquare,
  viewer: Eye,
};

export interface RoleBadgeProps {
  role: ProjectRole;
  size?: 'md' | 'lg';
  /** In chat, viewers carry no label (DESIGN §4.0). */
  context?: 'chat' | 'default';
  className?: string;
}

export function RoleBadge({ role, size = 'md', context = 'default', className }: RoleBadgeProps) {
  if (context === 'chat' && role === 'viewer') return null;
  const Icon = ROLE_ICONS[role];
  return (
    <span className={cx('lt-role', className)} data-size={size} data-role={role}>
      <Icon className="lt-role-icon" aria-hidden="true" />
      {ROLE_LABELS[role]}
    </span>
  );
}
