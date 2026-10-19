// features/pdf/store.ts (ARCH §8.3): per-project state of the PDF pane that is not server data — the
// part of a manual compile that happens before the server answers, the PDF on screen and the reader's
// place in it, the log panel, SyncTeX highlights. Server data (build, job, compile.state) stays in the
// query cache (qk.compile, data.ts); only the latest build *with a PDF* is kept here, because the latest
// result may be a failure while the viewer keeps showing the last good PDF.
//
// Zoom and dark mode are remembered in localStorage (per project / per browser), the place in the
// document only for the life of the tab.

import type { BuildView } from '@labtex/shared';
import { create } from 'zustand';
import type { PdfHighlights, PdfViewerController, RequestPhase, ViewerStatus, ViewPosition } from './local-types.ts';

export interface ProjectPdfState {
  request: RequestPhase;
  /** `queuedAt` of the job my last forced compile created ("强制重编 · … 触发"). */
  forcedQueuedAt: number | null;
  /** Newest build with a PDF this tab knows of: what the viewer should show. */
  pdfBuild: BuildView | null;
  /** The build whose PDF is on screen (set by the viewer after the first page rendered). */
  shownBuildId: string | null;
  /** The PDF of `pdfBuild` failed to load. */
  loadError: string | null;
  /** The reader's place, kept across remounts of the viewer. */
  position: ViewPosition | null;
  viewer: ViewerStatus;
  logOpen: boolean;
  highlights: PdfHighlights | null;
  syncing: { toPdf: boolean; toCode: boolean };
}

export interface PdfStore {
  projects: Readonly<Record<number, ProjectPdfState>>;
  /** Dark PDF pages (DESIGN §2.4), per browser. */
  dark: boolean;
  /** The mounted viewer's controls, with the project it shows. */
  controller: { projectId: number; api: PdfViewerController } | null;

  patch(projectId: number, p: Partial<ProjectPdfState>): void;
  setRequest(projectId: number, request: RequestPhase): void;
  /**
   * The PDF to show from now on. Callers pass builds in the order the server produced them (SSE order;
   * a fetched fallback only when nothing is known yet), so the last call wins.
   */
  setPdfBuild(projectId: number, build: BuildView): void;
  setScaleValue(projectId: number, scaleValue: string): void;
  setDark(dark: boolean): void;
  setController(c: { projectId: number; api: PdfViewerController } | null): void;
  highlight(projectId: number, positions: PdfHighlights['positions']): void;
}

export const DEFAULT_SCALE = 'page-width';

const scaleKey = (projectId: number) => `lt.pdf.scale.${projectId}`;
const DARK_KEY = 'lt.pdf.dark';

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // private mode or quota: the setting only lasts for this tab
  }
}

/** Accepts PDFViewer's named scales and numbers between 10 % and 999 % (DESIGN §4.14). */
export function isValidScaleValue(v: string): boolean {
  if (v === 'page-width' || v === 'page-fit' || v === 'page-height' || v === 'auto' || v === 'page-actual') return true;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0.1 && n <= 9.99;
}

function initialProject(projectId: number): ProjectPdfState {
  const stored = readStorage(scaleKey(projectId));
  return {
    request: { kind: 'idle' },
    forcedQueuedAt: null,
    pdfBuild: null,
    shownBuildId: null,
    loadError: null,
    position: null,
    viewer: { page: null, pages: null, scale: null, scaleValue: stored && isValidScaleValue(stored) ? stored : DEFAULT_SCALE },
    logOpen: false,
    highlights: null,
    syncing: { toPdf: false, toCode: false },
  };
}

let highlightSeq = 0;

export const usePdfStore = create<PdfStore>()((set, get) => {
  const update = (projectId: number, f: (p: ProjectPdfState) => Partial<ProjectPdfState>) =>
    set(s => {
      const cur = s.projects[projectId] ?? initialProject(projectId);
      return { projects: { ...s.projects, [projectId]: { ...cur, ...f(cur) } } };
    });
  return {
    projects: {},
    dark: readStorage(DARK_KEY) === '1',
    controller: null,

    patch: (projectId, p) => update(projectId, () => p),
    setRequest: (projectId, request) => update(projectId, () => ({ request })),
    setPdfBuild: (projectId, build) =>
      update(projectId, cur => {
        if (cur.pdfBuild?.buildId === build.buildId) return {};
        return { pdfBuild: build, loadError: null };
      }),
    setScaleValue: (projectId, scaleValue) => {
      if (!isValidScaleValue(scaleValue)) return;
      writeStorage(scaleKey(projectId), scaleValue);
      update(projectId, cur => ({ viewer: { ...cur.viewer, scaleValue } }));
    },
    setDark: dark => {
      writeStorage(DARK_KEY, dark ? '1' : '0');
      set({ dark });
    },
    setController: c => {
      if (c === null || get().controller?.api !== c.api) set({ controller: c });
    },
    highlight: (projectId, positions) => update(projectId, () => ({ highlights: { positions, seq: ++highlightSeq }, logOpen: false })),
  };
});

/** The state of one project, created on first access. */
export function projectPdf(projectId: number): ProjectPdfState {
  return usePdfStore.getState().projects[projectId] ?? initialProject(projectId);
}

/** Loads the PDF of the current build again after it failed to load. */
export function retryPdf(projectId: number): void {
  const b = projectPdf(projectId).pdfBuild;
  // A new object for the same build makes the viewer ask for it again.
  if (b) usePdfStore.getState().patch(projectId, { pdfBuild: { ...b }, loadError: null });
}

/** React: the state of one project (a stable default before anything was stored). */
export function useProjectPdf<T>(projectId: number, select: (p: ProjectPdfState) => T): T {
  return usePdfStore(s => select(s.projects[projectId] ?? defaults(projectId)));
}

// Selectors must return the same object for the same input, so the defaults are cached per project.
const defaultCache = new Map<number, ProjectPdfState>();
function defaults(projectId: number): ProjectPdfState {
  let d = defaultCache.get(projectId);
  if (!d) defaultCache.set(projectId, (d = initialProject(projectId)));
  return d;
}

/** Test hook. */
export function resetPdfStoreForTests(): void {
  defaultCache.clear();
  usePdfStore.setState({ projects: {}, dark: false, controller: null });
}
