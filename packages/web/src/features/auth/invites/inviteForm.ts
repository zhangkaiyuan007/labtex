// The invite link generator's choices and texts (DESIGN §2.8): lifetime 1 天 / 7 天 / 30 天 / 自定义日期 (never
// beyond limits.inviteMaxHours; under 24 hours, where no preset fits, "N 小时" = the maximum), uses 不限 / 1 /
// 5 / 自定义, and "regenerate" = create with the same role, note and what is left of the lifetime (within
// today's maximum) and of the uses, then revoke the old link.

import type { CreateInvite, InviteView } from '@labtex/shared';
import { formatRemaining } from '../shared/format.ts';
import { roleLabel } from '../shared/roles.ts';

const HOUR = 3_600_000;

/** 'max': the admin's maximum, offered only when it is below a day and no preset fits. */
export type ExpiryChoice = '1d' | '7d' | '30d' | 'max' | 'custom';
export type UsesChoice = 'unlimited' | '1' | '5' | 'custom';

const EXPIRY_PRESETS: ReadonlyArray<{ id: Exclude<ExpiryChoice, 'custom'>; label: string; hours: number }> = [
  { id: '1d', label: '1 天', hours: 24 },
  { id: '7d', label: '7 天', hours: 168 },
  { id: '30d', label: '30 天', hours: 720 },
];

/** "30 天" / "12 小时": the admin's maximum lifetime in words. */
export function lifetimeText(hours: number): string {
  return hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`;
}

/** The lifetime options allowed under the admin's maximum (the custom date is always offered). */
export function expiryOptions(maxHours: number): Array<{ value: ExpiryChoice; label: string }> {
  const presets = EXPIRY_PRESETS.filter(p => p.hours <= maxHours).map(p => ({ value: p.id, label: p.label }));
  return [
    ...(presets.length > 0 ? presets : [{ value: 'max' as const, label: lifetimeText(maxHours) }]),
    { value: 'custom', label: '自定义日期' },
  ];
}

/** 7 天 when allowed, else the longest preset that is, else the maximum. */
export function defaultExpiry(maxHours: number): ExpiryChoice {
  if (maxHours >= 168) return '7d';
  const fitting = EXPIRY_PRESETS.filter(p => p.hours <= maxHours);
  return fitting.at(-1)?.id ?? 'max';
}

export const USES_OPTIONS: ReadonlyArray<{ value: UsesChoice; label: string }> = [
  { value: 'unlimited', label: '不限' },
  { value: '1', label: '1 次' },
  { value: '5', label: '5 次' },
  { value: 'custom', label: '自定义' },
];

/** The local date of `at` as 'YYYY-MM-DD' (the value format of an <input type=date>). */
export function isoDate(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The last date the picker offers: the day on which the maximum lifetime ends. */
export function lastExpiryDate(maxHours: number, now = Date.now()): string {
  return isoDate(now + maxHours * HOUR);
}

/** 'YYYY-MM-DD' (an <input type=date>) → the end of that local day. */
function endOfDay(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const clampHours = (hours: number, maxHours: number) => Math.min(maxHours, Math.max(1, hours));

/**
 * The hours to send for a lifetime choice. A date means "until the end of that day", cut to the maximum:
 * every date the picker offers (today … lastExpiryDate) is accepted, the last one meaning "as long as allowed".
 */
export function expiryHours(choice: ExpiryChoice, customDate: string, maxHours: number, now = Date.now()): Parsed<number> {
  if (choice === 'max') return { ok: true, value: maxHours };
  if (choice !== 'custom') return { ok: true, value: EXPIRY_PRESETS.find(p => p.id === choice)!.hours };
  const end = endOfDay(customDate);
  if (end === null) return { ok: false, error: '请选择日期' };
  if (end <= now) return { ok: false, error: '日期不能早于今天' };
  if (end > endOfDay(lastExpiryDate(maxHours, now))!) return { ok: false, error: `有效期最长 ${lifetimeText(maxHours)}` };
  return { ok: true, value: clampHours(Math.ceil((end - now) / HOUR), maxHours) };
}

/** The max-uses value to send. */
export function maxUses(choice: UsesChoice, custom: string): Parsed<number | null> {
  if (choice === 'unlimited') return { ok: true, value: null };
  if (choice !== 'custom') return { ok: true, value: Number(choice) };
  const n = Number(custom);
  if (!Number.isInteger(n) || n < 1) return { ok: false, error: '请输入不小于 1 的整数' };
  return { ok: true, value: n };
}

/**
 * "Regenerate": the same role and note, the remaining lifetime and uses (DESIGN §2.8). The lifetime is cut to
 * the current maximum, which the admin may have lowered since the link was made.
 */
export function regenerateRequest(inv: InviteView, maxHours: number, now = Date.now()): CreateInvite {
  return {
    kind: inv.kind,
    ...(inv.targetId === null ? {} : { targetId: inv.targetId }),
    role: inv.role,
    expiresInHours: clampHours(Math.ceil((inv.expiresAt - now) / HOUR), maxHours),
    maxUses: inv.maxUses === null ? null : Math.max(1, inv.maxUses - inv.useCount),
    ...(inv.note ? { note: inv.note } : {}),
  };
}

/** One active link's line: "编辑者 · 剩 6 天 · 已用 1 次 · 给王五的" / "查看者 · 剩 29 天 · 已用 0/5 次". */
export function describeInvite(inv: InviteView, now = Date.now()): string {
  const uses = inv.maxUses === null ? `已用 ${inv.useCount} 次` : `已用 ${inv.useCount}/${inv.maxUses} 次`;
  return [roleLabel(inv.role), formatRemaining(inv.expiresAt, now), uses, inv.note].filter(Boolean).join(' · ');
}
