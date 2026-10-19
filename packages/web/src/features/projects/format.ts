// Text formatting of the projects feature.

import type { BuildView, CompileJobView } from '@labtex/shared';
import { formatElapsed } from '../../app/format.ts';

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

/** List times (DESIGN §4.1): today `HH:mm`, this week the weekday, earlier `M/D` (another year `YYYY/M/D`). */
export function formatListTime(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(now);
  const startOfToday = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  if (ts >= startOfToday) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (ts >= startOfToday - 6 * 86_400_000) return WEEKDAYS[d.getDay()]!;
  if (d.getFullYear() === n.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/** "12.4 MB" style sizes for the import drop zone. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** A zip's name without the extension: the default paper name of an import. */
export function nameFromZip(fileName: string): string {
  return fileName.replace(/\.zip$/i, '').trim();
}

/** "刚刚", "2 分钟前", "3 小时前". */
export function formatAgo(ts: number, now: number = Date.now()): string {
  const ms = now - ts;
  return ms < 60_000 ? '刚刚' : `${formatElapsed(ms)}前`;
}

/**
 * The status line at the bottom of the phone's PDF tab (DESIGN §2.10): "编译 ✓ 2 分钟前 · 3 人在编辑".
 * The compile part describes the latest build (or a job in progress); null when there is nothing to say.
 */
export function mobileStatusText(compile: { build: BuildView | null; job: CompileJobView | null } | undefined, editing: number,
                                 now: number = Date.now()): string | null {
  const parts: string[] = [];
  const build = compile?.build ?? null;
  if (compile?.job) parts.push('正在编译…');
  else if (build) {
    const ago = formatAgo(build.finishedAt, now);
    if (build.outcome === 'ok') parts.push(`编译 ✓ ${ago}`);
    else if (build.outcome === 'errors') parts.push(`编译 ✖ ${build.errors} 个错误 · ${ago}`);
    else if (build.outcome === 'cancelled') parts.push(`编译已停止 · ${ago}`);
    else parts.push(`编译失败 · ${ago}`);
  }
  if (editing > 0) parts.push(`${editing} 人在编辑`);
  return parts.length > 0 ? parts.join(' · ') : null;
}
