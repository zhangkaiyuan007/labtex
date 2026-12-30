// PDF.js setup (ARCH §8.6; latency-verify.md G4, G7). Part of the lazily loaded viewer chunk: nothing
// outside features/pdf/viewer imports pdfjs-dist, so channel pages and the admin page never load it.
//
// One PDFWorker for the whole app, created on first use and handed to every getDocument() call. A worker
// passed in explicitly is not owned by the loading task, so destroying an old document leaves it alone;
// relying on GlobalWorkerOptions.workerPort instead makes the next load after a destroy fail with
// "PDFWorker.create - the worker is being destroyed" (G7).
//
// The import order matters: pdf_viewer.mjs reads `globalThis.pdfjsLib`, which pdf.mjs sets when it runs,
// so this module (importing pdfjs-dist) is evaluated before viewer modules import pdf_viewer.mjs.

import * as pdfjsLib from 'pdfjs-dist';
import type { DocumentInitParameters, PDFDocumentLoadingTask } from 'pdfjs-dist/types/src/display/api';

export { pdfjsLib };

/**
 * Load parameters (ARCH §8.6, the same as Overleaf's pdf-js.ts): only the chunks the visible pages need
 * (`disableAutoFetch`), Range requests instead of one stream (`disableStream`), 128 KiB chunks, no XFA.
 * The rest of the file is fetched later with getData() (swapper.ts).
 *
 * ARCH also lists `isEvalSupported: false`. pdfjs-dist 6.x no longer has that option (nor any eval-based
 * font path compilation for it to switch off), so it is left out: an unknown key would only be ignored.
 */
export const PDF_LOAD_PARAMS = {
  // XeTeX may embed CJK fonts without ToUnicode. PDF.js fetches the matching Adobe CMap on demand.
  cMapUrl: import.meta.env.LABTEX_PDF_CMAP_URL,
  cMapPacked: true,
  disableAutoFetch: true,
  disableStream: true,
  rangeChunkSize: 131072,
  enableXfa: false,
} as const satisfies Partial<DocumentInitParameters>;

/** Builds a PDFWorker; replaced in tests. */
export type WorkerFactory = () => pdfjsLib.PDFWorker;

const defaultFactory: WorkerFactory = () => {
  const port = new Worker(new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url), { type: 'module' });
  // The constructor's JSDoc-derived typing says `port?: null`; at runtime it takes a Worker (pdf.mjs
  // PDFWorker#initializeFromPort), which is the documented way to share one worker.
  return new pdfjsLib.PDFWorker({ port } as unknown as ConstructorParameters<typeof pdfjsLib.PDFWorker>[0]);
};

let factory: WorkerFactory = defaultFactory;
let shared: pdfjsLib.PDFWorker | null = null;

/** The app's PDF.js worker, created on the first call. A worker that died is replaced. */
export function sharedPdfWorker(): pdfjsLib.PDFWorker {
  if (!shared || shared.destroyed) shared = factory();
  return shared;
}

/** getDocument with the load parameters and the shared worker; every load goes through here. */
export function openPdf(url: string): PDFDocumentLoadingTask {
  return pdfjsLib.getDocument({ ...PDF_LOAD_PARAMS, url, worker: sharedPdfWorker() });
}

/** Test hook: use `make` for the next worker and forget the current one. */
export function setPdfWorkerFactoryForTests(make: WorkerFactory | null): void {
  factory = make ?? defaultFactory;
  shared = null;
}
