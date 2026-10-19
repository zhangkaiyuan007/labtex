// `labtex admin:create` and `labtex user:create` (ARCH §4.2 step 1, §10.6): accounts written straight into
// the database, for the first administrator and for seeding (the e2e harness uses user:create).
//
// The rows are what registration writes (§4.2): the scrypt hash format, the least-used colour by default,
// the same username / display name / password rules (the register request schema is reused). Without
// --password-stdin a temporary password is generated, printed once, and must be changed at first login
// (must_change_password = 1, as for an admin password reset, §4.2 step 8).
//
// The hash is computed here rather than by the auth module (WP10 may only use Db, Sessions and BlobStore,
// §11), so it must stay byte-compatible with auth/password.ts: same parameters, same encoding, and the
// password NFC-normalised before scrypt, as login does — otherwise "é" typed on a Mac (NFD) and on Linux (NFC)
// would be two different passwords.

import { randomBytes, randomInt, scrypt } from 'node:crypto';
import { API_SCHEMAS, pickColorIndex, TEMP_PASSWORD_LENGTH, type ColorIndex, type SiteRole } from '@labtex/shared';
import { z } from 'zod';
import type { Db } from '../contracts.ts';
import { isUniqueViolation } from '../db/db.ts';
import { CliError } from './args.ts';

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;

/** §4.2: 'scrypt$16384$8$1$<salt base64>$<hash base64>'. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password.normalize('NFC'), salt, KEY_LENGTH, SCRYPT, (err, k) => (err ? reject(err) : resolve(k)));
  });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

/** No 0/O/1/l/I: the password is read off a terminal and typed into a form. */
const TEMP_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateTemporaryPassword(): string {
  let s = '';
  for (let i = 0; i < TEMP_PASSWORD_LENGTH; i++) s += TEMP_ALPHABET[randomInt(TEMP_ALPHABET.length)];
  return s;
}

export interface NewUser {
  username: string;
  displayName: string;
  siteRole: SiteRole;
  colorIndex?: ColorIndex;
  email?: string | null;
  /** Omitted: a temporary password is generated and must be changed at first login. */
  password?: string;
}

export interface CreatedUser {
  id: number;
  username: string;
  displayName: string;
  siteRole: SiteRole;
  colorIndex: ColorIndex;
  /** The generated password, or null when the caller supplied one. */
  temporaryPassword: string | null;
}

const registerSchema = API_SCHEMAS['POST /api/auth/register'];
const emailSchema = z.email().max(254);

/** Validates `u` with the registration rules; throws CliError listing every problem. */
function validate(u: NewUser, password: string): { username: string; displayName: string; colorIndex?: ColorIndex } {
  const r = registerSchema.safeParse({
    inviteToken: 'cli', username: u.username, displayName: u.displayName, password,
    ...(u.colorIndex === undefined ? {} : { colorIndex: u.colorIndex }),
  });
  const problems = r.success ? [] : r.error.issues.map(i => `${i.path.join('.') || 'input'}: ${i.message}`);
  if (u.email != null && !emailSchema.safeParse(u.email).success) problems.push('email: not a valid address');
  if (!r.success || problems.length > 0) throw new CliError(`invalid user:\n  ${problems.join('\n  ')}`);
  return { username: r.data.username, displayName: r.data.displayName, colorIndex: r.data.colorIndex };
}

/** Inserts the user and an audit row in one transaction. */
export async function createUser(db: Db, u: NewUser, now: number = Date.now()): Promise<CreatedUser> {
  const temporaryPassword = u.password === undefined ? generateTemporaryPassword() : null;
  const password = u.password ?? temporaryPassword!;
  const v = validate(u, password);
  if (db.get(`SELECT 1 FROM users WHERE username = ?`, v.username)) {
    throw new CliError(`username "${v.username}" is already taken`);
  }
  // scrypt is asynchronous; it runs before the transaction, which cannot span an await.
  const hash = await hashPassword(password);
  try {
    return db.tx(() => {
      const colorIndex = v.colorIndex ?? pickColorIndex(colorCounts(db));
      const { lastInsertRowid: id } = db.run(
        `INSERT INTO users(username, display_name, email, password_hash, site_role, color_index, must_change_password, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        v.username, v.displayName, u.email ?? null, hash, u.siteRole, colorIndex, temporaryPassword ? 1 : 0, now);
      db.run(`INSERT INTO audit_log(user_id, action, target, data, at) VALUES (NULL, 'user.create', ?, ?, ?)`,
        `user:${id}`, JSON.stringify({ via: 'cli', siteRole: u.siteRole }), now);
      return { id, username: v.username, displayName: v.displayName, siteRole: u.siteRole, colorIndex, temporaryPassword };
    });
  } catch (err) {
    // Someone registered the same name between the check and the insert.
    if (isUniqueViolation(err)) throw new CliError(`username "${v.username}" is already taken`);
    throw err;
  }
}

/** Users per colour among enabled accounts; registration picks the least used (§4.2). */
function colorCounts(db: Db): number[] {
  const counts = new Array<number>(8).fill(0);
  for (const r of db.all<{ c: number; n: number }>(
    `SELECT color_index AS c, count(*) AS n FROM users WHERE disabled_at IS NULL GROUP BY color_index`)) counts[r.c] = r.n;
  return counts;
}

/** The password piped on stdin: its first line, without the line break. */
export function passwordFromStdin(input: string): string {
  const line = input.split(/\r?\n/, 1)[0] ?? '';
  if (line === '') throw new CliError('--password-stdin: stdin is empty');
  return line;
}
