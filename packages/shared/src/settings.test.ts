import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RUNTIME_SETTINGS, RuntimeSettingsPatchSchema, RuntimeSettingsSchema, SETTINGS_META, getSetting, mergeSettings,
  settingPatch, type SettingPath,
} from './settings.ts';
import type { RuntimeSettings } from './types.ts';

const leafPaths = (s: RuntimeSettings): string[] =>
  Object.entries(s).flatMap(([group, values]) => Object.keys(values).map(k => `${group}.${k}`));

const clone = (): RuntimeSettings => structuredClone(DEFAULT_RUNTIME_SETTINGS);

describe('defaults', () => {
  it('match the §10.5 table', () => {
    const d = DEFAULT_RUNTIME_SETTINGS;
    expect(d.site.groupName).toBe('labtex');
    expect([d.compile.fastTimeoutMs, d.compile.fullTimeoutMs, d.compile.formatTimeoutMs, d.compile.maxProjectTimeoutMs])
      .toEqual([60_000, 180_000, 120_000, 1_800_000]);
    expect([d.compile.slots, d.compile.reservedManualSlots, d.compile.keepBuilds]).toEqual([0, 1, 10]);
    expect(d.compile.formatCacheStages).toEqual(['fast']);
    expect(d.compile.allowedCompilers).toEqual(['pdflatex', 'xelatex', 'lualatex']);
    expect([d.compile.allowFullShellEscape, d.compile.allowProjectLatexmkrc]).toEqual([false, false]);
    expect([d.limits.maxUploadMb, d.limits.maxTextFileMb, d.limits.inviteMaxHours]).toEqual([100, 4, 720]);
    expect([d.history.idleSnapshotMs, d.history.maxSnapshotIntervalMs]).toEqual([60_000, 600_000]);
    expect([d.editor.recentEditWindowMin, d.editor.activeThresholdMs]).toEqual([10, 60_000]);
  });

  it('pass their own schema', () => {
    expect(RuntimeSettingsSchema.parse(DEFAULT_RUNTIME_SETTINGS)).toEqual(DEFAULT_RUNTIME_SETTINGS);
  });
});

describe('SETTINGS_META', () => {
  it('describes exactly the leaf settings', () => {
    expect(Object.keys(SETTINGS_META).sort()).toEqual(leafPaths(DEFAULT_RUNTIME_SETTINGS).sort());
  });

  it('groups by key prefix (§10.5)', () => {
    const groupOf = { site: 'site', compile: 'compile', limits: 'limits', history: 'history', editor: 'history', channels: 'history' };
    for (const [path, meta] of Object.entries(SETTINGS_META)) {
      expect(meta.group, path).toBe(groupOf[path.split('.')[0] as keyof typeof groupOf]);
    }
  });

  it('keeps every default inside its range, and only ranges where they make sense', () => {
    for (const [path, meta] of Object.entries(SETTINGS_META)) {
      const value = getSetting(DEFAULT_RUNTIME_SETTINGS, path as SettingPath);
      expect(meta.label.length, path).toBeGreaterThan(0);
      expect(meta.help.length, path).toBeGreaterThan(0);
      if (typeof value === 'number') {
        expect(meta.min, path).toBeTypeOf('number');
        expect(meta.max, path).toBeTypeOf('number');
        expect(value, path).toBeGreaterThanOrEqual(meta.min!);
        expect(value, path).toBeLessThanOrEqual(meta.max!);
      }
      if (meta.zeroMeansUnlimited) expect(meta.min, path).toBe(0);
      if (meta.display) expect(meta.unit, path).toBe('ms');
      if (typeof value === 'boolean') expect(meta.unit, path).toBeUndefined();
    }
  });

  it('lists keys in the admin page order of §10.5', () => {
    const compileKeys = Object.keys(SETTINGS_META).filter(k => k.startsWith('compile.'));
    expect(compileKeys.slice(0, 4)).toEqual([
      'compile.fastTimeoutMs', 'compile.fullTimeoutMs', 'compile.formatTimeoutMs', 'compile.maxProjectTimeoutMs',
    ]);
    expect(compileKeys.at(-1)).toBe('compile.allowProjectLatexmkrc');
    expect(SETTINGS_META['compile.fullMaxStaleMs']).toMatchObject({ unit: 'ms', display: 's', min: 1000, max: 86_400_000 });
    expect(SETTINGS_META['history.maxSnapshotIntervalMs']).toMatchObject({ display: 'min' });
  });
});

describe('RuntimeSettingsSchema', () => {
  it('accepts the small values the tests and e2e use (§10.5)', () => {
    const s = clone();
    Object.assign(s.compile, { fastTimeoutMs: 1000, autoIdleMs: 300, autoMaxWaitMs: 600, fullAfterIdleMs: 500 });
    s.history.idleSnapshotMs = 200;
    expect(RuntimeSettingsSchema.safeParse(s).success).toBe(true);
  });

  it.each([
    ['below min', (s: RuntimeSettings) => { s.compile.fastTimeoutMs = 499; }],
    ['above max', (s: RuntimeSettings) => { s.compile.slots = 65; }],
    ['not an integer', (s: RuntimeSettings) => { s.limits.maxUploadMb = 1.5; }],
    ['empty group name', (s: RuntimeSettings) => { s.site.groupName = '   '; }],
    ['group name too long', (s: RuntimeSettings) => { s.site.groupName = 'x'.repeat(61); }],
    ['no compilers', (s: RuntimeSettings) => { s.compile.allowedCompilers = []; }],
    ['duplicate compilers', (s: RuntimeSettings) => { s.compile.allowedCompilers = ['xelatex', 'xelatex']; }],
    ['default not allowed', (s: RuntimeSettings) => { s.compile.allowedCompilers = ['xelatex']; }],
    ['unknown stage', (s: RuntimeSettings) => { (s.compile.formatCacheStages as string[]) = ['fast', 'slow']; }],
    ['unknown key', (s: RuntimeSettings) => { (s.limits as Record<string, unknown>).maxUploadMB = 5; }],
    ['wrong type', (s: RuntimeSettings) => { (s.compile as Record<string, unknown>).memoize = 'yes'; }],
  ])('rejects %s', (_, mutate) => {
    const s = clone();
    mutate(s);
    expect(RuntimeSettingsSchema.safeParse(s).success).toBe(false);
  });

  it('names the offending field', () => {
    const s = clone();
    s.compile.allowedCompilers = ['xelatex'];
    const r = RuntimeSettingsSchema.safeParse(s);
    expect(r.success).toBe(false);
    expect(r.error!.issues[0]!.path).toEqual(['compile', 'defaultCompiler']);
  });
});

describe('patches', () => {
  it('validates each patched field on its own', () => {
    expect(RuntimeSettingsPatchSchema.safeParse({}).success).toBe(true);
    expect(RuntimeSettingsPatchSchema.safeParse({ compile: { fastTimeoutMs: 5000 } }).success).toBe(true);
    expect(RuntimeSettingsPatchSchema.safeParse({ compile: { fastTimeoutMs: 5 } }).success).toBe(false);
    expect(RuntimeSettingsPatchSchema.safeParse({ compile: { fastTimeoutMS: 5000 } }).success).toBe(false);
    expect(RuntimeSettingsPatchSchema.safeParse({ nope: {} }).success).toBe(false);
  });

  it('deep-merges without mutating, replacing arrays', () => {
    const base = clone();
    const merged = mergeSettings(base, { compile: { allowedCompilers: ['xelatex'], defaultCompiler: 'xelatex' }, site: { groupName: 'Lab' } });
    expect(merged.compile.allowedCompilers).toEqual(['xelatex']);
    expect(merged.compile.defaultCompiler).toBe('xelatex');
    expect(merged.compile.fastTimeoutMs).toBe(60_000);
    expect(merged.site.groupName).toBe('Lab');
    expect(base).toEqual(DEFAULT_RUNTIME_SETTINGS);
    expect(RuntimeSettingsSchema.safeParse(merged).success).toBe(true);
  });

  it('ignores prototype keys in a patch', () => {
    const patch = JSON.parse('{"__proto__": {"polluted": true}, "limits": {"maxUploadMb": 5}}');
    const merged = mergeSettings(clone(), patch);
    expect(merged.limits.maxUploadMb).toBe(5);
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('reads and writes one setting by path', () => {
    expect(getSetting(DEFAULT_RUNTIME_SETTINGS, 'limits.maxImportFiles')).toBe(2000);
    expect(settingPatch('editor.activeThresholdMs', 30_000)).toEqual({ editor: { activeThresholdMs: 30_000 } });
  });
});
