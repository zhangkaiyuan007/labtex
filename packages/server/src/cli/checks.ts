// Check results of `labtex verify` and `labtex doctor`, and the table they are printed as.

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
  /** Individual findings behind a warn / fail (capped by the producer), printed under the row. */
  problems?: string[];
}

export function ok(name: string, detail: string): CheckResult {
  return { name, status: 'ok', detail };
}
export function warn(name: string, detail: string, problems?: string[]): CheckResult {
  return { name, status: 'warn', detail, ...(problems?.length ? { problems } : {}) };
}
export function fail(name: string, detail: string, problems?: string[]): CheckResult {
  return { name, status: 'fail', detail, ...(problems?.length ? { problems } : {}) };
}

export function hasFailure(results: readonly CheckResult[]): boolean {
  return results.some(r => r.status === 'fail');
}

/** Problems listed per check before "… and N more". */
export const MAX_PROBLEMS = 10;

export function capProblems(list: string[]): string[] {
  return list.length <= MAX_PROBLEMS ? list : [...list.slice(0, MAX_PROBLEMS), `… and ${list.length - MAX_PROBLEMS} more`];
}

/** Terminal columns taken by `s`: East Asian wide and fullwidth characters take two. */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    const wide = (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}

function pad(s: string, width: number): string {
  return s + ' '.repeat(Math.max(0, width - displayWidth(s)));
}

const LABEL: Record<CheckStatus, string> = { ok: 'OK', warn: 'WARN', fail: 'FAIL' };

/** A plain-text table: status, check, detail; problems indented below their row. */
export function formatChecks(results: readonly CheckResult[]): string {
  const nameWidth = Math.max(5, ...results.map(r => displayWidth(r.name)));
  const lines = [`${pad('STATUS', 6)}  ${pad('CHECK', nameWidth)}  DETAIL`];
  for (const r of results) {
    lines.push(`${pad(LABEL[r.status], 6)}  ${pad(r.name, nameWidth)}  ${r.detail}`);
    for (const p of r.problems ?? []) lines.push(`${' '.repeat(8 + nameWidth + 2)}- ${p}`);
  }
  const counts = (s: CheckStatus) => results.filter(r => r.status === s).length;
  lines.push('', `${counts('ok')} ok, ${counts('warn')} warning(s), ${counts('fail')} failure(s)`);
  return `${lines.join('\n')}\n`;
}
