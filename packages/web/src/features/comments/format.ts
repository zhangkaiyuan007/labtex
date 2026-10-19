// Text rules of the comment card (DESIGN §4.10).

/** Card timestamps: "10 月 14 日 15:05" this year, "2025 年 10 月 14 日 15:05" before. */
export function formatCommentTime(at: number, now: number = Date.now()): string {
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const md = `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm}`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()} 年 ${md}`;
}

/** Longest comment body shown before "展开" (DESIGN §4.10). */
export const COMMENT_PREVIEW_CHARS = 100;
/** A body is cut before its third line break (at most three lines), or at 100 characters if that comes first. */
const COMMENT_PREVIEW_BREAKS = 3;

/** The collapsed form of a comment body, or null when it is short enough to show whole. */
export function collapsedBody(body: string): string | null {
  let cut = Array.from(body).length > COMMENT_PREVIEW_CHARS ? charOffset(body, COMMENT_PREVIEW_CHARS) : body.length;
  let breaks = 0;
  for (let i = body.indexOf('\n'); i !== -1; i = body.indexOf('\n', i + 1)) {
    if (++breaks === COMMENT_PREVIEW_BREAKS) {
      cut = Math.min(cut, i);
      break;
    }
  }
  return cut < body.length ? `${body.slice(0, cut).trimEnd()}…` : null;
}

/** UTF-16 offset of the n-th code point (so a cut never splits a surrogate pair). */
function charOffset(s: string, n: number): number {
  let i = 0;
  for (let k = 0; k < n && i < s.length; k++) i += s.codePointAt(i)! > 0xffff ? 2 : 1;
  return i;
}

/** "sections/method.tex" → "method.tex". */
export function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}
