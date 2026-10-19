import { DEFAULT_RUNTIME_SETTINGS } from '@labtex/shared';
import type { RuntimeSettings } from '@labtex/shared';
import { beforeEach, describe, expect, test } from 'vitest';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { setLogSink } from '../log.ts';
import { insertUser } from '../testing/factories.ts';
import { SqliteSettingsStore, toPublicSettings } from './settings.ts';

let db: SqliteDb;
beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
});

describe('SqliteSettingsStore', () => {
  test('starts from the defaults without writing anything', () => {
    const s = new SqliteSettingsStore(db);
    expect(s.get()).toEqual(DEFAULT_RUNTIME_SETTINGS);
    expect(Object.isFrozen(s.get().compile)).toBe(true);
    expect(db.all('SELECT * FROM settings')).toEqual([]);
  });

  test('patch: deep merge, persisted whole, audited, listeners notified, reloaded by a new store', () => {
    const admin = insertUser(db, { siteRole: 'admin' }).id;
    const s = new SqliteSettingsStore(db, { now: () => 42 });
    const seen: RuntimeSettings[] = [];
    const off = s.onChange(v => seen.push(v));
    const next = s.patch({ compile: { fastTimeoutMs: 1000 }, site: { groupName: '组' } }, admin);
    expect(next.compile.fastTimeoutMs).toBe(1000);
    expect(next.compile.fullTimeoutMs).toBe(DEFAULT_RUNTIME_SETTINGS.compile.fullTimeoutMs);
    expect(seen).toEqual([next]);
    expect(db.get('SELECT updated_by, updated_at FROM settings WHERE key = ?', 'runtime')).toEqual({ updated_by: admin, updated_at: 42 });
    expect(db.get('SELECT user_id, action, target FROM audit_log')).toEqual({ user_id: admin, action: 'settings.update', target: 'runtime' });
    expect(new SqliteSettingsStore(db).get()).toEqual(next);
    off();
    s.patch({ site: { groupName: 'x' } }, 0);                        // system change: NULL user
    expect(seen).toHaveLength(1);
    expect(db.get('SELECT updated_by FROM settings')).toEqual({ updated_by: null });
  });

  test('invalid patches are 422 with the zod issues and change nothing', () => {
    const s = new SqliteSettingsStore(db);
    const before = s.get();
    expect(() => s.patch({ compile: { fastTimeoutMs: 1 } }, 0)).toThrow(expect.objectContaining({ code: 'invalid' }));
    expect(() => s.patch({ compile: { allowedCompilers: ['xelatex'] } }, 0))   // default pdflatex no longer allowed
      .toThrow(expect.objectContaining({ code: 'invalid', details: expect.arrayContaining([expect.objectContaining({ path: ['compile', 'defaultCompiler'] })]) }));
    expect(() => s.patch({ nope: {} } as never, 0)).toThrow(expect.objectContaining({ code: 'invalid' }));
    expect(s.get()).toBe(before);
    expect(db.all('SELECT * FROM settings')).toEqual([]);
  });

  test('a stored row with unknown or missing keys is merged over the defaults; an invalid one falls back', () => {
    const stored = { ...DEFAULT_RUNTIME_SETTINGS, compile: { fastTimeoutMs: 2000, removedKey: 1 }, legacy: { x: 1 } };
    db.run(`INSERT INTO settings(key, value, updated_at) VALUES ('runtime', ?, 0)`, JSON.stringify(stored));
    const s = new SqliteSettingsStore(db);
    expect(s.get().compile.fastTimeoutMs).toBe(2000);
    expect(s.get().compile.fullTimeoutMs).toBe(DEFAULT_RUNTIME_SETTINGS.compile.fullTimeoutMs);
    db.run(`UPDATE settings SET value = ? WHERE key = 'runtime'`, JSON.stringify({ compile: { fastTimeoutMs: -5 } }));
    const lines: string[] = [];
    const restore = setLogSink(l => lines.push(l));
    try {
      expect(new SqliteSettingsStore(db).get()).toEqual(DEFAULT_RUNTIME_SETTINGS);
    } finally {
      restore();
    }
    expect(lines.join('\n')).toContain('stored settings are invalid');
  });

  test('toPublicSettings exposes only the public subset', () => {
    const p = toPublicSettings(DEFAULT_RUNTIME_SETTINGS, 'fake-1');
    expect(Object.keys(p).sort()).toEqual(['compile', 'editor', 'engineImpl', 'limits', 'site']);
    expect(p.limits).not.toHaveProperty('messagesPer10s');
    expect(p.compile).not.toHaveProperty('memoryMb');
    expect(p.engineImpl).toBe('fake-1');
  });
});
