// Replacing the displayed PDF with a newer build without losing the reader's place (ARCH §8.6):
//
//   load(new) ─ getDocument({ …PDF_LOAD_PARAMS, url, worker: <the one shared PDFWorker> })
//             ─ document ready, and still the latest request? (a newer load supersedes it: destroyed)
//             ─ capture the position, lock the viewer's height, setDocument(new)
//   pagesinit ─ restore zoom and position, unlock the height
//   first pagerendered of the new document
//             ─ destroy the previous document (never before: the old pages stay up until the new ones
//               are drawn), then on idle `getData()`, which makes PDF.js fetch the rest of the file in the
//               background (G4: the first screen stays on Range requests with disableAutoFetch) — but only
//               for a build that is going to stay: while another build is on its way (a compile queued or
//               running, an auto compile scheduled; `busy`), the fetch waits, and a newer build cancels it.
//               While someone types with auto compile on, a build every ~5 s would otherwise fetch the
//               whole file each time, and every viewer's downlink would carry nothing but superseded PDFs
//               (the fetch cannot be aborted once started: PDF.js has no cancel for getData).
//
// The worker is passed explicitly and therefore never owned by a loading task, so destroying old
// documents cannot destroy it (latency-verify.md G7: with only GlobalWorkerOptions.workerPort set, the
// next getDocument after a destroy throws "PDFWorker.create - the worker is being destroyed").
//
// Everything PDF.js- and DOM-specific is injected, so the order of these steps is unit-tested with fakes.

import type { ViewPosition } from '../local-types.ts';

export interface PdfDocumentLike {
  readonly numPages: number;
  getData(): Promise<unknown>;
}

export interface LoadingTaskLike<D extends PdfDocumentLike = PdfDocumentLike> {
  readonly promise: Promise<D>;
  destroy(): Promise<void>;
}

export interface EventBusLike {
  on(name: string, listener: (e: unknown) => void): void;
  off(name: string, listener: (e: unknown) => void): void;
}

export interface SwapperDeps<D extends PdfDocumentLike = PdfDocumentLike> {
  /** getDocument with the load parameters and the shared worker already applied. */
  open(url: string): LoadingTaskLike<D>;
  eventBus: EventBusLike;
  /** PDFViewer.setDocument + PDFLinkService.setDocument (inside a view transition when available). */
  show(doc: D): void;
  /** The document the viewer currently has (PDFViewer.pdfDocument). */
  current(): D | null;
  /** The reader's place in the displayed document, or the remembered one before the first. */
  capture(): ViewPosition | null;
  /** Puts zoom and place back after the new document's pagesinit (null: just apply the default zoom). */
  restore(pos: ViewPosition | null): void;
  /** Holds the viewer's height while its pages are replaced; returns the release function. */
  lockHeight(): () => void;
  /** requestIdleCallback-like scheduling; returns a cancel function. */
  idle(cb: () => void): () => void;
  /**
   * A newer build is on its way (compile queued or running, an auto compile scheduled): the shown one is
   * about to be replaced, so the whole file is not fetched yet. Absent: never busy.
   */
  busy?(): boolean;
  /** The new document's first page is on screen. */
  onShown(info: { buildId: string; doc: D }): void;
  /** Called after the background fetch of the whole file finished. */
  onFullyLoaded?(info: { buildId: string }): void;
  onError(err: unknown, buildId: string): void;
}

interface Entry<D extends PdfDocumentLike> { buildId: string; url: string; task: LoadingTaskLike<D>; doc: D | null }

/** How often a postponed background fetch looks again whether the builds have settled. */
export const FULL_FETCH_RETRY_MS = 1000;

export class DocumentSwapper<D extends PdfDocumentLike = PdfDocumentLike> {
  private readonly deps: SwapperDeps<D>;
  /** The document on screen (after its first render). */
  private shown: Entry<D> | null = null;
  /** The latest requested document that is not on screen yet. */
  private pending: Entry<D> | null = null;
  private cancelIdle: (() => void) | null = null;
  private detach: (() => void) | null = null;
  private destroyed = false;

  constructor(deps: SwapperDeps<D>) {
    this.deps = deps;
  }

  /** The build on screen. */
  get shownBuildId(): string | null {
    return this.shown?.buildId ?? null;
  }

  /** The build being loaded, if any. */
  get pendingBuildId(): string | null {
    return this.pending?.buildId ?? null;
  }

  /**
   * Starts loading a build's PDF; a load still in progress is abandoned. Asking for the build that is
   * already on screen or on its way does nothing; after a failed load, asking again retries.
   */
  load(buildId: string, url: string): void {
    if (this.destroyed) return;
    if (this.pending?.buildId === buildId || (!this.pending && this.shown?.buildId === buildId)) return;
    this.abandonPending();
    const entry: Entry<D> = { buildId, url, task: this.deps.open(url), doc: null };
    this.pending = entry;
    entry.task.promise.then(
      doc => this.ready(entry, doc),
      err => {
        if (this.pending !== entry) return;   // superseded: its error is expected (destroyed task)
        this.pending = null;
        this.deps.onError(err, buildId);
      },
    );
  }

  private ready(entry: Entry<D>, doc: D): void {
    if (this.destroyed || this.pending !== entry) return;
    entry.doc = doc;
    const pos = this.deps.capture();
    const unlock = this.deps.lockHeight();
    const { eventBus } = this.deps;

    const onInit = () => {
      if (this.deps.current() !== doc) return;
      eventBus.off('pagesinit', onInit);
      this.deps.restore(pos);
      unlock();
    };
    const onRendered = () => {
      if (this.deps.current() !== doc) return;
      eventBus.off('pagerendered', onRendered);
      this.detach = null;
      this.promote(entry);
    };
    this.detach?.();
    eventBus.on('pagesinit', onInit);
    eventBus.on('pagerendered', onRendered);
    this.detach = () => {
      eventBus.off('pagesinit', onInit);
      eventBus.off('pagerendered', onRendered);
      unlock();
    };
    this.deps.show(doc);
  }

  private promote(entry: Entry<D>): void {
    const old = this.shown;
    this.shown = entry;
    if (this.pending === entry) this.pending = null;
    if (old && old.task !== entry.task) void old.task.destroy().catch(() => {});
    this.deps.onShown({ buildId: entry.buildId, doc: entry.doc! });
    this.scheduleFullFetch(entry);
  }

  /** getData() on idle once nothing newer is coming (`busy`, a load under way); looked at again every FULL_FETCH_RETRY_MS. */
  private scheduleFullFetch(entry: Entry<D>): void {
    this.cancelIdle?.();
    this.cancelIdle = this.deps.idle(() => {
      this.cancelIdle = null;
      if (this.shown !== entry || !entry.doc) return;
      if (this.pending || this.deps.busy?.()) {
        const t = setTimeout(() => this.scheduleFullFetch(entry), FULL_FETCH_RETRY_MS);
        this.cancelIdle = () => clearTimeout(t);
        return;
      }
      entry.doc.getData().then(
        () => {
          if (this.shown === entry) this.deps.onFullyLoaded?.({ buildId: entry.buildId });
        },
        () => {},   // a failed background fetch only means later pages load on demand
      );
    });
  }

  private abandonPending(): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    // A document already handed to the viewer but not rendered yet stays until its successor replaces it
    // on screen; only then is it safe to destroy (the viewer still references it).
    if (p.doc && this.deps.current() === p.doc) {
      this.detach?.();
      this.detach = null;
      const shown = this.shown;
      this.shown = p;
      if (shown) void shown.task.destroy().catch(() => {});
      return;
    }
    void p.task.destroy().catch(() => {});
  }

  /** Destroys every document (the viewer unmounts). The shared worker is not touched. */
  async destroy(): Promise<void> {
    this.destroyed = true;
    this.cancelIdle?.();
    this.detach?.();
    const tasks = [this.pending?.task, this.shown?.task].filter((t): t is LoadingTaskLike<D> => !!t);
    this.pending = this.shown = null;
    await Promise.all(tasks.map(t => t.destroy().catch(() => {})));
  }
}
