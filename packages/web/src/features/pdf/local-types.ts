// Types local to the PDF and compile UI (WP9). The cross-feature contracts stay in app/contracts.ts and
// @labtex/shared (ARCH §2.2 rule 3); everything below is WP9's own vocabulary and is listed in docs/wp/WP9.md.

import type { Api, CompileMode, PdfPosition } from '@labtex/shared';

/** What GET /api/projects/:id/compile returns and qk.compile(projectId) stores (ARCH §8.3), patched by SSE. */
export type CompileSnapshot = Api['GET /api/projects/:projectId/compile']['res'];

/**
 * The part of a manual compile that happens in this tab before the server knows about it (ARCH §8.6):
 * `waiting-sync` — CollabSession.waitForSynced(1000) is pending; `sending` — POST …/compile is in flight.
 * From the response on, the server's job (compile.job) drives the button.
 */
export type RequestPhase =
  | { kind: 'idle' }
  | { kind: 'waiting-sync' | 'sending'; mode: CompileMode; force: boolean; since: number };

/**
 * Where the reader was in a document, independent of zoom (ARCH §8.6 "编译期间保留旧 PDF 和滚动位置"):
 * the page at the top edge of the viewport and how far into that page the edge is, as fractions of the
 * page's size, plus the zoom setting to put back first.
 */
export interface ViewPosition {
  pageNumber: number;
  /** 0 = the top edge of the viewport is at the top of the page, 1 = at its bottom. */
  topRatio: number;
  /** Same horizontally; 0 when the page is not scrolled sideways. */
  leftRatio: number;
  /** PDFViewer.currentScaleValue: 'page-width', 'page-fit', 'auto' or a number as a string. */
  scaleValue: string;
}

/** A point on a page in SyncTeX's frame (bp, origin at the top-left corner of the page; ARCH §6.2). */
export interface PagePoint { page: number; h: number; v: number }

/** Forward-SyncTeX boxes to flash on the PDF; `seq` makes repeated requests for the same place re-flash. */
export interface PdfHighlights { positions: PdfPosition[]; seq: number }

/**
 * What the lazy viewer exposes to the toolbar and the SyncTeX capsule, which live outside its chunk.
 * Registered in the store while a viewer is mounted.
 */
export interface PdfViewerController {
  setScale(value: string): void;
  zoomIn(): void;
  zoomOut(): void;
  goToPage(page: number): void;
  /** The point at the top of the viewport, `visualOffset` px below the edge (the ← capsule button). */
  topPoint(visualOffset: number): PagePoint | null;
  focus(): void;
}

/** Live facts the viewer reports back for the toolbar. */
export interface ViewerStatus {
  page: number | null;
  pages: number | null;
  /** The effective zoom as a factor (1 = 100 %), whatever currentScaleValue says. */
  scale: number | null;
  scaleValue: string;
}
