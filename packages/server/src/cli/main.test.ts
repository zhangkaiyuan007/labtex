import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { timingSafeEqual, scryptSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { openDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { runCli } from './main.ts';
import { testIo } from './test-data.ts';
import { TEMP_PASSWORD_LENGTH } from '@labtex/shared';
import { verifyPassword } from '../auth/password.ts';
import { hashPassword, passwordFromStdin } from './users.ts';

const MAIN = join(import.meta.dirname, 'main.ts');

let root: string;
let dataDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'labtex-cli-main-'));
  dataDir = join(root, 'data');
  mkdirSync(dataDir, { mode: 0o750 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function users() {
  const db = openDb(join(dataDir, 'labtex.db'));
  try {
    return db.all<{ username: string; display_name: string; site_role: string; color_index: number; must_change_password: number; password_hash: string }>(
      'SELECT username, display_name, site_role, color_index, must_change_password, password_hash FROM users ORDER BY id');
  } finally {
    db.close();
  }
}

/** Checks a password against a §4.2 hash the way login does. */
function passwordMatches(hash: string, password: string): boolean {
  const [, n, r, p, salt, key] = hash.split('$') as [string, string, string, string, string, string];
  const derived = scryptSync(password, Buffer.from(salt, 'base64'), 64, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return timingSafeEqual(derived, Buffer.from(key, 'base64'));
}

describe('labtex (process)', () => {
  test('user:create --password-stdin reads the first line of stdin; the database is created and migrated', () => {
    const r = spawnSync(process.execPath, [MAIN, 'user:create', '--data-dir', dataDir, '--username', 'bob', '--display-name', '李四',
      '--guest', '--color', '5', '--password-stdin', '--json'], { input: 'correct horse battery\nignored\n', encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ username: 'bob', displayName: '李四', siteRole: 'guest', colorIndex: 5, temporaryPassword: null });
    const [u] = users();
    expect(u).toMatchObject({ username: 'bob', site_role: 'guest', color_index: 5, must_change_password: 0 });
    expect(u!.password_hash).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(passwordMatches(u!.password_hash, 'correct horse battery')).toBe(true);
  });

  test('help, unknown commands and bad options', () => {
    const help = spawnSync(process.execPath, [MAIN, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('admin:create');
    expect(spawnSync(process.execPath, [MAIN], { encoding: 'utf8' }).status).toBe(2);
    const unknown = spawnSync(process.execPath, [MAIN, 'frobnicate'], { encoding: 'utf8' });
    expect([unknown.status, unknown.stderr]).toEqual([2, expect.stringContaining('unknown command "frobnicate"')]);
  });
});

describe('admin:create and user:create', () => {
  test('admin:create without a password prints a temporary one that must be changed', async () => {
    const io = testIo();
    expect(await runCli(['admin:create', '--data-dir', dataDir, '--username', 'kai'], io)).toBe(0);
    const out = io.stdout.join('');
    const temp = /temporary password: (\S+)/.exec(out)![1]!;
    expect(temp).toHaveLength(TEMP_PASSWORD_LENGTH);
    const [u] = users();
    expect(u).toMatchObject({ username: 'kai', display_name: 'kai', site_role: 'admin', must_change_password: 1 });
    expect(passwordMatches(u!.password_hash, temp)).toBe(true);
  });

  test('the least-used colour by default; duplicate names (any case) and invalid fields are refused', async () => {
    for (const name of ['a1', 'a2', 'a3']) {
      expect(await runCli(['user:create', '--data-dir', dataDir, '--username', name, '--display-name', name, '--password-stdin'],
        testIo({ stdin: 'long enough password' }))).toBe(0);
    }
    expect(users().map(u => u.color_index)).toEqual([0, 1, 2]);

    const dup = testIo({ stdin: 'long enough password' });
    expect(await runCli(['user:create', '--data-dir', dataDir, '--username', 'a1', '--display-name', 'x', '--password-stdin'], dup)).toBe(1);
    expect(dup.stderr.join('')).toContain('username "a1" is already taken');

    const bad = testIo({ stdin: 'short' });
    expect(await runCli(['user:create', '--data-dir', dataDir, '--username', '-x', '--display-name', ' ', '--email', 'nope', '--password-stdin'], bad)).toBe(1);
    expect(bad.stderr.join('')).toMatch(/username:[\s\S]*displayName:[\s\S]*password: 密码至少 10 个字符[\s\S]*email: not a valid address/);
  });

  test('usage errors: missing --display-name, --admin with --guest, a colour out of range', async () => {
    const run = async (...args: string[]) => {
      const io = testIo();
      return [await runCli(['user:create', '--data-dir', dataDir, ...args], io), io.stderr.join('')] as const;
    };
    expect(await run('--username', 'x1')).toEqual([2, expect.stringContaining('--display-name is required')]);
    expect(await run('--username', 'x1', '--display-name', 'X', '--admin', '--guest')).toEqual([2, expect.stringContaining('exclude each other')]);
    expect(await run('--username', 'x1', '--display-name', 'X', '--color', '8')).toEqual([2, expect.stringContaining('--color must be between 0 and 7')]);
  });

  test('refuses to run as another user than the owner of dataDir', async () => {
    const io = testIo({ uid: (process.getuid?.() ?? 0) + 1 });
    expect(await runCli(['admin:create', '--data-dir', dataDir, '--username', 'kai'], io)).toBe(1);
    expect(io.stderr.join('')).toMatch(/belongs to uid \d+, but this is uid \d+/);
  });

  test('refuses to write to a database with migrations pending', async () => {
    const db = openDb(join(dataDir, 'labtex.db'));
    migrate(db);
    db.run(`DELETE FROM schema_migrations`);
    db.close();
    const io = testIo();
    expect(await runCli(['admin:create', '--data-dir', dataDir, '--username', 'kai'], io)).toBe(1);
    expect(io.stderr.join('')).toMatch(/migration\(s\) pending.*restart labtex-core first/);
  });

  test('refuses to write to a database migrated by a newer labtex (an older checkout after an upgrade), still backs it up', async () => {
    const db = openDb(join(dataDir, 'labtex.db'));
    migrate(db);
    db.run(`INSERT INTO schema_migrations(name, sha256, applied_at) VALUES ('9999-from-a-newer-release.sql', 'x', 0)`);
    db.close();
    const io = testIo();
    expect(await runCli(['admin:create', '--data-dir', dataDir, '--username', 'kai'], io)).toBe(1);
    expect(io.stderr.join('')).toMatch(/migrated by a newer labtex.*9999-from-a-newer-release\.sql.*RUNBOOK 附录 B\.1/s);
    const check = openDb(join(dataDir, 'labtex.db'));
    expect(check.get<{ n: number }>('SELECT count(*) AS n FROM users')!.n).toBe(0);
    check.close();
    // The failed state can still be backed up before rolling back.
    const backup = testIo();
    expect(await runCli(['backup', '--data-dir', dataDir, join(root, 'failed-upgrade')], backup)).toBe(0);
  });

  test('a missing dataDir and a config that does not load are errors, not stack traces', async () => {
    const io = testIo();
    expect(await runCli(['admin:create', '--data-dir', join(root, 'nope'), '--username', 'kai'], io)).toBe(1);
    expect(io.stderr.join('')).toContain('does not exist');
    writeFileSync(join(root, 'core.json'), '{"listen": {}}');
    const io2 = testIo();
    expect(await runCli(['verify', '--config', join(root, 'core.json')], io2)).toBe(1);
    expect(io2.stderr.join('')).toMatch(/invalid core config:\n {2}listen\.host/);
  });
});

test('hashPassword: §4.2 format, salted', async () => {
  const [a, b] = await Promise.all([hashPassword('x'.repeat(12)), hashPassword('x'.repeat(12))]);
  expect(a).not.toBe(b);
  expect(passwordMatches(a, 'x'.repeat(12))).toBe(true);
  // NFC before scrypt, as login does: the decomposed and the composed spelling are the same password.
  const nfd = 'caf\u0065\u0301-passwort';
  expect(passwordMatches(await hashPassword(nfd), nfd.normalize('NFC'))).toBe(true);
  expect(passwordFromStdin('pw with spaces\r\nnext')).toBe('pw with spaces');
  expect(() => passwordFromStdin('\n')).toThrow(/stdin is empty/);
});

test('a password the CLI hashes is one the auth module accepts at login (auth/password.ts)', async () => {
  // The CLI keeps its own copy of the hashing (it may not depend on the auth module, §11 WP10); this pins the
  // two together, including the NFC step for a password typed decomposed.
  const nfd = 'caf\u0065\u0301-passwort';
  const hash = await hashPassword(nfd);
  expect(await verifyPassword(nfd.normalize('NFC'), hash)).toBe(true);
  expect(await verifyPassword(nfd, hash)).toBe(true);
  expect(await verifyPassword('cafe-passwort', hash)).toBe(false);
});
