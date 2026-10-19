// Password hashing (ARCH §4.2): scrypt with N = 16384, r = 8, p = 1, a 16-byte salt and a 64-byte key,
// stored as 'scrypt$16384$8$1$<salt base64>$<hash base64>' (users.password_hash, §3.3). Verification
// parses the parameters from the stored string, so hashes written with other parameters (a future
// upgrade, or the test factories) still verify, and compares with timingSafeEqual.
//
// scrypt runs on libuv's thread pool (the async API), so a login never blocks the event loop.

import { randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { TEMP_PASSWORD_LENGTH } from '@labtex/shared';

export const SCRYPT_N = 16384;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
const KEY_BYTES = 64;
const SALT_BYTES = 16;
const MAXMEM = 64 * 1024 * 1024;

/** Parameters accepted when verifying: anything outside these bounds is a corrupt or hostile row. */
const MAX_N = 1 << 20;
const MAX_R = 32;
const MAX_P = 16;
const MAX_MAXMEM = 512 * 1024 * 1024;

function scrypt(password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password.normalize('NFC'), salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** A new 'scrypt$N$r$p$salt$hash' string for `password`. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await scrypt(password, salt, KEY_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: MAXMEM });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

interface ParsedHash { N: number; r: number; p: number; salt: Buffer; key: Buffer }

/** Parses a stored hash; null when the string is not in the §3.3 format or its parameters are out of bounds. */
export function parsePasswordHash(stored: string): ParsedHash | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (!Number.isInteger(N) || N < 2 || N > MAX_N || (N & (N - 1)) !== 0) return null;
  if (!Number.isInteger(r) || r < 1 || r > MAX_R || !Number.isInteger(p) || p < 1 || p > MAX_P) return null;
  const salt = Buffer.from(parts[4]!, 'base64');
  const key = Buffer.from(parts[5]!, 'base64');
  if (salt.length < 8 || key.length < 16 || key.length > 128) return null;
  return { N, r, p, salt, key };
}

/**
 * Whether `password` matches `stored`. A malformed stored value never matches; the comparison of the
 * derived key is constant-time.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const h = parsePasswordHash(stored);
  if (!h) return false;
  // scrypt needs about 128·N·r·p bytes; leave headroom for the parameters a stored hash may carry.
  const maxmem = Math.min(MAX_MAXMEM, Math.max(MAXMEM, 256 * h.N * h.r * h.p));
  const key = await scrypt(password, h.salt, h.key.length, { N: h.N, r: h.r, p: h.p, maxmem });
  return timingSafeEqual(key, h.key);
}

let dummy: Promise<string> | null = null;

/**
 * A valid hash of a random password. Logins for unknown usernames verify against it, so an unknown name
 * costs the same scrypt time as a wrong password and response times do not reveal which names exist.
 */
export function dummyPasswordHash(): Promise<string> {
  dummy ??= hashPassword(randomBytes(24).toString('base64url'));
  return dummy;
}

/** Letters and digits without the look-alikes 0/O, 1/l/I: the temporary password is read off a screen. */
const TEMP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/** The admin's reset-password result (§4.2): TEMP_PASSWORD_LENGTH characters from a uniform CSPRNG. */
export function generateTempPassword(length = TEMP_PASSWORD_LENGTH): string {
  let out = '';
  for (let i = 0; i < length; i++) out += TEMP_ALPHABET[randomInt(TEMP_ALPHABET.length)];
  return out;
}
