// Text formatting for the auth, settings and admin pages (DESIGN §2.1, §2.8, §2.9). Times are local.

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const pad = (n: number) => String(n).padStart(2, '0');

function startOfDay(at: number): number {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "18:00" */
export function formatClock(at: number): string {
  const d = new Date(at);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "10 月 21 日 18:00" (DESIGN §2.1 expiry line); the year only when it is not the current one. */
export function formatMonthDayTime(at: number, now = Date.now()): string {
  const d = new Date(at);
  const year = d.getFullYear() === new Date(now).getFullYear() ? '' : `${d.getFullYear()} 年 `;
  return `${year}${d.getMonth() + 1} 月 ${d.getDate()} 日 ${formatClock(at)}`;
}

/** Full timestamp for tooltips and the audit table: "2026-10-21 18:00:05". */
export function formatDateTime(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Past times, coarsest sensible unit (DESIGN §2.9 网络 "2 分钟前", "昨天 22:41"): 刚刚 · N 分钟前 · N 小时前
 * (same day) · 昨天 HH:MM · N 天前 (within a week) · 10 月 21 日.
 */
export function formatRelative(at: number, now = Date.now()): string {
  const diff = now - at;
  if (diff < MINUTE) return '刚刚';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟前`;
  const today = startOfDay(now);
  if (at >= today) return `${Math.floor(diff / HOUR)} 小时前`;
  if (at >= today - DAY) return `昨天 ${formatClock(at)}`;
  if (diff < 7 * DAY) return `${Math.max(2, Math.round((today - startOfDay(at)) / DAY))} 天前`;
  const d = new Date(at);
  const year = d.getFullYear() === new Date(now).getFullYear() ? '' : `${d.getFullYear()} 年 `;
  return `${year}${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

/** A remaining duration: "7 天", "5 小时", "12 分钟" (rounded; at least 1 of the unit). */
export function formatDuration(ms: number): string {
  if (ms >= DAY) return `${Math.max(1, Math.round(ms / DAY))} 天`;
  if (ms >= HOUR) return `${Math.max(1, Math.round(ms / HOUR))} 小时`;
  return `${Math.max(1, Math.ceil(ms / MINUTE))} 分钟`;
}

/** "7 天后过期（10 月 21 日 18:00）" (DESIGN §2.1). */
export function formatExpiry(expiresAt: number, now = Date.now()): string {
  if (expiresAt <= now) return '已过期';
  return `${formatDuration(expiresAt - now)}后过期（${formatMonthDayTime(expiresAt, now)}）`;
}

/** "剩 6 天" (DESIGN §2.8 active links). */
export function formatRemaining(expiresAt: number, now = Date.now()): string {
  return expiresAt <= now ? '已过期' : `剩 ${formatDuration(expiresAt - now)}`;
}

/** Thin grouping for long numbers, as DESIGN writes them: 86400 → "86 400". */
export function groupDigits(n: number): string {
  const [int, frac] = String(n).split('.');
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return frac === undefined ? grouped : `${grouped}.${frac}`;
}

/** DESIGN §2.9 网络: ≥ 1000 kbps → "12.4 Mbps" (one decimal), else "820 kbps". */
export function formatKbps(kbps: number): string {
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${Math.round(kbps)} kbps`;
}

export function formatMs(ms: number): string {
  return `${Math.round(ms)} ms`;
}

/**
 * "Chrome · Linux" from a User-Agent (DESIGN §2.9 登录设备). Order matters: Edge and Opera also say Chrome,
 * Chrome also says Safari, Android also says Linux.
 */
export function describeDevice(userAgent: string | null): string {
  if (!userAgent) return '未知设备';
  const ua = userAgent;
  const browser =
    /Edg(e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS\/|Chromium\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : null;
  const os =
    /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /HarmonyOS|OpenHarmony/.test(ua) ? 'HarmonyOS'
    : /Android/.test(ua) ? 'Android'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Linux/.test(ua) ? 'Linux'
    : null;
  if (browser && os) return `${browser} · ${os}`;
  return browser ?? os ?? ua.slice(0, 40);
}
