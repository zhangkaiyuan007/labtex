import { DEFAULT_RUNTIME_SETTINGS, SETTINGS_META, type RuntimeSettings, type SettingPath } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import {
  draftOf, evaluate, fieldsOf, parseDraft, rangeText, serverFieldErrors, SETTINGS_GROUPS, toDisplay, type FieldModel,
} from './settingsForm.ts';

const S: RuntimeSettings = structuredClone(DEFAULT_RUNTIME_SETTINGS) as RuntimeSettings;
const all = () => SETTINGS_GROUPS.flatMap(g => fieldsOf(g.id, S));
const field = (path: SettingPath): FieldModel => all().find(f => f.path === path)!;

describe('fields from SETTINGS_META (ARCH §10.5, DESIGN §2.9)', () => {
  test('every metadata key is a field exactly once, grouped as the metadata says, in its order', () => {
    expect(all().map(f => f.path)).toEqual(
      SETTINGS_GROUPS.flatMap(g => Object.entries(SETTINGS_META).filter(([, m]) => m.group === g.id).map(([p]) => p)),
    );
    expect(new Set(all().map(f => f.path)).size).toBe(Object.keys(SETTINGS_META).length);
    expect(SETTINGS_GROUPS.map(g => g.title)).toEqual(['编译', '配额', '历史与事件', '站点']);
  });

  test('kinds and display units', () => {
    expect(field('compile.fastTimeoutMs')).toMatchObject({ kind: 'number', unitLabel: '秒', factor: 1000 });
    expect(field('history.maxSnapshotIntervalMs')).toMatchObject({ kind: 'number', unitLabel: '分钟', factor: 60_000 });
    expect(field('compile.autoIdleMs')).toMatchObject({ kind: 'number', unitLabel: 'ms', factor: 1 });
    expect(field('limits.inviteMaxHours')).toMatchObject({ kind: 'number', unitLabel: '小时' });
    expect(field('compile.memoize').kind).toBe('boolean');
    expect(field('site.groupName').kind).toBe('text');
    expect(field('compile.allowedCompilers').kind).toBe('multi');
    expect(field('compile.formatCacheStages').options?.map(o => o.label)).toEqual(['预览', '完整']);
    expect(field('compile.defaultCompiler').kind).toBe('select');
  });

  test('drafts show stored values in display units', () => {
    expect(draftOf(field('compile.fastTimeoutMs'), S)).toBe('60');
    expect(draftOf(field('history.maxSnapshotIntervalMs'), S)).toBe('10');
    expect(draftOf(field('compile.allowedCompilers'), S)).toEqual(['pdflatex', 'xelatex', 'lualatex']);
    expect(toDisplay(1500, 1000)).toBe('1.5');
    expect(toDisplay(500, 1000)).toBe('0.5');
  });
});

describe('parsing and ranges', () => {
  test('numbers convert to the stored unit and are checked against min / max', () => {
    const f = field('compile.fastTimeoutMs');
    expect(parseDraft(f, '30')).toEqual({ ok: true, value: 30_000 });
    expect(parseDraft(f, '0.5')).toEqual({ ok: true, value: 500 });
    expect(parseDraft(f, '86 400')).toEqual({ ok: true, value: 86_400_000 });
    expect(parseDraft(f, '0.4')).toEqual({ ok: false, error: '范围 0.5–86 400 秒' });
    expect(parseDraft(f, '86401')).toEqual({ ok: false, error: '范围 0.5–86 400 秒' });
    expect(parseDraft(f, '')).toEqual({ ok: false, error: '请输入数字' });
    expect(parseDraft(f, '1e3')).toEqual({ ok: false, error: '请输入数字' });
  });

  test('units without conversion want integers', () => {
    const f = field('compile.keepBuilds');
    expect(parseDraft(f, '3')).toEqual({ ok: true, value: 3 });
    expect(parseDraft(f, '2.5')).toEqual({ ok: false, error: '请输入整数' });
    expect(rangeText(f)).toBe('范围 1–1 000 次');
  });

  test('text length and multi-select rules', () => {
    expect(parseDraft(field('site.groupName'), '  张老师课题组 ')).toEqual({ ok: true, value: '张老师课题组' });
    expect(parseDraft(field('site.groupName'), '   ').ok).toBe(false);
    expect(parseDraft(field('compile.allowedCompilers'), ['lualatex', 'pdflatex'])).toEqual({ ok: true, value: ['pdflatex', 'lualatex'] });
    expect(parseDraft(field('compile.allowedCompilers'), [])).toEqual({ ok: false, error: '至少选一种引擎' });
    expect(parseDraft(field('compile.formatCacheStages'), [])).toEqual({ ok: true, value: [] });
  });
});

describe('evaluate', () => {
  test('only changed leaves go into the patch, in stored units', () => {
    const r = evaluate(all(), {
      'compile.fastTimeoutMs': '30', 'compile.fullTimeoutMs': '180', 'limits.maxProjectsPerUser': '0', 'site.groupName': '新名字',
      'compile.memoize': false,
    }, S);
    expect(r.errors).toEqual({});
    expect(r.changed.sort()).toEqual(['compile.fastTimeoutMs', 'compile.memoize', 'site.groupName']);
    expect(r.patch).toEqual({ compile: { fastTimeoutMs: 30_000, memoize: false }, site: { groupName: '新名字' } });
  });

  test('no change, no patch; any error, no patch', () => {
    expect(evaluate(all(), { 'compile.fastTimeoutMs': '60' }, S)).toEqual({ errors: {}, changed: [], patch: null });
    const bad = evaluate(all(), { 'compile.fastTimeoutMs': '30', 'compile.tasksMax': '1' }, S);
    expect(bad.errors).toEqual({ 'compile.tasksMax': '范围 16–65 536 个' });
    expect(bad.patch).toBeNull();
    expect(bad.changed).toEqual(['compile.fastTimeoutMs']);
  });

  test('the default compiler must stay among the allowed ones', () => {
    const r = evaluate(all(), { 'compile.allowedCompilers': ['xelatex'] }, S);
    expect(r.errors['compile.defaultCompiler']).toBe('默认引擎必须在可用引擎里');
    expect(r.patch).toBeNull();
    const ok = evaluate(all(), { 'compile.allowedCompilers': ['xelatex'], 'compile.defaultCompiler': 'xelatex' }, S);
    expect(ok.patch).toEqual({ compile: { allowedCompilers: ['xelatex'], defaultCompiler: 'xelatex' } });
  });

  test('server issues map back to fields by path', () => {
    expect(serverFieldErrors([
      { path: ['compile', 'fastTimeoutMs'], message: 'Too small' },
      { path: ['compile', 'defaultCompiler'], message: '默认引擎必须在可用引擎里' },
      { path: ['nope', 'x'], message: 'ignored' },
      { path: [], message: 'ignored' },
    ])).toEqual({ 'compile.fastTimeoutMs': 'Too small', 'compile.defaultCompiler': '默认引擎必须在可用引擎里' });
    expect(serverFieldErrors(null)).toEqual({});
  });
});
