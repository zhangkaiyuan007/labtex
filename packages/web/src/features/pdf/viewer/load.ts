// Loading the PDF viewer chunk (pdf.js + PdfViewer.tsx). The rest of the PDF feature — toolbar, compile
// button, logs, AdminCompilePanel — stays out of it, so pages that only need those (the admin page's
// compile queue) do not wait for pdf.js; they fetch it later, when idle. To keep the chunk off the
// critical path of opening a paper, it is requested early: by registerPdfIntegrations() (which runs
// before the workspace mounts) and, once the feature module is loaded — by a hover prefetch on a channel
// page (ARCH §8.13) or the admin page — when the browser is idle (not on "save data" connections).

type ViewerModule = typeof import('./PdfViewer.tsx');

let pending: Promise<ViewerModule> | null = null;
let loaded: ViewerModule | null = null;

/** The viewer module; a failed load (a chunk gone after a deploy) is retried on the next call. */
export function loadViewer(): Promise<ViewerModule> {
  return (pending ??= import('./PdfViewer.tsx').then(
    m => (loaded = m),
    (err: unknown) => {
      pending = null;
      throw err;
    },
  ));
}

/** The viewer module when it is loaded already (PdfPane renders it on its first frame then), else null. */
export function peekViewer(): ViewerModule | null {
  return loaded;
}

/** Starts loading the chunk and creates the shared PDF.js worker, which downloads the worker script. */
export function preloadViewer(): void {
  loadViewer().then(
    m => m.warmUp(),
    () => {},   // the pane shows the error when it really needs the chunk
  );
}

function saveData(): boolean {
  return !!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
}

/** Fetches the chunk when the main thread is idle (not on "save data" connections). */
export function prefetchViewerWhenIdle(): void {
  if (typeof window === 'undefined' || saveData()) return;
  const run = () => void loadViewer().catch(() => {});
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 10_000 });
  else setTimeout(run, 2000);
}
