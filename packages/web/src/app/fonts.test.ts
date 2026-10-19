import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRepoFile } from './testing/files.ts';
import { loadDeferredFonts, needsWebCjkFont, resetDeferredFontsForTests } from './fonts.ts';

const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

afterEach(() => resetDeferredFontsForTests());

describe('deferred fonts', () => {
  it('loads the Chinese font stylesheet after the first paint, when idle, once', () => {
    const order: string[] = [];
    const paints: (() => void)[] = [];
    const idles: (() => void)[] = [];
    const load = vi.fn(async () => order.push('load'));
    const opts = { userAgent: LINUX, load, afterPaint: (cb: () => void) => paints.push(cb), idle: (cb: () => void) => idles.push(cb) };
    loadDeferredFonts(opts);
    loadDeferredFonts(opts);
    expect(load).not.toHaveBeenCalled();
    expect(paints).toHaveLength(1);
    paints[0]!();
    expect(load).not.toHaveBeenCalled();
    idles[0]!();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('skips the download on platforms with a system Chinese font', () => {
    const uas = {
      windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15',
      iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1',
      android: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
      chromeos: 'Mozilla/5.0 (X11; CrOS x86_64 16181.61.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
    };
    for (const [name, ua] of Object.entries(uas)) expect(needsWebCjkFont(ua), name).toBe(false);
    expect(needsWebCjkFont(LINUX)).toBe(true);
    expect(needsWebCjkFont('Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0')).toBe(true);
    expect(needsWebCjkFont('')).toBe(true);

    const load = vi.fn(async () => {});
    loadDeferredFonts({ userAgent: uas.windows, load, afterPaint: cb => cb(), idle: cb => cb() });
    expect(load).not.toHaveBeenCalled();
  });

  it('survives a failed load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    loadDeferredFonts({ userAgent: LINUX, load: () => Promise.reject(new Error('offline')), afterPaint: cb => cb(), idle: cb => cb() });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    warn.mockRestore();
  });

  it('keeps Noto Sans SC out of the entry: only 400 and 600, and only in the deferred stylesheet', () => {
    const main = readRepoFile('packages/web/src/main.tsx');
    expect(main).not.toMatch(/noto-sans-sc/);
    const deferred = readRepoFile('packages/web/src/app/styles/fonts-cjk.css');
    expect([...deferred.matchAll(/@import '@fontsource\/noto-sans-sc\/(\d+)\.css'/g)].map(m => m[1])).toEqual(['400', '600']);
  });
});
