// One PDF.js worker for the whole app (ARCH §8.6; latency-verify.md G7): created once from a module Worker
// on pdf.worker.min.mjs, passed explicitly to every getDocument, replaced only when it died. pdfjs-dist is
// mocked: what matters is what this module hands it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pdfjs = vi.hoisted(() => {
  class FakePDFWorker {
    static created: FakePDFWorker[] = [];
    destroyed = false;
    readonly port: unknown;
    constructor(params: { port?: unknown } = {}) {
      this.port = params.port;
      FakePDFWorker.created.push(this);
    }
    destroy() {
      this.destroyed = true;
    }
  }
  const getDocument = vi.fn((params: Record<string, unknown>) => ({ params, promise: new Promise(() => {}), destroy: vi.fn() }));
  return { FakePDFWorker, getDocument };
});
vi.mock('pdfjs-dist', () => ({ PDFWorker: pdfjs.FakePDFWorker, getDocument: pdfjs.getDocument }));

const { openPdf, PDF_LOAD_PARAMS, setPdfWorkerFactoryForTests, sharedPdfWorker } = await import('./pdfjs.ts');

class FakeWebWorker {
  static created: FakeWebWorker[] = [];
  readonly url: URL | string;
  readonly options: WorkerOptions | undefined;
  constructor(url: URL | string, options?: WorkerOptions) {
    this.url = url;
    this.options = options;
    FakeWebWorker.created.push(this);
  }
  terminate() {}
}

beforeEach(() => {
  pdfjs.FakePDFWorker.created = [];
  FakeWebWorker.created = [];
  pdfjs.getDocument.mockClear();
  vi.stubGlobal('Worker', FakeWebWorker);
  setPdfWorkerFactoryForTests(null);   // the real factory, with the fresh globals
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the shared PDF.js worker', () => {
  it('is a PDFWorker on a module Worker running pdf.worker.min.mjs', () => {
    const w = sharedPdfWorker() as unknown as InstanceType<typeof pdfjs.FakePDFWorker>;
    expect(FakeWebWorker.created).toHaveLength(1);
    const web = FakeWebWorker.created[0]!;
    // Vite resolves the bare specifier into node_modules (and tags the URL as a worker entry).
    expect(String(web.url)).toMatch(/\/node_modules\/pdfjs-dist\/build\/pdf\.worker\.min\.mjs(\?|$)/);
    expect(web.options).toEqual({ type: 'module' });
    expect(w.port).toBe(web);
  });

  it('is passed to every getDocument call, the same one each time', () => {
    openPdf('/api/projects/7/builds/a-0001/files/output.pdf');
    openPdf('/api/projects/7/builds/b-0002/files/output.pdf');
    openPdf('/api/projects/7/builds/c-0003/files/output.pdf');
    expect(pdfjs.getDocument).toHaveBeenCalledTimes(3);
    const workers = pdfjs.getDocument.mock.calls.map(([p]) => p.worker);
    expect(workers[0]).toBeInstanceOf(pdfjs.FakePDFWorker);
    expect(new Set(workers).size).toBe(1);
    expect(pdfjs.FakePDFWorker.created).toHaveLength(1);
    expect(FakeWebWorker.created).toHaveLength(1);
  });

  it('loads with the first-screen parameters: Range chunks of 128 KiB, no auto-fetch, no stream, no XFA', () => {
    openPdf('/x.pdf');
    expect(pdfjs.getDocument.mock.calls[0]![0]).toMatchObject({
      url: '/x.pdf', disableAutoFetch: true, disableStream: true, rangeChunkSize: 131072, enableXfa: false,
    });
    expect(PDF_LOAD_PARAMS.disableAutoFetch).toBe(true);
  });

  it('is replaced only after it died', () => {
    const first = sharedPdfWorker();
    expect(sharedPdfWorker()).toBe(first);
    first.destroy();
    const second = sharedPdfWorker();
    expect(second).not.toBe(first);
    expect(FakeWebWorker.created).toHaveLength(2);   // a PDFWorker cannot reuse its port
  });
});
