// PDF download rate (ARCH §8.6 "测下载速率", REQUIREMENTS 访问速度): every Range response of a build's
// output.pdf that carried at least 64 KiB over the network is one sample, transferSize over the time the
// body took (responseEnd − responseStart, so the round trip before the first byte does not count). The
// median of the latest samples goes to app/stores/net.ts (`setDlKbps`, kbit/s); the NetPing loop carries
// it to the server, where the admin "网络" page shows the p50 per person.
//
// Cache hits report transferSize 0 and are skipped by the size floor, so re-opening a cached PDF does
// not count as an infinitely fast download.

/** The fields of a PerformanceResourceTiming entry used here. */
export interface ResourceSample {
  name: string;
  transferSize: number;
  responseStart: number;
  responseEnd: number;
}

export const MIN_SAMPLE_BYTES = 64 * 1024;
/** "按最近几次取中位数": the window the median is taken over. */
export const SAMPLE_WINDOW = 5;
/** NetPingSchema's upper bound for dlKbps (shared/netq.ts); a faster sample is clamped to it. */
export const MAX_KBPS = 1e8;

/** The artifact URL of a build's PDF (ARCH §6.12, BINARY.artifact). */
const PDF_ARTIFACT = /\/api\/projects\/\d+\/builds\/[0-9a-z]+-[0-9a-z]+\/files\/output\.pdf(?:$|[?#])/;

export function isPdfArtifactUrl(url: string): boolean {
  return PDF_ARTIFACT.test(url);
}

/** kbit/s of one response, or null when it is not a usable sample. */
export function sampleKbps(e: ResourceSample): number | null {
  if (!isPdfArtifactUrl(e.name) || e.transferSize < MIN_SAMPLE_BYTES) return null;
  const ms = e.responseEnd - e.responseStart;
  if (!(ms > 0)) return null;
  // bytes · 8 / ms = bits per millisecond = kbit/s
  return Math.min(MAX_KBPS, (e.transferSize * 8) / ms);
}

export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Keeps the latest SAMPLE_WINDOW samples and reports their median, rounded to whole kbit/s. */
export class ThroughputMeter {
  private samples: number[] = [];
  private readonly report: (kbps: number) => void;

  constructor(report: (kbps: number) => void) {
    this.report = report;
  }

  /** Feeds resource entries; reports once if any of them was a sample. */
  add(entries: readonly ResourceSample[]): void {
    let added = false;
    for (const e of entries) {
      const kbps = sampleKbps(e);
      if (kbps === null) continue;
      this.samples.push(kbps);
      added = true;
    }
    if (!added) return;
    if (this.samples.length > SAMPLE_WINDOW) this.samples = this.samples.slice(-SAMPLE_WINDOW);
    this.report(Math.round(median(this.samples)));
  }

  get count(): number {
    return this.samples.length;
  }
}

/**
 * Watches the page's resource timeline for PDF artifact responses (PerformanceObserver with the buffered
 * entries, so responses that finished before the viewer mounted count too). Returns the stop function.
 * Without PerformanceObserver it falls back to reading performance.getEntriesByType('resource') whenever
 * `poll` is called by the viewer (after a document finished loading).
 */
export function watchPdfDownloads(meter: ThroughputMeter): { poll(): void; stop(): void } {
  const seen = new WeakSet<object>();
  const feed = (list: readonly PerformanceEntry[]) => {
    const fresh: ResourceSample[] = [];
    for (const e of list) {
      if (seen.has(e) || !('transferSize' in e)) continue;
      seen.add(e);
      fresh.push(e as PerformanceResourceTiming);
    }
    meter.add(fresh);
  };
  let observer: PerformanceObserver | null = null;
  if (typeof PerformanceObserver === 'function' && PerformanceObserver.supportedEntryTypes?.includes('resource')) {
    observer = new PerformanceObserver(list => feed(list.getEntries()));
    observer.observe({ type: 'resource', buffered: true });
  }
  return {
    poll() {
      if (!observer && typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
        feed(performance.getEntriesByType('resource'));
      }
    },
    stop() {
      observer?.disconnect();
      observer = null;
    },
  };
}
