// The admin "运行参数" form as data (DESIGN §2.9, ARCH §10.5): one field per SETTINGS_META key, grouped and
// ordered as the metadata lists them; what the user typed is kept as a draft per field until [保存].
//
//   draft      what the control shows. Numbers are strings in display units (seconds, minutes) so that a
//              half-typed "1." or an empty box survives re-renders; every other kind holds its value.
//   parse      draft → stored value, or an error ("范围 0.5–86 400 秒") that disables the save button.
//   patch      the changed leaves only, as a DeepPartial for PATCH /api/admin/settings.
//
// The server validates again (per field and across fields); its 422 issues map back to fields by path.

import {
  getSetting, SETTINGS_META, type Compiler, type DeepPartial, type RuntimeSettings, type SettingMeta, type SettingPath,
  type SettingsGroup,
} from '@labtex/shared';
import { groupDigits } from '../shared/format.ts';

/** DESIGN §2.9 navigation order of the four groups, with the titles and the one description it gives. */
export const SETTINGS_GROUPS: ReadonlyArray<{ id: SettingsGroup; title: string; description?: string }> = [
  { id: 'compile', title: '编译', description: '改动从下一次编译开始生效。' },
  { id: 'limits', title: '配额' },
  { id: 'history', title: '历史与事件' },
  { id: 'site', title: '站点' },
];

export type FieldKind = 'number' | 'boolean' | 'text' | 'multi' | 'select';

export interface ChoiceOption { value: string; label: string }

export interface FieldModel {
  path: SettingPath;
  meta: SettingMeta;
  kind: FieldKind;
  /** Unit shown inside the number box (display unit when the stored value is converted). */
  unitLabel: string | null;
  /** stored = display × factor (1000 for seconds over ms, 60 000 for minutes over ms). */
  factor: number;
  /** multi / select choices. */
  options?: readonly ChoiceOption[];
}

const COMPILER_OPTIONS: readonly ChoiceOption[] = [
  { value: 'pdflatex', label: 'pdflatex' },
  { value: 'xelatex', label: 'xelatex' },
  { value: 'lualatex', label: 'lualatex' },
];
const STAGE_OPTIONS: readonly ChoiceOption[] = [
  { value: 'fast', label: '预览' },
  { value: 'full', label: '完整' },
];

const UNIT_LABELS: Record<NonNullable<SettingMeta['unit']>, string> = {
  ms: 'ms', s: '秒', min: '分钟', MB: 'MB', '%': '%', 个: '个', 次: '次', h: '小时',
};

function fieldOf(path: SettingPath, meta: SettingMeta, value: unknown): FieldModel {
  const base = { path, meta, unitLabel: null, factor: 1 };
  if (path === 'compile.allowedCompilers') return { ...base, kind: 'multi', options: COMPILER_OPTIONS };
  if (path === 'compile.formatCacheStages') return { ...base, kind: 'multi', options: STAGE_OPTIONS };
  if (path === 'compile.defaultCompiler') return { ...base, kind: 'select', options: COMPILER_OPTIONS };
  if (typeof value === 'boolean') return { ...base, kind: 'boolean' };
  if (typeof value === 'string') return { ...base, kind: 'text' };
  const factor = meta.display === 's' ? 1000 : meta.display === 'min' ? 60_000 : 1;
  const unitLabel = meta.display ? UNIT_LABELS[meta.display] : meta.unit ? UNIT_LABELS[meta.unit] : null;
  return { ...base, kind: 'number', unitLabel, factor };
}

/** Every field of `group`, in SETTINGS_META order (= DESIGN §2.9 page order). */
export function fieldsOf(group: SettingsGroup, settings: RuntimeSettings): FieldModel[] {
  const out: FieldModel[] = [];
  for (const [path, meta] of Object.entries(SETTINGS_META)) {
    if (meta.group !== group || meta.readonly) continue;
    out.push(fieldOf(path as SettingPath, meta, getSetting(settings, path as SettingPath)));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------------------------------------------

export type DraftValue = string | boolean | readonly string[];
export type Drafts = Partial<Record<SettingPath, DraftValue>>;

/** Display value of a stored number: 60 000 ms → "60"; 1 500 ms → "1.5". */
export function toDisplay(stored: number, factor: number): string {
  if (factor === 1) return String(stored);
  return String(Math.round((stored / factor) * 1000) / 1000);
}

/** The draft that shows the stored value of a field. */
export function draftOf(field: FieldModel, settings: RuntimeSettings): DraftValue {
  const v = getSetting(settings, field.path);
  if (field.kind === 'number') return toDisplay(v as number, field.factor);
  if (field.kind === 'multi') return [...(v as readonly string[])];
  return v as string | boolean;
}

export type Parsed = { ok: true; value: unknown } | { ok: false; error: string };

/** "范围 0.5–86 400 秒" in display units (DESIGN §2.9). */
export function rangeText(field: FieldModel): string {
  const { min, max } = field.meta;
  const lo = min === undefined ? '' : groupDigits(Number(toDisplay(min, field.factor)));
  const hi = max === undefined ? '' : groupDigits(Number(toDisplay(max, field.factor)));
  return `范围 ${lo}–${hi}${field.unitLabel ? ` ${field.unitLabel}` : ''}`;
}

/** Draft → stored value, checked against the SETTINGS_META range. */
export function parseDraft(field: FieldModel, draft: DraftValue): Parsed {
  const { min, max } = field.meta;
  switch (field.kind) {
    case 'number': {
      const text = String(draft).trim().replaceAll(' ', '');
      if (text === '' || !/^-?\d+(\.\d+)?$/.test(text)) return { ok: false, error: '请输入数字' };
      const shown = Number(text);
      if (field.factor === 1 && !Number.isInteger(shown)) return { ok: false, error: '请输入整数' };
      const stored = Math.round(shown * field.factor);
      if ((min !== undefined && stored < min) || (max !== undefined && stored > max)) return { ok: false, error: rangeText(field) };
      return { ok: true, value: stored };
    }
    case 'text': {
      const text = String(draft).trim();
      if ((min !== undefined && text.length < min) || (max !== undefined && text.length > max)) {
        return { ok: false, error: `长度 ${min ?? 0}–${max ?? ''} 个字` };
      }
      return { ok: true, value: text };
    }
    case 'multi': {
      const list = draft as readonly string[];
      // Keep the option order, whatever order the boxes were ticked in.
      const ordered = (field.options ?? []).map(o => o.value).filter(v => list.includes(v));
      if (field.path === 'compile.allowedCompilers' && ordered.length === 0) return { ok: false, error: '至少选一种引擎' };
      return { ok: true, value: ordered };
    }
    default:
      return { ok: true, value: draft };
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i]);
  return a === b;
}

export interface FormState {
  /** Per-field errors (client-side range checks and cross-field rules). */
  errors: Partial<Record<SettingPath, string>>;
  /** Fields whose parsed draft differs from the stored value. */
  changed: SettingPath[];
  /** The PATCH body of the changed fields; null while any field has an error. */
  patch: DeepPartial<RuntimeSettings> | null;
}

/** Evaluates every draft against the stored settings. */
export function evaluate(fields: readonly FieldModel[], drafts: Drafts, settings: RuntimeSettings): FormState {
  const errors: FormState['errors'] = {};
  const changed: SettingPath[] = [];
  const patch: Record<string, Record<string, unknown>> = {};
  const parsedValues = new Map<SettingPath, unknown>();

  for (const field of fields) {
    const draft = drafts[field.path];
    const stored = getSetting(settings, field.path);
    if (draft === undefined) {
      parsedValues.set(field.path, stored);
      continue;
    }
    const r = parseDraft(field, draft);
    if (!r.ok) {
      errors[field.path] = r.error;
      continue;
    }
    parsedValues.set(field.path, r.value);
    if (sameValue(r.value, stored)) continue;
    changed.push(field.path);
    const [group, key] = field.path.split('.') as [string, string];
    (patch[group] ??= {})[key] = r.value;
  }

  // Cross-field rule (RuntimeSettingsSchema): the default compiler must be one of the allowed ones.
  const allowed = parsedValues.get('compile.allowedCompilers') as Compiler[] | undefined;
  const def = parsedValues.get('compile.defaultCompiler') as Compiler | undefined;
  if (allowed && def && !allowed.includes(def) && !errors['compile.defaultCompiler']) {
    errors['compile.defaultCompiler'] = '默认引擎必须在可用引擎里';
  }

  const ok = Object.keys(errors).length === 0;
  return { errors, changed, patch: ok && changed.length > 0 ? (patch as DeepPartial<RuntimeSettings>) : null };
}

/** Field errors from a 422 of PATCH /api/admin/settings: issue paths are ['compile', 'fastTimeoutMs']. */
export function serverFieldErrors(details: unknown): Partial<Record<SettingPath, string>> {
  const out: Partial<Record<SettingPath, string>> = {};
  if (!Array.isArray(details)) return out;
  for (const issue of details as Array<{ path?: unknown; message?: unknown }>) {
    if (!Array.isArray(issue.path) || issue.path.length < 2 || typeof issue.message !== 'string') continue;
    const path = `${String(issue.path[0])}.${String(issue.path[1])}`;
    if (path in SETTINGS_META && out[path as SettingPath] === undefined) out[path as SettingPath] = issue.message;
  }
  return out;
}
