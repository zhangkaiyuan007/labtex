// The server's clock, as this tab estimates it. Other people's presence carries server-stamped times
// (`lastInputAt`, the collab hook stamps it with its receipt time; server fix "idle decided by the client's
// clock"), so "N 秒前" and the idle rule must compare them with the server's now, not with a local clock
// that may be minutes off. The offset is taken from every SSE `hello` (`serverTime` against the local time of
// arrival; the half round trip it misses is far below the second granularity of what it serves).

let offsetMs = 0;

/** At an SSE `hello`: the server said it is `serverTime`. */
export function noteServerTime(serverTime: number, localNow: number = Date.now()): void {
  if (Number.isFinite(serverTime)) offsetMs = serverTime - localNow;
}

/** Server time now (ms since the epoch): the local clock corrected by the last hello. */
export function serverNow(): number {
  return Date.now() + offsetMs;
}

/** serverTime − localTime at the last hello (0 before the first). */
export function serverClockOffset(): number {
  return offsetMs;
}

/** Tests. */
export function resetServerClockForTests(): void {
  offsetMs = 0;
}
