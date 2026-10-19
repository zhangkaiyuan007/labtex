// PDF download rate (ARCH §8.6 "测下载速率"): Range responses of a build's output.pdf of at least 64 KiB,
// bytes over body time, median of the latest few, written to useNet as kbit/s.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNet } from '../../../app/stores/net.ts';
import { isPdfArtifactUrl, MAX_KBPS, MIN_SAMPLE_BYTES, SAMPLE_WINDOW, sampleKbps, ThroughputMeter, watchPdfDownloads, type ResourceSample } from './throughput.ts';

const PDF = 'http://localhost/api/projects/7/builds/mgj1s2x0-ab12/files/output.pdf';
const KiB = 1024;

/** A Range response of `bytes` whose body took `ms`. */
function entry(bytes: number, ms: number, name = PDF): ResourceSample {
  return { name, transferSize: bytes, responseStart: 1000, responseEnd: 1000 + ms };
}

describe('sampleKbps', () => {
  it('is kbit/s of the body: a 128 KiB chunk in 100 ms is ~10.5 Mbit/s', () => {
    expect(sampleKbps(entry(128 * KiB, 100))).toBeCloseTo(10_485.76, 2);
    // 1 MiB over 1 s on a 8 Mbit/s line
    expect(sampleKbps(entry(1024 * KiB, 1000))).toBeCloseTo(8388.608, 3);
  });

  it('only counts PDF artifacts of a build', () => {
    expect(isPdfArtifactUrl(PDF)).toBe(true);
    expect(isPdfArtifactUrl('/api/projects/7/builds/mgj1s2x0-ab12/files/output.pdf?x=1')).toBe(true);
    expect(sampleKbps(entry(256 * KiB, 100, PDF.replace('output.pdf', 'log.json')))).toBeNull();
    expect(sampleKbps(entry(256 * KiB, 100, 'http://localhost/api/files/3/raw'))).toBeNull();
    expect(sampleKbps(entry(256 * KiB, 100, 'http://localhost/assets/pdf.worker-abc.mjs'))).toBeNull();
  });

  it('skips small responses, cache hits and responses without a measurable body time', () => {
    expect(sampleKbps(entry(MIN_SAMPLE_BYTES - 1, 10))).toBeNull();
    expect(sampleKbps(entry(MIN_SAMPLE_BYTES, 10))).not.toBeNull();
    expect(sampleKbps(entry(0, 0))).toBeNull();   // served from the HTTP cache
    expect(sampleKbps(entry(256 * KiB, 0))).toBeNull();
  });

  it('stays within the range NetPing accepts', () => {
    expect(sampleKbps(entry(1e9, 0.001))).toBe(MAX_KBPS);
  });
});

describe('ThroughputMeter', () => {
  it('reports the rounded median of the latest samples', () => {
    const report = vi.fn();
    const m = new ThroughputMeter(report);
    m.add([entry(128 * KiB, 100)]);
    expect(report).toHaveBeenLastCalledWith(10_486);
    m.add([entry(128 * KiB, 1000), entry(128 * KiB, 500)]);   // 1048.6, 2097.2
    expect(report).toHaveBeenLastCalledWith(2097);
    expect(report).toHaveBeenCalledTimes(2);   // once per batch
  });

  it('forgets samples older than the window', () => {
    const report = vi.fn();
    const m = new ThroughputMeter(report);
    m.add(Array.from({ length: SAMPLE_WINDOW }, () => entry(128 * KiB, 1000)));   // slow line, 1048.6 each
    m.add(Array.from({ length: SAMPLE_WINDOW }, () => entry(128 * KiB, 100)));    // then fast, 10485.8 each
    expect(m.count).toBe(SAMPLE_WINDOW);
    expect(report).toHaveBeenLastCalledWith(10_486);
  });

  it('does not report a batch without samples', () => {
    const report = vi.fn();
    new ThroughputMeter(report).add([entry(10 * KiB, 50), entry(0, 0)]);
    expect(report).not.toHaveBeenCalled();
  });
});

describe('watchPdfDownloads → useNet.dlKbps', () => {
  class FakeObserver {
    static instances: FakeObserver[] = [];
    static supportedEntryTypes = ['resource'];
    options: PerformanceObserverInit | null = null;
    readonly cb: (list: { getEntries(): PerformanceEntry[] }) => void;
    constructor(cb: (list: { getEntries(): PerformanceEntry[] }) => void) {
      this.cb = cb;
      FakeObserver.instances.push(this);
    }
    observe(o: PerformanceObserverInit) {
      this.options = o;
    }
    disconnect = vi.fn();
    deliver(entries: ResourceSample[]) {
      this.cb({ getEntries: () => entries as unknown as PerformanceEntry[] });
    }
  }

  beforeEach(() => {
    FakeObserver.instances = [];
    useNet.getState().reset();
    vi.stubGlobal('PerformanceObserver', FakeObserver);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('writes a plausible rate for the PDF responses the page saw, including earlier ones', () => {
    const meter = new ThroughputMeter(k => useNet.getState().setDlKbps(k));
    const w = watchPdfDownloads(meter);
    const obs = FakeObserver.instances[0]!;
    expect(obs.options).toEqual({ type: 'resource', buffered: true });

    // A 3 MB PDF over a ~10 Mbit/s cross-border link, in 128 KiB Range chunks of ~100 ms each.
    obs.deliver([entry(128 * KiB, 104), entry(128 * KiB, 98), entry(600, 30, PDF.replace('output.pdf', 'log.json'))]);
    const kbps = useNet.getState().dlKbps!;
    expect(kbps).toBeGreaterThan(9000);
    expect(kbps).toBeLessThan(12_000);

    w.stop();
    expect(obs.disconnect).toHaveBeenCalled();
  });

  it('counts an entry once even when it is delivered again', () => {
    const report = vi.fn();
    const w = watchPdfDownloads(new ThroughputMeter(report));
    const e = entry(128 * KiB, 100);
    FakeObserver.instances[0]!.deliver([e]);
    FakeObserver.instances[0]!.deliver([e]);
    expect(report).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('falls back to the resource timeline when there is no PerformanceObserver', () => {
    vi.stubGlobal('PerformanceObserver', undefined);
    const entries = [entry(256 * KiB, 200)];
    const spy = vi.spyOn(performance, 'getEntriesByType').mockReturnValue(entries as unknown as PerformanceEntryList);
    const meter = new ThroughputMeter(k => useNet.getState().setDlKbps(k));
    const w = watchPdfDownloads(meter);
    expect(useNet.getState().dlKbps).toBeNull();
    w.poll();
    expect(useNet.getState().dlKbps).toBe(Math.round((256 * KiB * 8) / 200));
    w.poll();   // the same entries are not counted twice
    expect(meter.count).toBe(1);
    spy.mockRestore();
  });
});
