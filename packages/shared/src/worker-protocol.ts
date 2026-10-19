// core <-> worker protocol (HTTP JSON on 127.0.0.1:3101). The single source of truth for both sides;
// crates/labtex-worker/src/protocol.rs mirrors it field for field.
// Frozen contract: the types are copied verbatim from docs/ARCHITECTURE.md §6.6 (the block starts at the
// path comment below). Do not edit; propose changes in docs/contract-changes.md instead.

import { z } from 'zod';
import { BUILD_ID_RE } from './constants.ts';   // jobId = buildId (§4.1)

// packages/shared/src/worker-protocol.ts
import type { Compiler, ShellEscape } from './types.ts';
import type { Stage, FormatState } from './compile.ts';

export const WORKER_PROTOCOL = 1 as const;
export type EngineKind = 'texlive' | 'tectonic' | 'fake';
export type LimiterKind = 'cgroup' | 'systemd-run' | 'rlimit';

export interface WorkerHealth {
  protocol: 1; workerId: string; version: string; startedAt: number;
  engine: EngineKind; engineImpl: string;          // 'texlive-2026' | 'tectonic-0.17.0' | 'fake-1'
  rcHash: string;                                   // latexmkrc 的 sha256 前 16 位；非 texlive 为 '-'
  compilers: Compiler[];                            // tectonic 报全部三种，但实际都用 XeTeX 跑
  formatDump: Array<'pdflatex' | 'xelatex'>;        // texlive: ['pdflatex','xelatex']；tectonic: []；fake: ['pdflatex','xelatex']
  slots: number; busy: number; formatBusy: number;
  sandbox: 'bwrap' | 'none'; limiter: LimiterKind;
  warmProjects: number; workRootFreeMb: number;
  maxWarmProjects: number; maxProjectWorkMb: number;   // 启动配置，管理页只读展示（§10.5）
}
export interface ManifestEntry { path: string; hash: string; size: number }   // hash = sha256 hex；内容在 blobsDir/<h0h1>/<h2h3>/<hash>
export interface JobLimits {
  timeoutMs: number;      // 墙钟超时（fast 与 full 不同，项目可覆盖，§6.16）
  memoryMb: number; cpuPercent: number; tasksMax: number;
  fsizeMb: number;        // RLIMIT_FSIZE
  tmpMb: number;          // 沙箱里 /tmp 的 tmpfs 大小
  outputMaxMb: number;    // 产物总大小上限
}
export interface JobRequest {
  protocol: 1;
  jobId: string;                          // = buildId
  projectId: number; stage: Stage;
  compiler: Compiler; mainPath: string; shellEscape: ShellEscape;
  includeOnly: string[] | null;           // 只在 stage = 'fast' 时生效
  formatPolicy: 'off' | 'use';            // core 根据项目和站点设置算出（§6.11）
  memoize: boolean;                       // 注入 memoize 并在作业后抽取 extern（§6.7、§6.8）；只对 texlive 引擎生效
  allowProjectLatexmkrc: boolean;
  manifest: ManifestEntry[];              // 全部 text 与 binary 文件（不含 folder）
  outDir: string;                         // 相对 buildsDir：'<projectId>/<buildId>.tmp'，由 worker 新建
  limits: JobLimits;
}
export type JobFailReason = 'oom' | 'killed' | 'sandbox' | 'blob_missing' | 'bad_path' | 'output_too_large' | 'internal';
export interface JobResult {
  protocol: 1; jobId: string;
  status: 'finished' | 'timeout' | 'cancelled' | 'error';   // finished = 引擎正常退出（无论退出码）
  reason: JobFailReason | null;
  exitCode: number | null; hasPdf: boolean;
  artifacts: Array<'output.pdf' | 'output.log' | 'output.synctex.gz' | 'output.blg' | 'output.aux' | 'output.bbl'>;  // 已写入 outDir 的文件
  coldStart: boolean;
  memoize: { injected: boolean; extracted: number; error: string | null } | null;   // null = 这次没开 memoize；extracted = 作业后新抽出的 extern 数
  format: { state: FormatState; key: string | null;
            hint: 'no_begin_document' | 'class_loads_fonts' | 'lualatex' | 'include_only' | 'engine' | 'policy_off' | null };
  scan: { errors: number; warnings: number; passes: number };   // 日志粗扫，只用于快速显示；权威结果是 core 解析的 log.json
  timings: { syncMs: number; engineMs: number; collectMs: number; totalMs: number; filesWritten: number;
             cpuMs: number | null; memPeakMb: number | null };    // cpu 与 mem 只在 cgroup 模式下有
  stdoutTail: string;                     // ≤ 8 KiB
  error: string | null;                   // status = 'error' 时的说明
}
export interface FormatRequest { protocol: 1; projectId: number; compiler: 'pdflatex' | 'xelatex'; mainPath: string; key: string; limits: JobLimits }
export interface FormatResult { protocol: 1; key: string; status: 'ok' | 'failed' | 'stale' | 'unsupported'; durationMs: number; logTail: string }
// 另外导出与以上一一对应的 zod schema：WorkerHealthSchema、JobRequestSchema、JobResultSchema、FormatRequestSchema、FormatResultSchema

// ---------------------------------------------------------------------------------------------------
// zod schemas (WP0). Everything above this line is the frozen §6.6 contract, verbatim.
//
// Each schema is annotated with `z.ZodType<Interface>`, so tsc fails if a schema and its interface
// drift apart. Objects are strict to mirror serde's `deny_unknown_fields` on the Rust side
// (crates/labtex-worker/src/protocol.rs), nullable fields must be present (Rust deserializes them with
// `nullable`, which also rejects a missing key), and every number is an integer in the range of the Rust
// type it lands in: counts are u32 and exitCode i32; sizes, times and ids are safe integers (Rust checks
// u64 values against Number.MAX_SAFE_INTEGER). fixtures/protocol/*.json is checked against both sides.
// ---------------------------------------------------------------------------------------------------

/** sha256 hex, the content address in blobsDir. */
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const uint = () => z.int().min(0);                       // Rust u64 (≤ MAX_SAFE_INTEGER)
const u32 = () => z.int().min(0).max(0xffff_ffff);      // Rust u32: counts
const i32 = () => z.int().min(-0x8000_0000).max(0x7fff_ffff);
const id = () => z.int().min(1);
const protocol = z.literal(WORKER_PROTOCOL);
const compiler = z.enum(['pdflatex', 'xelatex', 'lualatex']);
const dumpCompiler = z.enum(['pdflatex', 'xelatex']);
const shellEscape = z.enum(['off', 'restricted', 'full']);
const stage = z.enum(['fast', 'full']);
const formatState = z.enum(['used', 'missing', 'failed', 'fallback', 'disabled', 'unsupported']);

export const WorkerHealthSchema: z.ZodType<WorkerHealth> = z.strictObject({
  protocol,
  workerId: z.string().min(1),
  version: z.string().min(1),
  startedAt: uint(),
  engine: z.enum(['texlive', 'tectonic', 'fake']),
  engineImpl: z.string().min(1),
  rcHash: z.string().min(1),
  compilers: z.array(compiler),
  formatDump: z.array(dumpCompiler),
  slots: u32(),
  busy: u32(),
  formatBusy: u32(),
  sandbox: z.enum(['bwrap', 'none']),
  limiter: z.enum(['cgroup', 'systemd-run', 'rlimit']),
  warmProjects: u32(),
  workRootFreeMb: uint(),
  maxWarmProjects: u32(),
  maxProjectWorkMb: uint(),
});

export const ManifestEntrySchema: z.ZodType<ManifestEntry> = z.strictObject({
  path: z.string().min(1),
  hash: z.string().regex(SHA256_HEX_RE),
  size: uint(),
});

export const JobLimitsSchema: z.ZodType<JobLimits> = z.strictObject({
  timeoutMs: uint(),
  memoryMb: uint(),
  cpuPercent: u32(),
  tasksMax: u32(),
  fsizeMb: uint(),
  tmpMb: uint(),
  outputMaxMb: uint(),
});

export const JobRequestSchema: z.ZodType<JobRequest> = z.strictObject({
  protocol,
  jobId: z.string().regex(BUILD_ID_RE),
  projectId: id(),
  stage,
  compiler,
  mainPath: z.string().min(1),
  shellEscape,
  includeOnly: z.array(z.string().min(1)).nullable(),
  formatPolicy: z.enum(['off', 'use']),
  memoize: z.boolean(),
  allowProjectLatexmkrc: z.boolean(),
  manifest: z.array(ManifestEntrySchema),
  outDir: z.string().min(1),
  limits: JobLimitsSchema,
});

export const JobResultSchema: z.ZodType<JobResult> = z.strictObject({
  protocol,
  jobId: z.string().regex(BUILD_ID_RE),
  status: z.enum(['finished', 'timeout', 'cancelled', 'error']),
  reason: z.enum(['oom', 'killed', 'sandbox', 'blob_missing', 'bad_path', 'output_too_large', 'internal']).nullable(),
  exitCode: i32().nullable(),
  hasPdf: z.boolean(),
  artifacts: z.array(z.enum(['output.pdf', 'output.log', 'output.synctex.gz', 'output.blg', 'output.aux', 'output.bbl'])),
  coldStart: z.boolean(),
  memoize: z.strictObject({ injected: z.boolean(), extracted: u32(), error: z.string().nullable() }).nullable(),
  format: z.strictObject({
    state: formatState,
    key: z.string().nullable(),
    hint: z.enum(['no_begin_document', 'class_loads_fonts', 'lualatex', 'include_only', 'engine', 'policy_off']).nullable(),
  }),
  scan: z.strictObject({ errors: u32(), warnings: u32(), passes: u32() }),
  timings: z.strictObject({
    syncMs: uint(),
    engineMs: uint(),
    collectMs: uint(),
    totalMs: uint(),
    filesWritten: u32(),
    cpuMs: uint().nullable(),
    memPeakMb: uint().nullable(),
  }),
  // ≤ 8 KiB of UTF-8; a UTF-16 length bound is implied by (and weaker than) the byte bound.
  stdoutTail: z.string().max(8192),
  error: z.string().nullable(),
});

export const FormatRequestSchema: z.ZodType<FormatRequest> = z.strictObject({
  protocol,
  projectId: id(),
  compiler: dumpCompiler,
  mainPath: z.string().min(1),
  key: z.string().min(1),
  limits: JobLimitsSchema,
});

export const FormatResultSchema: z.ZodType<FormatResult> = z.strictObject({
  protocol,
  key: z.string().min(1),
  status: z.enum(['ok', 'failed', 'stale', 'unsupported']),
  durationMs: uint(),
  logTail: z.string(),
});

/**
 * Every message type of the protocol, by interface name. The contract tests name fixture files
 * `<kebab-case type>.<variant>.json` (e.g. `job-result.timeout.json`) and look the schema up here.
 */
export const WORKER_MESSAGE_SCHEMAS = {
  WorkerHealth: WorkerHealthSchema,
  JobRequest: JobRequestSchema,
  JobResult: JobResultSchema,
  FormatRequest: FormatRequestSchema,
  FormatResult: FormatResultSchema,
} as const;
export type WorkerMessageType = keyof typeof WORKER_MESSAGE_SCHEMAS;
