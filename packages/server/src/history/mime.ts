// Content types for files coming out of history (restored binaries, GET …/history/file). Only a guess
// from the extension; history downloads are always sent as attachments (§4.1, §7.5).

import { extname, isTextName } from '@labtex/shared';

const BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', eps: 'application/postscript', ps: 'application/postscript', zip: 'application/zip',
  tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp',
  ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
};

/** The type of a binary file, or null when the extension says nothing useful. */
export function binaryMime(path: string): string | null {
  return BY_EXTENSION[extname(path)] ?? null;
}

/** The Content-Type of a downloaded history file. */
export function downloadType(path: string): string {
  if (isTextName(path)) return 'text/plain; charset=utf-8';
  return binaryMime(path) ?? 'application/octet-stream';
}
