import { describe, expect, test } from 'vitest';
import {
  describeDevice, formatDateTime, formatExpiry, formatKbps, formatMs, formatRelative, formatRemaining, groupDigits,
} from './format.ts';
import { alreadyMemberText, inviteRoleOptions, roleDescription, roleLabel } from './roles.ts';

const NOW = new Date(2026, 9, 15, 15, 30).getTime();
const at = (d: number, h: number, m: number) => new Date(2026, 9, d, h, m).getTime();

describe('times (DESIGN §2.1, §2.8, §2.9)', () => {
  test('relative times', () => {
    expect(formatRelative(NOW - 20_000, NOW)).toBe('刚刚');
    expect(formatRelative(NOW - 2 * 60_000, NOW)).toBe('2 分钟前');
    expect(formatRelative(at(15, 9, 0), NOW)).toBe('6 小时前');
    expect(formatRelative(at(14, 22, 41), NOW)).toBe('昨天 22:41');
    expect(formatRelative(at(10, 8, 0), NOW)).toBe('5 天前');
    expect(formatRelative(at(1, 8, 0), NOW)).toBe('10 月 1 日');
    expect(formatRelative(new Date(2025, 11, 30).getTime(), NOW)).toBe('2025 年 12 月 30 日');
  });

  test('expiry and remaining lifetime', () => {
    expect(formatExpiry(at(22, 15, 30), NOW)).toBe('7 天后过期（10 月 22 日 15:30）');
    expect(formatExpiry(NOW - 1, NOW)).toBe('已过期');
    expect(formatRemaining(NOW + 5 * 3_600_000, NOW)).toBe('剩 5 小时');
    expect(formatRemaining(NOW + 90_000, NOW)).toBe('剩 2 分钟');
    expect(formatDateTime(at(21, 18, 0))).toBe('2026-10-21 18:00:00');
  });
});

describe('numbers', () => {
  test('rates, round trips and digit groups', () => {
    expect(formatKbps(12_400)).toBe('12.4 Mbps');
    expect(formatKbps(1000)).toBe('1.0 Mbps');
    expect(formatKbps(820.4)).toBe('820 kbps');
    expect(formatMs(161.6)).toBe('162 ms');
    expect(groupDigits(86_400)).toBe('86 400');
    expect(groupDigits(0.5)).toBe('0.5');
    expect(groupDigits(1_048_576)).toBe('1 048 576');
  });
});

describe('devices (DESIGN §2.9 登录设备)', () => {
  test.each([
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36', 'Chrome · Linux'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36 Edg/141.0', 'Edge · Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', 'Safari · macOS'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 'Safari · iOS'],
    ['Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36', 'Chrome · Android'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:142.0) Gecko/20100101 Firefox/142.0', 'Firefox · Linux'],
  ])('%s', (ua, expected) => {
    expect(describeDevice(ua)).toBe(expected);
  });

  test('unknown or missing', () => {
    expect(describeDevice(null)).toBe('未知设备');
    expect(describeDevice('curl/8.10.1')).toBe('curl/8.10.1');
  });
});

describe('roles (DESIGN §2.1 角色说明文案, §2.8)', () => {
  test('project invites offer at most the inviter’s role, never owner', () => {
    expect(inviteRoleOptions('project', 'owner').map(r => r.value)).toEqual(['editor', 'commenter', 'viewer']);
    expect(inviteRoleOptions('project', 'commenter').map(r => r.value)).toEqual(['commenter', 'viewer']);
    expect(inviteRoleOptions('site').map(r => r.label)).toEqual(['管理员', '成员']);
  });

  test('labels and texts', () => {
    expect(roleLabel('editor')).toBe('编辑者');
    expect(roleLabel('admin')).toBe('管理员');
    expect(roleDescription('project', 'commenter')).toBe('正文只读；可以加批注、回复批注。');
    expect(alreadyMemberText('project', 'editor')).toBe('你已经是这篇论文的编辑者');
    expect(alreadyMemberText('channel', 'member')).toBe('你已经是这个频道的成员');
  });
});
