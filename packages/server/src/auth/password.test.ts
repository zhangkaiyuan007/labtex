import { timingSafeEqual } from 'node:crypto';
import { TEMP_PASSWORD_LENGTH } from '@labtex/shared';
import { describe, expect, test, vi } from 'vitest';
import { passwordHash } from '../testing/factories.ts';
import { generateTempPassword, hashPassword, parsePasswordHash, verifyPassword } from './password.ts';

// Spy on the comparison: verification must go through timingSafeEqual (§11 WP1 acceptance).
vi.mock('node:crypto', async importOriginal => {
  const real = await importOriginal<typeof import('node:crypto')>();
  return { ...real, timingSafeEqual: vi.fn(real.timingSafeEqual) };
});

describe('scrypt passwords (§4.2)', () => {
  test("hash format is 'scrypt$16384$8$1$<salt b64>$<hash b64>' with a 16-byte salt and a 64-byte key", async () => {
    const h = await hashPassword('correct horse battery');
    const m = /^scrypt\$16384\$8\$1\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(h);
    expect(m).not.toBeNull();
    expect(Buffer.from(m![1]!, 'base64')).toHaveLength(16);
    expect(Buffer.from(m![2]!, 'base64')).toHaveLength(64);
    // A new salt every time.
    expect(await hashPassword('correct horse battery')).not.toBe(h);
  });

  test('round trip: the right password verifies, a wrong one does not; compared with timingSafeEqual', async () => {
    const h = await hashPassword('密码 with 中文 and spaces');
    vi.mocked(timingSafeEqual).mockClear();
    expect(await verifyPassword('密码 with 中文 and spaces', h)).toBe(true);
    expect(await verifyPassword('密码 with 中文 and space', h)).toBe(false);
    expect(await verifyPassword('', h)).toBe(false);
    expect(vi.mocked(timingSafeEqual)).toHaveBeenCalledTimes(3);
  });

  test('hashes written by the test factories (same format) verify', async () => {
    expect(await verifyPassword('factory-password', passwordHash('factory-password'))).toBe(true);
    expect(await verifyPassword('other', passwordHash('factory-password'))).toBe(false);
  });

  test('malformed or out-of-bounds stored values never match and never throw', async () => {
    const good = await hashPassword('x'.repeat(12));
    const [, , , , salt, key] = good.split('$');
    for (const bad of [
      '', 'plain', 'bcrypt$2b$10$abc', `scrypt$16384$8$1$${salt}`, `scrypt$16383$8$1$${salt}$${key}`,
      `scrypt$${1 << 22}$8$1$${salt}$${key}`, `scrypt$16384$0$1$${salt}$${key}`, `scrypt$16384$8$99$${salt}$${key}`,
      `scrypt$16384$8$1$$${key}`, `scrypt$16384$8$1$${salt}$`,
    ]) {
      expect(parsePasswordHash(bad), bad).toBeNull();
      expect(await verifyPassword('x'.repeat(12), bad), bad).toBe(false);
    }
  });

  test('the parameters are read from the stored string', async () => {
    const parsed = parsePasswordHash(passwordHash('p'));
    expect(parsed).toMatchObject({ N: 16384, r: 8, p: 1 });
    expect(parsed!.key).toHaveLength(64);
  });
});

describe('temporary passwords (admin reset, §4.2 item 8)', () => {
  test(`${TEMP_PASSWORD_LENGTH} characters without look-alikes, different every time`, () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const p = generateTempPassword();
      expect(p).toHaveLength(TEMP_PASSWORD_LENGTH);
      expect(p).toMatch(/^[A-HJ-NP-Za-km-z2-9]+$/);
      seen.add(p);
    }
    expect(seen.size).toBe(200);
  });
});
