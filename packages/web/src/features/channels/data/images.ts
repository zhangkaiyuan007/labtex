// Client-side downscaling of pasted and dropped screenshots for weak uplinks (ARCH §8.8, latency-verify.md
// G12): an image larger than 1 MB or with a long edge over 2560 px is redrawn with its long edge at most
// 2560 and encoded as WebP at quality 0.85. Where the canvas cannot encode WebP (toBlob silently falls
// back to PNG, e.g. older Safari — UNVERIFIED, ARCH appendix B #21) it is encoded as JPEG 0.85 instead.
// GIF (animation), SVG, PDF and non-images are sent as they are, and so is anything when the user ticks
// "原图". A result that is not smaller than the original is dropped in favour of the original.
//
// Decoding and encoding are injectable (ImageCodec): happy-dom has no canvas, and the tests drive both.

export const DOWNSCALE_BYTES = 1024 * 1024;
export const DOWNSCALE_EDGE = 2560;
export const DOWNSCALE_QUALITY = 0.85;

/** Raster types worth re-encoding; GIF keeps its animation, SVG is not a bitmap. */
const SCALABLE = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/bmp']);

export interface DecodedImage { width: number; height: number; close?(): void }

export interface ImageCodec {
  decode(blob: Blob): Promise<DecodedImage>;
  /** Draws the image at width × height and encodes it; resolves null when the canvas cannot. */
  encode(img: DecodedImage, width: number, height: number, type: string, quality: number): Promise<Blob | null>;
}

/** The browser's codec: createImageBitmap + OffscreenCanvas (or a <canvas> where there is none). */
export const browserCodec: ImageCodec = {
  async decode(blob) {
    return createImageBitmap(blob);
  },
  async encode(img, width, height, type, quality) {
    const bitmap = img as ImageBitmap;
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, width, height);
      try {
        return await canvas.convertToBlob({ type, quality });
      } catch {
        return null;
      }
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    return new Promise(resolve => canvas.toBlob(resolve, type, quality));
  },
};

export function isScalableImage(type: string): boolean {
  return SCALABLE.has(type.toLowerCase());
}

/** The size that keeps the aspect ratio with the long edge at most `edge`. */
export function fitWithin(width: number, height: number, edge = DOWNSCALE_EDGE): { width: number; height: number } {
  const long = Math.max(width, height);
  if (long <= edge) return { width, height };
  const k = edge / long;
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

function renamed(name: string, ext: string): string {
  const dot = name.lastIndexOf('.');
  return `${dot > 0 ? name.slice(0, dot) : name}.${ext}`;
}

export interface PreparedFile {
  /** What will be uploaded. */
  file: File;
  /** Whether `file` is a re-encoded copy. */
  downscaled: boolean;
  width: number | null;
  height: number | null;
}

/**
 * The file to upload for `file`. `original` (the "原图" toggle) sends it untouched. Never throws: an image
 * that cannot be decoded or re-encoded is sent as it is.
 */
export async function prepareImage(file: File, opts: { original?: boolean; codec?: ImageCodec } = {}): Promise<PreparedFile> {
  const asIs: PreparedFile = { file, downscaled: false, width: null, height: null };
  if (opts.original || !isScalableImage(file.type)) return asIs;
  const codec = opts.codec ?? browserCodec;
  let img: DecodedImage;
  try {
    img = await codec.decode(file);
  } catch {
    return asIs;
  }
  try {
    const dims = { width: img.width, height: img.height };
    if (file.size <= DOWNSCALE_BYTES && Math.max(img.width, img.height) <= DOWNSCALE_EDGE) return { ...asIs, ...dims };
    const size = fitWithin(img.width, img.height);
    let blob = await codec.encode(img, size.width, size.height, 'image/webp', DOWNSCALE_QUALITY);
    let ext = 'webp';
    if (!blob || blob.type !== 'image/webp') {
      blob = await codec.encode(img, size.width, size.height, 'image/jpeg', DOWNSCALE_QUALITY);
      ext = 'jpg';
      if (!blob || blob.type !== 'image/jpeg') return { ...asIs, ...dims };
    }
    // Downscaling must pay off: a tiny-but-huge-canvas PNG may encode larger as WebP.
    if (blob.size >= file.size && Math.max(img.width, img.height) <= DOWNSCALE_EDGE) return { ...asIs, ...dims };
    return { file: new File([blob], renamed(file.name, ext), { type: blob.type }), downscaled: true, ...size };
  } catch {
    return asIs;
  } finally {
    img.close?.();
  }
}
