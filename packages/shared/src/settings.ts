// Runtime settings: the `settings` table row that admins edit on /admin and that takes effect without a
// restart (ARCH §10.5). DEFAULT_RUNTIME_SETTINGS is copied verbatim from §10.5 and *defines* the
// RuntimeSettings type (types.ts infers it), so it carries no annotation. SETTINGS_META is the §10.5 table;
// the admin form (WP1) is generated from it and RuntimeSettingsSchema takes its numeric bounds from it,
// so each range is written exactly once.

import { z } from 'zod';
import type { Compiler, DeepPartial, RuntimeSettings } from './types.ts';

export const DEFAULT_RUNTIME_SETTINGS = {
  site: { groupName: 'labtex' },                            // 登录页、左栏头部显示的组名
  compile: {
    slots: 0, reservedManualSlots: 1,                       // 0 = 用 worker 上报的 slots
    fastTimeoutMs: 60_000, fullTimeoutMs: 180_000, formatTimeoutMs: 120_000, maxProjectTimeoutMs: 1_800_000,
    autoIdleMs: 2_500, autoMaxWaitMs: 5_000, fullAfterIdleMs: 5_000, fullMaxStaleMs: 120_000, agingMs: 15_000,
    requirePdfViewerForAuto: true,
    memoryMb: 2048, cpuPercent: 200, tasksMax: 256, fsizeMb: 1024, tmpMb: 256, outputMaxMb: 300,
    keepBuilds: 10,
    formatCache: true, formatCacheStages: ['fast'] as Array<'fast' | 'full'>, formatXelatex: false,
    memoize: true,
    allowedCompilers: ['pdflatex', 'xelatex', 'lualatex'] as Compiler[], defaultCompiler: 'pdflatex' as Compiler,
    allowFullShellEscape: false, allowProjectLatexmkrc: false,
  },
  limits: {                                                 // 数量类 0 = 不限（需求 1：没有会员、没有编译限制，数量都由管理员配置）
    maxProjectsPerUser: 0, maxCollaboratorsPerProject: 0, maxFilesPerProject: 0, maxProjectMb: 0,
    maxUploadMb: 100, maxTextFileMb: 4, maxImportFiles: 2000,
    manualCompilesPer10s: 6, messagesPer10s: 30,
    editorsCanInvite: true, membersCanCreateChannels: true, inviteMaxHours: 720,
  },
  history: { idleSnapshotMs: 60_000, maxSnapshotIntervalMs: 600_000 },
  editor: { recentEditWindowMin: 10, activeThresholdMs: 60_000 },
  channels: { compileFailureCards: true, compileFailureCardAfterMs: 120_000 },
};

// ---------------------------------------------------------------------------------------------------
// Metadata (the §10.5 table, in table order: the admin page lists keys in this order within each group)
// ---------------------------------------------------------------------------------------------------

export type SettingsGroup = 'site' | 'compile' | 'limits' | 'history';
export type SettingUnit = 'ms' | 's' | 'min' | 'MB' | '%' | '个' | '次' | 'h';
export interface SettingMeta {
  group: SettingsGroup;          // admin navigation section (DESIGN §2.9)
  label: string; help: string;   // label 14/20 + help 12/16, at most two lines (DESIGN §2.9)
  unit?: SettingUnit;            // unit of the stored value
  display?: 's' | 'min';         // stored in ms, shown and edited in seconds or minutes
  min?: number; max?: number;    // inclusive, in the stored unit; for text settings: length in characters
  zeroMeansUnlimited?: boolean;  // the form shows an "unlimited" checkbox that submits 0
  readonly?: boolean;
}

/** Dotted path of every leaf setting, e.g. 'compile.fastTimeoutMs'. */
export type SettingPath = {
  [G in keyof RuntimeSettings]: `${G & string}.${keyof RuntimeSettings[G] & string}`;
}[keyof RuntimeSettings];

const TIMEOUT = { unit: 'ms', display: 's', min: 500, max: 86_400_000 } as const;
const MB_LIMIT = { unit: 'MB', min: 1, max: 1_048_576 } as const;
const COUNT_LIMIT = { unit: '个', min: 0, max: 1_000_000, zeroMeansUnlimited: true } as const;
const PER_10S = { unit: '次', min: 0, max: 1000, zeroMeansUnlimited: true } as const;

// Labels follow DESIGN §2.9 where it words them (ARCH §2.2 rule 9: UI copy comes from DESIGN);
// help texts expand the §10.5 summaries. `satisfies` makes tsc insist on exactly one entry per setting.
const META = {
  'site.groupName': { group: 'site', label: '课题组名称', help: '显示在登录页和左栏头部。', min: 1, max: 60 },

  'compile.fastTimeoutMs': { group: 'compile', label: '预览编译超时', help: '单遍预览超过这个时间就终止。', ...TIMEOUT },
  'compile.fullTimeoutMs': { group: 'compile', label: '完整编译超时', help: '完整编译（latexmk 多遍）超过这个时间就终止。', ...TIMEOUT },
  'compile.formatTimeoutMs': { group: 'compile', label: '预编译导言区超时', help: '生成导言区格式文件超过这个时间就终止，之后照常不带格式编译。', ...TIMEOUT },
  'compile.maxProjectTimeoutMs': { group: 'compile', label: '项目可自设的超时上限', help: '论文设置里自定的完整编译超时不能超过这个值。', ...TIMEOUT },
  'compile.memoryMb': { group: 'compile', label: '内存上限', help: '单次编译可用的内存（cgroup memory.max）。', unit: 'MB', min: 64, max: 1_048_576 },
  'compile.cpuPercent': { group: 'compile', label: 'CPU 配额', help: '单次编译可用的 CPU，100 = 1 个核。', unit: '%', min: 10, max: 6400 },
  'compile.tasksMax': { group: 'compile', label: '进程数上限', help: '单次编译最多同时存在的进程数。', unit: '个', min: 16, max: 65_536 },
  'compile.fsizeMb': { group: 'compile', label: '单文件大小', help: '编译时写出的单个文件不能超过这个大小。', ...MB_LIMIT },
  'compile.tmpMb': { group: 'compile', label: '沙箱 /tmp', help: '编译沙箱里 /tmp 的容量。', ...MB_LIMIT },
  'compile.outputMaxMb': { group: 'compile', label: '产物总量', help: '一次编译的产物（PDF、日志等）合计不能超过这个大小。', ...MB_LIMIT },
  'compile.slots': { group: 'compile', label: '全站同时编译数', help: '0 = 按编译服务上报的槽位数自动决定。', unit: '个', min: 0, max: 64 },
  'compile.reservedManualSlots': { group: 'compile', label: '手动编译专用槽', help: '留给手动编译的槽位，同时编译数不少于 3 时生效。', unit: '个', min: 0, max: 8 },
  'compile.autoIdleMs': { group: 'compile', label: '自动编译：空闲触发', help: '停止输入这么久之后自动编译。', unit: 'ms', min: 100, max: 60_000 },
  'compile.autoMaxWaitMs': { group: 'compile', label: '自动编译：持续编辑时最长间隔', help: '一直在输入时，最多隔这么久也会自动编译一次。', unit: 'ms', min: 200, max: 300_000 },
  'compile.requirePdfViewerForAuto': { group: 'compile', label: '至少一人开着 PDF 才自动编译', help: '没有人在看 PDF 时不自动编译，手动编译不受影响。' },
  'compile.fullAfterIdleMs': { group: 'compile', label: '预览成功后多久补完整编译', help: '预览成功后这么久没有新改动，就在后台补一次完整编译。', unit: 'ms', min: 100, max: 600_000 },
  'compile.fullMaxStaleMs': { group: 'compile', label: '完整编译最长过期时间', help: '上次成功的完整编译早于这个时间时，后台完整编译不再被自动编译抢占。', unit: 'ms', display: 's', min: 1000, max: 86_400_000 },
  'compile.agingMs': { group: 'compile', label: '排队老化步长', help: '排队中的作业每等这么久，优先级提升一档。', unit: 'ms', min: 1000, max: 600_000 },
  'compile.keepBuilds': { group: 'compile', label: '每个项目保留的编译产物', help: '每篇论文保留最近这么多次编译的产物，更早的会被清理。', unit: '次', min: 1, max: 1000 },
  'compile.formatCache': { group: 'compile', label: '预编译导言区', help: '把导言区预编译成格式文件（mylatexformat），加快之后的编译。' },
  'compile.formatCacheStages': { group: 'compile', label: '预编译导言区用于哪档', help: '哪一档编译使用预编译的导言区：预览、完整。' },
  'compile.formatXelatex': { group: 'compile', label: 'xelatex 预编译导言区', help: '对 xelatex 也启用预编译导言区。' },
  'compile.memoize': { group: 'compile', label: 'TikZ 缓存（memoize）', help: '把 TikZ 图缓存成单独的 PDF，没有改动的图不再重画。' },
  'compile.allowedCompilers': { group: 'compile', label: '可用引擎', help: '论文设置里可以选的编译引擎，至少选一种。' },
  'compile.defaultCompiler': { group: 'compile', label: '新建论文的默认引擎', help: '必须是可用引擎之一；中文模板固定用 xelatex。' },
  'compile.allowFullShellEscape': { group: 'compile', label: '允许论文所有者打开完整 shell-escape', help: '开着时，论文所有者可以按论文打开完整 shell-escape；"受限"不需要这个开关。' },
  'compile.allowProjectLatexmkrc': { group: 'compile', label: '执行论文里的 latexmkrc', help: '主文件目录下的 latexmkrc 会在沙箱里执行；关着时忽略它。' },

  'limits.maxProjectsPerUser': { group: 'limits', label: '每人可创建的项目数', help: '每个人最多能创建的论文数。', ...COUNT_LIMIT },
  'limits.maxCollaboratorsPerProject': { group: 'limits', label: '每个项目的协作者数', help: '只计显式成员，不含所有者和频道成员。', ...COUNT_LIMIT },
  'limits.maxFilesPerProject': { group: 'limits', label: '每个项目的文件数', help: '每篇论文最多的文件数。', ...COUNT_LIMIT },
  'limits.maxProjectMb': { group: 'limits', label: '单个项目总大小', help: '一篇论文所有文件大小之和。', unit: 'MB', min: 0, max: 1_048_576, zeroMeansUnlimited: true },
  'limits.maxUploadMb': { group: 'limits', label: '单个文件上传上限', help: '包括 zip 导入的压缩包。', unit: 'MB', min: 1, max: 102_400 },
  'limits.maxTextFileMb': { group: 'limits', label: '单个文本文件上限', help: '超过这个大小的文件按二进制文件处理，不能在编辑器里打开。', unit: 'MB', min: 1, max: 64 },
  'limits.maxImportFiles': { group: 'limits', label: 'zip 导入最多文件数', help: '一次 zip 导入最多包含的文件数。', unit: '个', min: 1, max: 1_000_000 },
  'limits.manualCompilesPer10s': { group: 'limits', label: '每人每 10 秒手动编译次数', help: '防止连点；超出时提示稍后再试。', ...PER_10S },
  'limits.messagesPer10s': { group: 'limits', label: '每人每 10 秒发消息条数', help: '防止刷屏；超出时提示稍后再试。', ...PER_10S },
  'limits.editorsCanInvite': { group: 'limits', label: '编辑者可以生成论文邀请', help: '关着时只有论文所有者能生成邀请链接。' },
  'limits.membersCanCreateChannels': { group: 'limits', label: '成员可以建频道', help: '关着时只有管理员能建频道；访客始终不能。' },
  'limits.inviteMaxHours': { group: 'limits', label: '邀请最长有效期', help: '生成邀请链接时能选的最长有效期。', unit: 'h', min: 1, max: 87_600 },

  'history.idleSnapshotMs': { group: 'history', label: '空闲多久提交快照', help: '停止编辑这么久之后记一个历史版本。', unit: 'ms', display: 's', min: 100, max: 86_400_000 },
  'history.maxSnapshotIntervalMs': { group: 'history', label: '持续编辑时最长快照间隔', help: '一直在编辑时，最多隔这么久也记一个历史版本。', unit: 'ms', display: 'min', min: 1000, max: 86_400_000 },
  'editor.recentEditWindowMin': { group: 'history', label: '"别人最近插入的文字淡色底"保留时长', help: '别人插入的文字在这段时间里带淡色底，逐渐变淡后消失。', unit: 'min', min: 1, max: 1440 },
  'editor.activeThresholdMs': { group: 'history', label: '"正在编辑"的活跃阈值', help: '这么久没有输入的人不再算"正在编辑"。', unit: 'ms', display: 's', min: 5000, max: 3_600_000 },
  'channels.compileFailureCards': { group: 'history', label: '在论文话题里发编译失败卡片', help: '自动编译连续失败时，在论文话题里发一张失败卡片，修好后原位更新。' },
  'channels.compileFailureCardAfterMs': { group: 'history', label: '自动编译连续失败多久后发卡片', help: '连续失败超过这么久才发卡片，短暂的失败不打扰大家。', unit: 'ms', display: 's', min: 0, max: 86_400_000 },
} satisfies Record<SettingPath, SettingMeta>;

/** Keyed by dotted path ('compile.fastTimeoutMs'); iteration order is the admin page order within a group. */
export const SETTINGS_META: Record<string, SettingMeta> = META;

// ---------------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------------

/** Integer setting bounded by its SETTINGS_META range. */
function bounded(path: SettingPath) {
  const { min, max }: SettingMeta = META[path];
  if (min === undefined || max === undefined) throw new Error(`SETTINGS_META['${path}'] has no range`);
  return z.int().min(min).max(max);
}

const compilerEnum = z.enum(['pdflatex', 'xelatex', 'lualatex']) satisfies z.ZodType<Compiler>;
const unique = <T>(xs: readonly T[]) => new Set(xs).size === xs.length;

// Field shapes per group. The full schema wraps them strictly (unknown keys are typos: rejected); the
// patch schema makes every field optional but keeps the per-field checks, so a PATCH error names the field.
const shapes = {
  site: {
    groupName: z.string().trim().min(META['site.groupName'].min).max(META['site.groupName'].max),
  },
  compile: {
    slots: bounded('compile.slots'),
    reservedManualSlots: bounded('compile.reservedManualSlots'),
    fastTimeoutMs: bounded('compile.fastTimeoutMs'),
    fullTimeoutMs: bounded('compile.fullTimeoutMs'),
    formatTimeoutMs: bounded('compile.formatTimeoutMs'),
    maxProjectTimeoutMs: bounded('compile.maxProjectTimeoutMs'),
    autoIdleMs: bounded('compile.autoIdleMs'),
    autoMaxWaitMs: bounded('compile.autoMaxWaitMs'),
    fullAfterIdleMs: bounded('compile.fullAfterIdleMs'),
    fullMaxStaleMs: bounded('compile.fullMaxStaleMs'),
    agingMs: bounded('compile.agingMs'),
    requirePdfViewerForAuto: z.boolean(),
    memoryMb: bounded('compile.memoryMb'),
    cpuPercent: bounded('compile.cpuPercent'),
    tasksMax: bounded('compile.tasksMax'),
    fsizeMb: bounded('compile.fsizeMb'),
    tmpMb: bounded('compile.tmpMb'),
    outputMaxMb: bounded('compile.outputMaxMb'),
    keepBuilds: bounded('compile.keepBuilds'),
    formatCache: z.boolean(),
    formatCacheStages: z.array(z.enum(['fast', 'full'])).refine(unique, '不能重复'),
    formatXelatex: z.boolean(),
    memoize: z.boolean(),
    allowedCompilers: z.array(compilerEnum).min(1, '至少选一种引擎').refine(unique, '不能重复'),
    defaultCompiler: compilerEnum,
    allowFullShellEscape: z.boolean(),
    allowProjectLatexmkrc: z.boolean(),
  },
  limits: {
    maxProjectsPerUser: bounded('limits.maxProjectsPerUser'),
    maxCollaboratorsPerProject: bounded('limits.maxCollaboratorsPerProject'),
    maxFilesPerProject: bounded('limits.maxFilesPerProject'),
    maxProjectMb: bounded('limits.maxProjectMb'),
    maxUploadMb: bounded('limits.maxUploadMb'),
    maxTextFileMb: bounded('limits.maxTextFileMb'),
    maxImportFiles: bounded('limits.maxImportFiles'),
    manualCompilesPer10s: bounded('limits.manualCompilesPer10s'),
    messagesPer10s: bounded('limits.messagesPer10s'),
    editorsCanInvite: z.boolean(),
    membersCanCreateChannels: z.boolean(),
    inviteMaxHours: bounded('limits.inviteMaxHours'),
  },
  history: {
    idleSnapshotMs: bounded('history.idleSnapshotMs'),
    maxSnapshotIntervalMs: bounded('history.maxSnapshotIntervalMs'),
  },
  editor: {
    recentEditWindowMin: bounded('editor.recentEditWindowMin'),
    activeThresholdMs: bounded('editor.activeThresholdMs'),
  },
  channels: {
    compileFailureCards: z.boolean(),
    compileFailureCardAfterMs: bounded('channels.compileFailureCardAfterMs'),
  },
};

/** Full settings, as stored and as returned by GET /api/admin/settings. Cross-field rules included. */
export const RuntimeSettingsSchema: z.ZodType<RuntimeSettings> = z.strictObject({
  site: z.strictObject(shapes.site),
  compile: z.strictObject(shapes.compile).superRefine((c, ctx) => {
    if (!c.allowedCompilers.includes(c.defaultCompiler)) {
      ctx.addIssue({ code: 'custom', path: ['defaultCompiler'], message: '默认引擎必须在可用引擎里' });
    }
  }),
  limits: z.strictObject(shapes.limits),
  history: z.strictObject(shapes.history),
  editor: z.strictObject(shapes.editor),
  channels: z.strictObject(shapes.channels),
});

/**
 * Body of PATCH /api/admin/settings: any subset of fields, each checked on its own. Cross-field rules
 * (default compiler ∈ allowed compilers) can only be judged after merging, by RuntimeSettingsSchema.
 */
export const RuntimeSettingsPatchSchema: z.ZodType<DeepPartial<RuntimeSettings>> = z.strictObject({
  site: z.strictObject(shapes.site).partial().optional(),
  compile: z.strictObject(shapes.compile).partial().optional(),
  limits: z.strictObject(shapes.limits).partial().optional(),
  history: z.strictObject(shapes.history).partial().optional(),
  editor: z.strictObject(shapes.editor).partial().optional(),
  channels: z.strictObject(shapes.channels).partial().optional(),
});

// ---------------------------------------------------------------------------------------------------
// Helpers for SettingsStore.patch (deep merge, then validate) and the META-driven admin form
// ---------------------------------------------------------------------------------------------------

/**
 * Deep-merges a patch into settings without mutating either. Arrays are values, not containers: a
 * patched array replaces the old one. Keys whose patch value is undefined are left alone.
 */
export function mergeSettings(base: RuntimeSettings, patch: DeepPartial<RuntimeSettings>): RuntimeSettings {
  return mergeDeep(base, patch) as RuntimeSettings;
}

function mergeDeep(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = mergeDeep(base[k], v);
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Reads one leaf setting by its dotted path. */
export function getSetting(s: RuntimeSettings, path: SettingPath): unknown {
  const [group, key] = path.split('.') as [keyof RuntimeSettings, string];
  return (s[group] as Record<string, unknown>)[key];
}

/** Builds the minimal patch that sets one leaf setting. */
export function settingPatch(path: SettingPath, value: unknown): DeepPartial<RuntimeSettings> {
  const [group, key] = path.split('.') as [keyof RuntimeSettings, string];
  return { [group]: { [key]: value } } as DeepPartial<RuntimeSettings>;
}
