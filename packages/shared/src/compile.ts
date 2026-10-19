// Compile types shared by core (scheduler, routes, SSE) and web (compile UI).
// Frozen contract: copied verbatim from docs/ARCHITECTURE.md §6.2. Do not edit; propose changes in
// docs/contract-changes.md instead.

import type { Compiler, ShellEscape } from './types.ts';
import type { WorkerHealth } from './worker-protocol.ts';

export type Stage = 'fast' | 'full';
export type CompileMode = 'chain' | 'fast' | 'full';   // chain = 先 fast 再 full（手动编译默认，§6.4）；fast = 只出预览；full = 只跑完整编译
export type Trigger = 'manual' | 'auto' | 'background';
export type CompileOutcome = 'ok' | 'errors' | 'failed' | 'timeout' | 'cancelled' | 'internal';
export type FormatState = 'used' | 'missing' | 'failed' | 'fallback' | 'disabled' | 'unsupported';
export type ArtifactName = 'output.pdf' | 'output.log' | 'log.json' | 'output.synctex.gz' | 'output.blg' | 'output.aux' | 'output.bbl';   // aux、bbl 供下载（如投 arXiv）

export interface CompileJobView { projectId: number; state: 'queued' | 'running'; stage: Stage; trigger: Trigger;
  then: 'full' | null;                       // chain 的第一步（fast）完成后还会接一个 manual·full
  requestedBy: number[]; queuedAt: number; startedAt: number | null; queuePosition: number | null; buildId: string | null }
export interface BuildView { buildId: string; projectId: number; stage: Stage; trigger: Trigger;
  requestedBy: number[];                     // 手动：点按钮的人；auto：最近一次改动的人；background：触发它的那次 fast 的 requestedBy
  outcome: CompileOutcome; outcomeReason: string | null; hasPdf: boolean; errors: number; warnings: number;
  pageCount: number | null;                  // 从日志 "Output written on output.pdf (14 pages" 解析；解析不到为 null
  timeoutMs: number;                         // 这次作业实际用的超时（失败文案"编译超过 N 秒被终止"）
  engineImpl: string; compiler: Compiler; mainPath: string; formatState: FormatState; memoize: boolean; coldStart: boolean;
  cacheKey: string; cacheHit: boolean; queuedMs: number; durationMs: number; finishedAt: number; snapshotAt: number; pdfSize: number | null;
  artifacts: ArtifactName[]; firstError: { path: string | null; fileId: number | null; line: number | null; message: string } | null }
export interface CompileStateView {          // §6.5；GET …/compile 和 compile.state 事件都给
  dirty: boolean;                            // 最近一次派发（含缓存命中）取快照之后，项目内容又变了 → "有改动未编译" / "已过期"
  dirtySince: number | null;
  autoAt: number | null;                     // 预计自动编译的时间；自动编译关着、没人开 PDF 或 worker 不在线时为 null
  lastEditorId: number | null;
}
export type CompileAccepted =
  | { status: 'cached'; build: BuildView }
  | { status: 'attached' | 'queued' | 'running'; job: CompileJobView };
export interface CompileQueueView { worker: WorkerHealth | null; slots: number; reservedManual: number;
  running: CompileJobView[]; queued: CompileJobView[]; formatRunning: number[] /* projectIds */ }

export interface ParsedLog {
  entries: LogEntry[];          // 最多 500 条，按 error > warning > typesetting 排序
  errors: number; warnings: number; typesetting: number;
  truncated: boolean;           // 原始日志超过 4 MiB 时只解析前 4 MiB
  rawBytes: number;
}
export interface LogEntry {
  level: 'error' | 'warning' | 'typesetting' | 'info';
  source: 'latex' | 'bibtex' | 'biber' | 'engine' | 'labtex';
  message: string;              // 'Undefined control sequence.'
  path: string | null;          // 项目相对路径（去掉 /work/、./ 前缀；.labtex-main.tex 映射回主文件）
  fileId: number | null;        // 按快照的 path→fileId 回填；宏包内部文件为 null
  line: number | null;
  content: string | null;       // 出错上下文（l.12 那几行）
  raw: string;
  ruleId?: string;              // Overleaf 的提示规则 ID，前端据此显示中文提示
}
export interface PdfPosition { page: number; h: number; v: number; width: number; height: number }  // 单位 bp；原点在页面左上角；v 是框顶
export interface CodeLocation { fileId: number | null; path: string; line: number; column: number }
