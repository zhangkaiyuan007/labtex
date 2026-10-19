// Client-side downscaling of screenshots (ARCH §8.8, §11 WP2 acceptance): a 3 MB PNG screenshot becomes a
// WebP with its long edge at most 2560 (a JPEG where the canvas cannot make WebP); "原图" sends it as is;
// GIF and non-images are never touched. happy-dom has no canvas, so the codec is a recording fake.

import { describe, expect, test, vi } from 'vitest';
import { DOWNSCALE_EDGE, DOWNSCALE_QUALITY, fitWithin, prepareImage, type DecodedImage, type ImageCodec } from './images.ts';

/** A codec whose decoder reports `size` and whose encoder makes `bytes`-long blobs of the type it supports. */
function fakeCodec(size: { width: number; height: number }, opts: { webp?: boolean; bytes?: number } = {}) {
  const closed = vi.fn();
  const encode = vi.fn(async (_img: DecodedImage, width: number, height: number, type: string, _q: number) => {
    // A canvas that cannot encode WebP silently hands back a PNG (UNVERIFIED Safari behaviour, G12).
    const actual = type === 'image/webp' && opts.webp === false ? 'image/png' : type;
    return new Blob([new Uint8Array(opts.bytes ?? 200_000)], { type: actual });
  });
  const codec: ImageCodec = {
    decode: vi.fn(async () => ({ ...size, close: closed })),
    encode,
  };
  return { codec, encode, closed };
}

const MB = 1024 * 1024;
const png = (bytes: number, name = 'Screenshot 2026-10-15.png') => new File([new Uint8Array(bytes)], name, { type: 'image/png' });

describe('prepareImage', () => {
  test('a 3 MB PNG screenshot becomes a WebP with the long edge ≤ 2560', async () => {
    const { codec, encode, closed } = fakeCodec({ width: 3840, height: 2160 });
    const r = await prepareImage(png(3 * MB), { codec });
    expect(r.downscaled).toBe(true);
    expect(r.file.type).toBe('image/webp');
    expect(r.file.name).toBe('Screenshot 2026-10-15.webp');
    expect(Math.max(r.width!, r.height!)).toBe(DOWNSCALE_EDGE);
    expect({ width: r.width, height: r.height }).toEqual({ width: 2560, height: 1440 });
    expect(encode).toHaveBeenCalledWith(expect.anything(), 2560, 1440, 'image/webp', DOWNSCALE_QUALITY);
    expect(r.file.size).toBeLessThan(3 * MB);
    expect(closed).toHaveBeenCalled();
  });

  test('when the canvas cannot make WebP, JPEG 0.85 instead', async () => {
    const { codec, encode } = fakeCodec({ width: 3000, height: 3000 }, { webp: false });
    const r = await prepareImage(png(3 * MB), { codec });
    expect(r.file.type).toBe('image/jpeg');
    expect(r.file.name).toBe('Screenshot 2026-10-15.jpg');
    expect(encode.mock.calls.map(c => c[3])).toEqual(['image/webp', 'image/jpeg']);
    expect(encode).toHaveBeenLastCalledWith(expect.anything(), 2560, 2560, 'image/jpeg', DOWNSCALE_QUALITY);
  });

  test('"原图" sends the file untouched', async () => {
    const { codec } = fakeCodec({ width: 3840, height: 2160 });
    const file = png(3 * MB);
    const r = await prepareImage(file, { codec, original: true });
    expect(r.file).toBe(file);
    expect(r.downscaled).toBe(false);
    expect(codec.decode).not.toHaveBeenCalled();
  });

  test('small images stay as they are; a long edge alone still gets scaled down', async () => {
    const small = fakeCodec({ width: 1200, height: 800 });
    const f = png(400_000);
    expect((await prepareImage(f, { codec: small.codec })).file).toBe(f);
    expect(small.encode).not.toHaveBeenCalled();

    // Under 1 MB but 4000 px wide: still scaled down (the long edge rule).
    const wide = fakeCodec({ width: 4000, height: 1000 }, { bytes: 100_000 });
    const r = await prepareImage(png(900_000), { codec: wide.codec });
    expect(r.downscaled).toBe(true);
    expect({ width: r.width, height: r.height }).toEqual({ width: 2560, height: 640 });
  });

  test('a re-encode that is not smaller is dropped when the edge was fine', async () => {
    const { codec } = fakeCodec({ width: 1000, height: 1000 }, { bytes: 3 * MB });
    const f = png(2 * MB);
    const r = await prepareImage(f, { codec });
    expect(r.file).toBe(f);
    expect(r.downscaled).toBe(false);
  });

  test('GIF, SVG, PDF and other files are never decoded', async () => {
    const { codec } = fakeCodec({ width: 4000, height: 4000 });
    for (const file of [
      new File([new Uint8Array(3 * MB)], 'anim.gif', { type: 'image/gif' }),
      new File(['<svg/>'], 'fig.svg', { type: 'image/svg+xml' }),
      new File([new Uint8Array(3 * MB)], 'paper.pdf', { type: 'application/pdf' }),
      new File(['x'], 'notes.txt', { type: 'text/plain' }),
    ]) {
      expect((await prepareImage(file, { codec })).file).toBe(file);
    }
    expect(codec.decode).not.toHaveBeenCalled();
  });

  test('an image that cannot be decoded goes as it is', async () => {
    const codec: ImageCodec = { decode: vi.fn(async () => { throw new Error('bad'); }), encode: vi.fn() };
    const f = png(3 * MB);
    expect((await prepareImage(f, { codec })).file).toBe(f);
  });
});

describe('fitWithin', () => {
  test('keeps the aspect ratio and never upscales', () => {
    expect(fitWithin(5120, 2880)).toEqual({ width: 2560, height: 1440 });
    expect(fitWithin(1000, 6000)).toEqual({ width: 427, height: 2560 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
  });
});
