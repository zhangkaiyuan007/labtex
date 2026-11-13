// Text of the history page (DESIGN §2.7): times, day groups, change counts, sections, sizes, triggers.

import type { CommitView, FileDiff, SnapshotTrigger } from '@labtex/shared';

const pad2 = (n: number) => String(n).padStart(2, '0');

/** "10:42" */
export function formatTime(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function dayKey(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** The sticky day header: "今天", "昨天", "10月12日", or "2025年10月12日" in another year. */
export function formatDay(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const day = dayKey(d);
  const today = new Date(now);
  if (day === dayKey(today)) return '今天';
  today.setDate(today.getDate() - 1);   // calendar arithmetic, so a DST day of 23 or 25 hours is still "yesterday"
  if (day === dayKey(today)) return '昨天';
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}年${md}`;
}

/** "10:42" today, otherwise "10月12日 10:42" (the restore dialog's "恢复成 … 的样子"). */
export function formatMoment(ms: number, now: number = Date.now()): string {
  const day = formatDay(ms, now);
  return day === '今天' ? formatTime(ms) : `${day} ${formatTime(ms)}`;
}

/** Splits commits (newest first) into consecutive day groups. */
export function groupByDay<C extends { createdAt: number }>(commits: readonly C[], now: number = Date.now()): Array<{ label: string; commits: C[] }> {
  const groups: Array<{ label: string; commits: C[] }> = [];
  for (const c of commits) {
    const label = formatDay(c.createdAt, now);
    const last = groups.at(-1);
    if (last && last.label === label) last.commits.push(c);
    else groups.push({ label, commits: [c] });
  }
  return groups;
}

/** 1318 → "1,318" */
export function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

/** "+1,318 −257", leaving out a zero side ("+38"); nothing changed → "". */
export function formatChurn(additions: number, deletions: number): string {
  const parts: string[] = [];
  if (additions > 0) parts.push(`+${formatCount(additions)}`);
  if (deletions > 0) parts.push(`−${formatCount(deletions)}`);
  return parts.join(' ');
}

/** '3.2 Setup' → '§3.2'; an unnumbered heading keeps its title. */
export function sectionMark(label: string): string {
  const m = /^([0-9A-Z]+(?:\.[0-9]+)*|[IVXLCDM]+) (.*)$/.exec(label);
  return m ? `§${m[1]}` : label;
}

/** Line 3 of a snapshot entry: "+1,318 −257 · §3.2 §4". */
export function commitSummary(c: Pick<CommitView, 'additions' | 'deletions' | 'filesChanged' | 'sections'>): string {
  const churn = formatChurn(c.additions, c.deletions) || `${c.filesChanged} 个文件`;
  return c.sections.length === 0 ? churn : `${churn} · ${c.sections.map(sectionMark).join(' ')}`;
}

/** 124 KB, 1.2 MB … (binary files: "已修改（124 KB → 131 KB）"). */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/** What a binary or oversized file's diff says instead of lines. */
export function sizeChange(f: Pick<FileDiff, 'status' | 'oldSize' | 'newSize'>): string {
  const old = f.oldSize === null ? null : formatSize(f.oldSize);
  const neu = f.newSize === null ? null : formatSize(f.newSize);
  if (f.status === 'A') return neu ? `新增（${neu}）` : '新增';
  if (f.status === 'D') return old ? `已删除（${old}）` : '已删除';
  if (old && neu) return `已修改（${old} → ${neu}）`;
  return '已修改';
}

/** Lines added and removed in one file, from its hunks. */
export function fileChurn(f: Pick<FileDiff, 'hunks'>): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const h of f.hunks) for (const l of h.lines) {
    if (l.t === '+') additions++;
    else if (l.t === '-') deletions++;
  }
  return { additions, deletions };
}

/** Accessible names of the trigger icons. */
export const TRIGGER_LABELS: Readonly<Record<SnapshotTrigger, string>> = {
  idle: '停止编辑后自动保存',
  interval: '持续编辑时定时保存',
  manual: '手动保存',
  anchor: '引用或批注前保存',
  'pre-restore': '恢复前保存',
  restore: '恢复版本',
  import: '新建或导入',
  shutdown: '服务器重启前保存',
  pull: 'git pull 前保存',
  push: 'git push',
};

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}
