// The PDF canvas (ARCH §8.6; DESIGN §2.4 "PDF 窗格"): PDF.js's PDFViewer + EventBus + PDFLinkService, as
// Overleaf's pdf-js-wrapper.ts wires them. This module is the lazily loaded PDF chunk — it and
// viewer/pdfjs.ts are the only importers of pdfjs-dist.
//
// - New builds replace the document without losing the reader's place (swapper.ts, position.ts); the
//   swap cross-fades in a view transition (250 ms) where the browser has element-scoped transitions,
//   except while the user is typing (transition.ts).
// - The first screen loads by Range requests; once it is drawn, the rest of the file is fetched on idle —
//   unless another build is already on its way (compile.job, or compile.state.autoAt: auto compile while
//   someone types), which would make that download wasted traffic (swapper.ts `busy`).
// - Range responses are timed for the connection-quality report (throughput.ts → useNet.setDlKbps).
// - Double-click on a page asks SyncTeX for the source line (reverse search); forward-search boxes from
//   the store flash yellow (opacity 0 → .5, back to 0 after 1100 ms) and the first one scrolls into view.
// - Zoom: the toolbar's controls through the controller in the store; Mod + = / − / 0 / 9 with focus in
//   the PDF; the zoom is remembered per paper.

import { useEffect, useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { AnnotationEditorType, AnnotationMode, type PageViewport, type PDFDocumentProxy } from 'pdfjs-dist';
import { EventBus, LinkTarget, PDFLinkService, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs';
import 'pdfjs-dist/web/pdf_viewer.css';
import type { EditorBus } from '../../../app/contracts.ts';
import { queryClient, qk } from '../../../app/query.ts';
import { useNet } from '../../../app/stores/net.ts';
import { T } from '../../../app/testids.ts';
import { pdfUrl } from '../compile/data.ts';
import type { CompileSnapshot, PdfViewerController } from '../local-types.ts';
import { projectPdf, usePdfStore, useProjectPdf } from '../store.ts';
import { syncToCode } from '../synctex.ts';
import { highlightRect, pagePointAt } from './highlight.ts';
import { openPdf, sharedPdfWorker } from './pdfjs.ts';
import { capturePosition, measurePages, restoreTarget } from './position.ts';
import { DocumentSwapper } from './swapper.ts';
import { prefersReducedMotion, swapWithTransition } from './transition.ts';
import { ThroughputMeter, watchPdfDownloads } from './throughput.ts';
import './viewer.css';

export interface PdfViewerProps {
  projectId: number;
  /** Reverse search opens files through it; null (mobile reading page) disables double-click. */
  bus: EditorBus | null;
}

const NAMED_SCALES = new Set(['page-width', 'page-fit', 'page-height', 'auto', 'page-actual']);
const ZOOM_STEP = 1.25;
const MIN_SCALE = 0.1;
const MAX_SCALE = 9.99;
/** How long a forward-search box stays visible before fading out (DESIGN §2.4). */
const HIGHLIGHT_MS = 1100;

/** What PDFViewer.getPageView returns (typed `any` upstream), as far as it is used here. */
interface PageView { div: HTMLDivElement; viewport: PageViewport }

function idle(cb: () => void): () => void {
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback(cb, { timeout: 5000 });
    return () => cancelIdleCallback(id);
  }
  const t = setTimeout(cb, 1000);   // Safari has no requestIdleCallback
  return () => clearTimeout(t);
}

function pageView(viewer: PDFViewer, pageNumber: number): PageView | null {
  const v = viewer.getPageView(pageNumber - 1) as PageView | undefined;
  return v?.div ? v : null;
}

function loadErrorMessage(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 404) return '这次编译的 PDF 已经被清理了';
  if (status === 403) return '没有权限读取这个 PDF';
  return err instanceof Error && err.message ? err.message : '读取 PDF 时出错';
}

/** Creates the shared PDF.js worker ahead of the first document (viewer/load.ts preloadViewer). */
export function warmUp(): void {
  sharedPdfWorker();
}

export default function PdfViewer({ projectId, bus }: PdfViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<PDFViewer | null>(null);
  const swapperRef = useRef<DocumentSwapper<PDFDocumentProxy> | null>(null);
  const busRef = useRef(bus);
  busRef.current = bus;

  const pdfBuild = useProjectPdf(projectId, p => p.pdfBuild);
  const shownBuildId = useProjectPdf(projectId, p => p.shownBuildId);
  const highlights = useProjectPdf(projectId, p => p.highlights);
  const dark = usePdfStore(s => s.dark);

  // PDF.js objects live as long as the component.
  useEffect(() => {
    const container = containerRef.current!;
    const inner = innerRef.current!;
    const store = usePdfStore.getState();
    const scaleValue = () => projectPdf(projectId).viewer.scaleValue;
    const report = (p: Partial<ReturnType<typeof projectPdf>['viewer']>) =>
      store.patch(projectId, { viewer: { ...projectPdf(projectId).viewer, ...p } });

    const eventBus = new EventBus();
    const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener' });
    const viewer = new PDFViewer({
      container,
      viewer: inner,
      eventBus,
      linkService,
      annotationMode: AnnotationMode.ENABLE,               // links, not forms
      annotationEditorMode: AnnotationEditorType.DISABLE,
    });
    linkService.setViewer(viewer);
    viewerRef.current = viewer;

    const meter = new ThroughputMeter(kbps => useNet.getState().setDlKbps(kbps));
    const downloads = watchPdfDownloads(meter);

    const capture = () =>
      viewer.pdfDocument
        ? capturePosition(container.scrollTop, container.scrollLeft, measurePages(container), viewer.currentScaleValue)
        : projectPdf(projectId).position;

    const swapper = new DocumentSwapper<PDFDocumentProxy>({
      open: openPdf,
      eventBus,
      show: doc => {
        const apply = () => {
          viewer.setDocument(doc);
          linkService.setDocument(doc);
        };
        swapWithTransition(container, apply);
      },
      current: () => viewer.pdfDocument ?? null,
      capture,
      restore: pos => {
        viewer.currentScaleValue = scaleValue();
        if (!pos) return;
        const view = pageView(viewer, Math.min(pos.pageNumber, viewer.pagesCount));
        if (!view) return;
        const target = restoreTarget(pos, view.viewport.viewBox, viewer.pagesCount);
        viewer.scrollPageIntoView({ pageNumber: target.pageNumber, destArray: target.destArray, allowNegativeOffset: true });
      },
      lockHeight: () => {
        const h = inner.getBoundingClientRect().height;
        if (h > 0) inner.style.minHeight = `${h}px`;
        return () => {
          inner.style.minHeight = '';
        };
      },
      idle,
      busy: () => {
        const snap = queryClient.getQueryData<CompileSnapshot>(qk.compile(projectId));
        return !!snap && (snap.job !== null || snap.state.autoAt !== null);
      },
      onShown: ({ buildId, doc }) => {
        usePdfStore.getState().patch(projectId, { shownBuildId: buildId, loadError: null });
        report({ pages: doc.numPages, page: viewer.currentPageNumber });
        downloads.poll();
      },
      onFullyLoaded: () => downloads.poll(),
      onError: (err, buildId) => {
        if (projectPdf(projectId).pdfBuild?.buildId !== buildId) return;
        console.warn('[pdf] loading the PDF failed', err);
        usePdfStore.getState().patch(projectId, { loadError: loadErrorMessage(err) });
      },
    });
    swapperRef.current = swapper;

    const onPage = (e: { pageNumber: number }) => report({ page: e.pageNumber });
    const onScale = (e: { scale: number }) => report({ scale: e.scale });
    eventBus.on('pagechanging', onPage);
    eventBus.on('scalechanging', onScale);

    // Remember the place for remounts (the swap itself captures the live one).
    let saveTimer: ReturnType<typeof setTimeout> | null = null;
    const savePosition = () => {
      if (viewer.pdfDocument) usePdfStore.getState().patch(projectId, { position: capture() });
    };
    const onScroll = () => {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(savePosition, 300);
    };
    container.addEventListener('scroll', onScroll, { passive: true });

    // Named zooms follow the pane's size.
    let frame = 0;
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!viewer.pdfDocument) return;
        const v = viewer.currentScaleValue;
        if (NAMED_SCALES.has(v)) viewer.currentScaleValue = v;
        viewer.update();
      });
    });
    resize.observe(container);

    const setScale = (v: string) => {
      usePdfStore.getState().setScaleValue(projectId, v);
      if (viewer.pdfDocument) viewer.currentScaleValue = v;
    };
    const controller: PdfViewerController = {
      setScale,
      zoomIn: () => setScale(String(Math.min(viewer.currentScale * ZOOM_STEP, MAX_SCALE))),
      zoomOut: () => setScale(String(Math.max(viewer.currentScale / ZOOM_STEP, MIN_SCALE))),
      goToPage: n => {
        if (viewer.pdfDocument && n >= 1 && n <= viewer.pagesCount) viewer.currentPageNumber = n;
      },
      topPoint: visualOffset => {
        if (!viewer.pdfDocument) return null;
        const y = container.scrollTop + visualOffset;
        const page = measurePages(container).find(p => p.top + p.height > y);
        if (!page) return null;
        const view = pageView(viewer, page.pageNumber);
        if (!view) return null;
        return pagePointAt(page.pageNumber, view.viewport, Math.max(0, container.scrollLeft - page.left) + page.width / 2, y - page.top);
      },
      focus: () => container.focus(),
    };
    store.setController({ projectId, api: controller });

    return () => {
      container.removeEventListener('scroll', onScroll);
      if (saveTimer) clearTimeout(saveTimer);
      savePosition();
      resize.disconnect();
      cancelAnimationFrame(frame);
      eventBus.off('pagechanging', onPage);
      eventBus.off('scalechanging', onScale);
      downloads.stop();
      if (usePdfStore.getState().controller?.api === controller) usePdfStore.getState().setController(null);
      usePdfStore.getState().patch(projectId, { shownBuildId: null });
      viewer.setDocument(null);
      linkService.setDocument(null);
      void swapper.destroy();
      viewerRef.current = null;
      swapperRef.current = null;
    };
  }, [projectId]);

  // Load each new build that has a PDF.
  useEffect(() => {
    if (pdfBuild) swapperRef.current?.load(pdfBuild.buildId, pdfUrl(pdfBuild));
  }, [pdfBuild]);

  // Forward-search boxes.
  useEffect(() => {
    const viewer = viewerRef.current;
    const inner = innerRef.current;
    const container = containerRef.current;
    if (!viewer || !inner || !container || !highlights || !viewer.pdfDocument) return;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const elements: HTMLElement[] = [];
    const io = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          io.unobserve(entry.target);
          const el = entry.target as HTMLElement;
          el.dataset.on = '';
          timers.push(setTimeout(() => delete el.dataset.on, HIGHLIGHT_MS));
        }
      },
      { root: container, threshold: 1 },
    );
    const innerBox = inner.getBoundingClientRect();
    for (const pos of highlights.positions) {
      const view = pageView(viewer, pos.page);
      if (!view) continue;
      const rect = highlightRect(pos, view.viewport, view.div.clientWidth, view.div.clientHeight);
      if (!rect) continue;
      const pageBox = view.div.getBoundingClientRect();
      const el = document.createElement('div');
      el.className = 'lt-pdf-highlight';
      el.style.left = `${Math.floor(pageBox.left - innerBox.left + view.div.clientLeft + rect.left)}px`;
      el.style.top = `${Math.floor(pageBox.top - innerBox.top + view.div.clientTop + rect.top)}px`;
      el.style.width = `${Math.ceil(rect.width)}px`;
      el.style.height = `${Math.ceil(rect.height)}px`;
      inner.append(el);
      elements.push(el);
      io.observe(el);
    }
    const first = elements[0];
    if (first) {
      timers.push(
        setTimeout(() => first.scrollIntoView({ block: 'center', inline: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }), 100),
      );
    }
    return () => {
      for (const t of timers) clearTimeout(t);
      io.disconnect();
      for (const el of elements) el.remove();
    };
  }, [highlights]);

  const onDoubleClick = (e: MouseEvent) => {
    const viewer = viewerRef.current;
    const pageDiv = (e.target as Element).closest<HTMLElement>('.page[data-page-number]');
    if (!viewer || !pageDiv || !busRef.current) return;
    const pageNumber = Number(pageDiv.dataset.pageNumber);
    const view = pageView(viewer, pageNumber);
    if (!view) return;
    const box = pageDiv.getBoundingClientRect();
    const point = pagePointAt(pageNumber, view.viewport, e.clientX - box.left - pageDiv.clientLeft, e.clientY - box.top - pageDiv.clientTop);
    void syncToCode(projectId, point, busRef.current);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const c = usePdfStore.getState().controller;
    if (!(e.metaKey || e.ctrlKey) || e.altKey || !c || c.projectId !== projectId) return;
    const action = { '+': c.api.zoomIn, '=': c.api.zoomIn, '-': c.api.zoomOut, '0': () => c.api.setScale('page-width'), '9': () => c.api.setScale('page-height') }[e.key];
    if (!action) return;
    e.preventDefault();
    action();
  };

  return (
    <div
      ref={containerRef}
      className="lt-pdf-viewer"
      data-testid={T.pdfViewer}
      // The build whose first page is on screen (e2e specs wait on it).
      data-build={shownBuildId ?? undefined}
      data-dark={dark || undefined}
      tabIndex={0}
      role="document"
      aria-label="PDF"
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
    >
      <div ref={innerRef} className="pdfViewer" />
    </div>
  );
}
