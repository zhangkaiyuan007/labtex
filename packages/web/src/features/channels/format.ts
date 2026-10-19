// Display helpers of the channels feature: object colours (DESIGN §3.5), times (DESIGN §4.1, §4.6.1,
// §2.3 date chips), sizes and short names. Pure functions; `now` is injectable for tests.

import type { Topic } from '@labtex/shared';
import { objectColorOf, OBJECT_COLORS, type ObjectColor } from '../../app/object-color.ts';

export { hashIndex, OBJECT_COLORS, type ObjectColor } from '../../app/object-color.ts';
export { paperAbbrev } from '../../app/ui/DocTile.tsx';

/**
 * A channel's colour. The schema has no colour column (DESIGN §3.5 "建频道时选" has no data source,
 * ARCH appendix D), so it is derived from the id: stable across sessions and readers.
 */
export function channelColor(channelId: number): ObjectColor {
  return objectColorOf(channelId);
}

/** Papers: hashed by project id over the first five colours (DESIGN §3.5). */
export function paperColor(projectId: number): ObjectColor {
  return objectColorOf(projectId);
}

/** Discussion topics rotate by creation order (ids are monotonic); papers use the paper's colour. */
export function topicColor(t: Pick<Topic, 'id' | 'kind' | 'projectId'>): ObjectColor {
  if (t.kind === 'paper' && t.projectId !== null) return paperColor(t.projectId);
  if (t.kind === 'general') return 'grey';
  return OBJECT_COLORS[t.id % OBJECT_COLORS.length]!;
}

/** First character (code point) of a name, for squircles and topic icons. */
export function firstGlyph(name: string): string {
  const ch = Array.from(name.trim())[0] ?? '#';
  return /\p{Ll}/u.test(ch) ? ch.toUpperCase() : ch;
}


// ---------------------------------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, '0');
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function clock(at: number): string {
  const d = new Date(at);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Local calendar day, for grouping and date chips. */
export function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function startOfDay(at: number): number {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * List times (DESIGN §4.1): today "HH:mm", within the last week the weekday, older "M/D" (with the year
 * when it is not this year).
 */
export function listTime(at: number | null, now = Date.now()): string {
  if (at === null) return '';
  const today = startOfDay(now);
  if (at >= today) return clock(at);
  if (at >= today - 6 * 86_400_000) {
    if (at >= today - 86_400_000) return '昨天';
    return WEEKDAYS[new Date(at).getDay()]!;
  }
  const d = new Date(at);
  return d.getFullYear() === new Date(now).getFullYear() ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/** Date chip text: "今天", "昨天", "10 月 14 日 周二", or with the year when it is not this year. */
export function dayLabel(at: number, now = Date.now()): string {
  const today = startOfDay(now);
  if (at >= today && at < today + 86_400_000) return '今天';
  if (at >= today - 86_400_000 && at < today) return '昨天';
  const d = new Date(at);
  const md = `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${WEEKDAYS[d.getDay()]}`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()} 年 ${md}`;
}

/** Full timestamp for tooltips: "2026 年 10 月 14 日 10:02". */
export function fullTime(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 ${clock(at)}`;
}

/** "刚刚", "12 秒前", "3 分钟前", "2 小时前", "4 天前", then the date. */
export function ago(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 5) return '刚刚';
  if (s < 60) return `${s} 秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const days = Math.floor(h / 24);
  if (days < 7) return `${days} 天前`;
  return listTime(at, now);
}

/** "1.2 MB", "380 KB", "12 B". */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/** The file type label of an attachment: the extension in capitals ("PDF"), else the MIME subtype. */
export function fileKind(filename: string, mime: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot > 0 && dot < filename.length - 1) return filename.slice(dot + 1).toUpperCase().slice(0, 8);
  return (mime.split('/')[1] ?? mime).toUpperCase().slice(0, 8);
}

/** DESIGN §4.6.1 attachment colours: .pdf danger, .tex/.bib blue, archives warning, the rest grey. */
export function fileTone(filename: string): 'pdf' | 'tex' | 'archive' | 'other' {
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  if (ext === 'pdf') return 'pdf';
  if (['tex', 'bib', 'sty', 'cls', 'bst'].includes(ext)) return 'tex';
  if (['zip', 'gz', 'tgz', 'tar', '7z', 'rar', 'xz', 'bz2'].includes(ext)) return 'archive';
  return 'other';
}

/**
 * "来自批注" excerpt (DESIGN §4.6.1): at most 64 characters, cut at the first space after the 32nd, with
 * "…" when shortened.
 */
export function promotedExcerpt(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= 64) return text;
  let cut = 64;
  for (let i = 32; i < 64; i++) {
    if (/\s/.test(chars[i]!)) {
      cut = i;
      break;
    }
  }
  return `${chars.slice(0, cut).join('').trimEnd()}…`;
}
