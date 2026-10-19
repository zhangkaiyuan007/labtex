// The A → B keystroke latency probe (ARCH §9.6 `latency.spec.ts`; REQUIREMENTS 访问速度): page A types a known
// sequence at the end of a marker line, page B notes when each character becomes visible, and the two clocks
// are aligned so the differences are latencies.
//
//   A  installKeyRecorder(a)   every keydown, at capture time: performance.timeOrigin + event.timeStamp
//   B  installReceiver(b, …)   a MutationObserver on the editor content. The i-th keystroke has arrived when
//                              the marker line's text after the marker starts with the first i characters of
//                              the sequence. Text inside contenteditable=false widgets (remote cursor labels)
//                              does not count.
//      clockOffset(a, b)       B's clock minus A's, from the A–B–A sample with the tightest bracket
//      summarize(…)            latencies after a warm-up, nearest-rank p50 / p95, max
//
// latency.spec.ts drives it against the real editor (@integration) and, as a harness check that runs today,
// against two plain pages joined by a relay with a known delay.

import type { Page } from '@playwright/test';

export const LATENCY_MARKER = '% latency:';

/** `n` lowercase letters a, b, c, …, z, a, …: the characters A types. */
export function keySequence(n: number): string {
  return Array.from({ length: n }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
}

/** Globals the probe keeps in the two pages. */
interface ProbeWindow { __ltKeys?: number[]; __ltSeen?: number[] }

/** Nearest-rank percentile of an ascending array. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new Error('percentile of an empty sample');
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

/** B's clock minus A's from the A–B–A sample with the smallest bracket; `error` is half that bracket. */
export async function clockOffset(a: Page, b: Page, samples = 9): Promise<{ offset: number; error: number }> {
  const now = () => performance.timeOrigin + performance.now();
  let best = { offset: 0, error: Number.POSITIVE_INFINITY };
  for (let i = 0; i < samples; i++) {
    const a1 = await a.evaluate(now);
    const tb = await b.evaluate(now);
    const a2 = await a.evaluate(now);
    if ((a2 - a1) / 2 < best.error) best = { offset: tb - (a1 + a2) / 2, error: (a2 - a1) / 2 };
  }
  return best;
}

/** Page A: records the time of every printable keydown (capture phase, before the editor handles it). */
export async function installKeyRecorder(a: Page): Promise<void> {
  await a.evaluate(() => {
    const w = window as unknown as ProbeWindow;
    const keys: number[] = (w.__ltKeys = []);
    document.addEventListener('keydown', e => {
      if (e.key.length === 1) keys.push(performance.timeOrigin + e.timeStamp);
    }, true);
  });
}

/**
 * Page B: watches `contentSelector` (CodeMirror's `.cm-content`) and records when each character of `sequence`
 * shows up after `marker` in a `lineSelector` element.
 */
export async function installReceiver(b: Page, o: { marker: string; sequence: string; contentSelector?: string; lineSelector?: string }): Promise<void> {
  await b.evaluate(({ marker, sequence, contentSelector, lineSelector }) => {
    const w = window as unknown as ProbeWindow;
    const seen: number[] = (w.__ltSeen = []);
    const content = document.querySelector(contentSelector);
    if (!content) throw new Error(`latency probe: no ${contentSelector} in page B`);
    /** The line's own text: text nodes outside widgets (contenteditable=false). */
    const textOf = (line: Element) => {
      let s = '';
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.parentElement?.closest('[contenteditable="false"]')) s += n.nodeValue ?? '';
      }
      return s;
    };
    const check = () => {
      const at = performance.timeOrigin + performance.now();
      for (const line of content.querySelectorAll(lineSelector)) {
        const text = textOf(line);
        const i = text.indexOf(marker);
        if (i === -1) continue;
        const typed = text.slice(i + marker.length);
        let n = 0;
        while (n < typed.length && n < sequence.length && typed[n] === sequence[n]) n++;
        while (seen.length < n) seen.push(at);
        return;
      }
    };
    new MutationObserver(check).observe(content, { subtree: true, childList: true, characterData: true });
  }, { contentSelector: '.cm-content', lineSelector: '.cm-line', ...o });
}

/** Presses the characters of `sequence` on page A, one every `intervalMs` (on a fixed schedule, not drifting). */
export async function typeSequence(a: Page, sequence: string, intervalMs: number): Promise<void> {
  const start = Date.now();
  for (let i = 0; i < sequence.length; i++) {
    await a.keyboard.press(sequence[i]!);
    const next = start + (i + 1) * intervalMs;
    await new Promise(r => setTimeout(r, Math.max(0, next - Date.now())));
  }
}

/** How many characters page B has seen so far. */
export function seenCount(b: Page): Promise<number> {
  return b.evaluate(() => (window as unknown as ProbeWindow).__ltSeen?.length ?? 0);
}

export interface LatencyResult {
  n: number;
  p50: number;
  p95: number;
  max: number;
  clockOffsetMs: number;
  clockErrorMs: number;
  /** Per keystroke after the warm-up, in typing order (ms). */
  latencies: number[];
}

/** Collects both pages' timestamps and turns them into latencies, dropping the first `warmup` keystrokes. */
export async function collectLatencies(a: Page, b: Page, clock: { offset: number; error: number }, warmup: number): Promise<LatencyResult> {
  const keys = await a.evaluate(() => (window as unknown as ProbeWindow).__ltKeys ?? []);
  const seen = await b.evaluate(() => (window as unknown as ProbeWindow).__ltSeen ?? []);
  return summarize(keys, seen, clock, warmup);
}

export function summarize(keys: readonly number[], seen: readonly number[], clock: { offset: number; error: number }, warmup: number): LatencyResult {
  if (seen.length > keys.length) throw new Error(`latency probe: B saw ${seen.length} characters but A pressed ${keys.length} keys`);
  const latencies = seen.slice(warmup).map((t, i) => t - clock.offset - keys[i + warmup]!);
  const sorted = [...latencies].sort((x, y) => x - y);
  return {
    n: sorted.length, p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted.at(-1)!,
    clockOffsetMs: clock.offset, clockErrorMs: clock.error, latencies,
  };
}

/** The one-line summary for the CI log (scripts/ci.sh greps nothing; humans read the `[latency]` lines). */
export function latencyLine(label: string, r: LatencyResult): string {
  const ms = (v: number) => v.toFixed(1);
  return `[latency] ${label}: n=${r.n} p50=${ms(r.p50)} ms p95=${ms(r.p95)} ms max=${ms(r.max)} ms ` +
    `(clock alignment ±${ms(r.clockErrorMs)} ms)`;
}
