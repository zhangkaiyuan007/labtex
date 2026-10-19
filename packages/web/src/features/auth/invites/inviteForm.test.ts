import type { InviteView } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import {
  defaultExpiry, describeInvite, expiryHours, expiryOptions, isoDate, lastExpiryDate, lifetimeText, maxUses, regenerateRequest,
} from './inviteForm.ts';

const HOUR = 3_600_000;
const NOW = new Date(2026, 9, 15, 12, 0).getTime();

const invite = (over: Partial<InviteView> = {}): InviteView => ({
  id: 1, kind: 'project', targetId: 7, targetName: '主稿', role: 'editor', expiresAt: NOW + 6 * 24 * HOUR, maxUses: null, useCount: 1,
  createdBy: 1, createdAt: NOW - HOUR, revoked: false, note: '给王五的', ...over,
});

describe('lifetime choices (DESIGN §2.8)', () => {
  test('presets above the admin maximum are not offered; below a day the maximum itself is; the custom date always is', () => {
    expect(expiryOptions(720).map(o => o.label)).toEqual(['1 天', '7 天', '30 天', '自定义日期']);
    expect(expiryOptions(100).map(o => o.label)).toEqual(['1 天', '自定义日期']);
    expect(expiryOptions(12).map(o => o.label)).toEqual(['12 小时', '自定义日期']);
    expect(defaultExpiry(720)).toBe('7d');
    expect(defaultExpiry(100)).toBe('1d');
    expect(defaultExpiry(12)).toBe('max');
    expect(expiryHours('max', '', 12, NOW)).toEqual({ ok: true, value: 12 });
    expect([lifetimeText(720), lifetimeText(12), lifetimeText(100)]).toEqual(['30 天', '12 小时', '100 小时']);
  });

  test('hours to send', () => {
    expect(expiryHours('7d', '', 720, NOW)).toEqual({ ok: true, value: 168 });
    // A date means the end of that local day.
    expect(expiryHours('custom', '2026-10-16', 720, NOW)).toEqual({ ok: true, value: 36 });
    expect(expiryHours('custom', '', 720, NOW)).toEqual({ ok: false, error: '请选择日期' });
    expect(expiryHours('custom', '2026-10-14', 720, NOW)).toEqual({ ok: false, error: '日期不能早于今天' });
    expect(expiryHours('custom', '2026-12-31', 720, NOW)).toEqual({ ok: false, error: '有效期最长 30 天' });
  });

  test('every date the picker offers is accepted; the last one is cut to the maximum', () => {
    for (const at of [new Date(2026, 9, 15, 0, 30).getTime(), new Date(2026, 9, 15, 10, 0).getTime(), new Date(2026, 9, 15, 23, 30).getTime()]) {
      for (const max of [720, 100, 24, 12, 1]) {
        const last = lastExpiryDate(max, at);
        expect(expiryHours('custom', last, max, at)).toEqual({ ok: true, value: max });
        const today = expiryHours('custom', isoDate(at), max, at);
        expect(today.ok && today.value >= 1 && today.value <= max).toBe(true);
      }
    }
    // 10:00 with a 12-hour maximum: today is also the last date offered (it ends in 14 h → 12); tomorrow is refused.
    const ten = new Date(2026, 9, 15, 10, 0).getTime();
    expect(lastExpiryDate(12, ten)).toBe('2026-10-15');
    expect(expiryHours('custom', '2026-10-15', 12, ten)).toEqual({ ok: true, value: 12 });
    expect(expiryHours('custom', '2026-10-16', 12, ten)).toEqual({ ok: false, error: '有效期最长 12 小时' });
  });

  test('uses', () => {
    expect(maxUses('unlimited', '')).toEqual({ ok: true, value: null });
    expect(maxUses('5', '')).toEqual({ ok: true, value: 5 });
    expect(maxUses('custom', '12')).toEqual({ ok: true, value: 12 });
    expect(maxUses('custom', '0').ok).toBe(false);
    expect(maxUses('custom', '1.5').ok).toBe(false);
  });
});

describe('regenerate and the active-link line', () => {
  test('regenerate keeps role and note, with the remaining lifetime and uses', () => {
    expect(regenerateRequest(invite({ maxUses: 5, useCount: 2 }), 720, NOW)).toEqual({
      kind: 'project', targetId: 7, role: 'editor', expiresInHours: 144, maxUses: 3, note: '给王五的',
    });
    expect(regenerateRequest(invite({ kind: 'site', targetId: null, role: 'member', note: null }), 720, NOW))
      .toEqual({ kind: 'site', role: 'member', expiresInHours: 144, maxUses: null });
  });

  test('regenerate cuts the remaining lifetime to a maximum the admin lowered since', () => {
    expect(regenerateRequest(invite({ expiresAt: NOW + 600 * HOUR }), 168, NOW).expiresInHours).toBe(168);
    expect(regenerateRequest(invite({ expiresAt: NOW + 10 * 60_000 }), 168, NOW).expiresInHours).toBe(1);
  });

  test('"编辑者 · 剩 6 天 · 已用 1 次 · 给王五的" / "查看者 · 剩 29 天 · 已用 0/5 次"', () => {
    expect(describeInvite(invite(), NOW)).toBe('编辑者 · 剩 6 天 · 已用 1 次 · 给王五的');
    expect(describeInvite(invite({ role: 'viewer', expiresAt: NOW + 29 * 24 * HOUR, maxUses: 5, useCount: 0, note: null }), NOW))
      .toBe('查看者 · 剩 29 天 · 已用 0/5 次');
    expect(describeInvite(invite({ kind: 'site', role: 'admin', note: null }), NOW)).toBe('管理员 · 剩 6 天 · 已用 1 次');
  });
});
