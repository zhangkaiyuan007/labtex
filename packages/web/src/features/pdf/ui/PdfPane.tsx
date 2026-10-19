// PdfPane (ARCH §8.2, §8.6; DESIGN §2.4 "PDF 窗格", §2.6): toolbar, the quick-preview banner, and the
// canvas — the lazily loaded PDF.js viewer with the progress bar, the failure / offline banners and the
// log panel over it — plus the SyncTeX capsule on the splitter.
//
// While it is mounted and visible (IntersectionObserver and the page's visibility) and the reader has not
// switched off "触发自动编译", it reports `pdfOpen: true` in the project presence; the server
// auto-compiles only while someone has the PDF open. It also registers the workspace for the EditorBus
// methods and handles the compile shortcuts while focus is outside the editor.
//
// It works without a CollabSession and EditorBus (the mobile reading page, DESIGN §2.10): no presence,
// no reverse search, compiles go out without waiting for edits.
//
// `/p/:projectId?logs=1` (ARCH §8.1; the compile-failure card's [查看日志]) opens the log panel, once per
// history entry: the pane remounts when the layout changes, and the log may have been closed meanwhile.

import { useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { CollabSessionContext, EditorBusContext } from '../../../app/contexts.ts';
import { ErrorBoundary } from '../../../app/layout/ErrorBoundary.tsx';
import { parseProjectQuery } from '../../../app/links.ts';
import { readyLazy } from '../../../app/lazy.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Button, Spinner } from '../../../app/ui/index.ts';
import { requestCompile } from '../compile/request.ts';
import { failureBanner } from '../compile/ui-state.ts';
import { registerWorkspace } from '../compile/workspace.ts';
import { compileModeForKey } from '../editor/keymap.ts';
import { LogsPane } from '../logs/LogsPane.tsx';
import { ensureLog, logWanted } from '../logs/log-data.ts';
import { retryPdf, usePdfStore, useProjectPdf } from '../store.ts';
import { loadViewer, peekViewer } from '../viewer/load.ts';
import { useCan, useCompileSnapshot, useProjectDetail, useResolvePdfBuild } from './hooks.ts';
import { IncludeOnlyBanner } from './IncludeOnly.tsx';
import { PdfToolbar } from './PdfToolbar.tsx';
import { SynctexCapsule } from './SynctexCapsule.tsx';
import { useCompileUi } from './useCompileUi.ts';
import './pdf.css';

// readyLazy, not React.lazy: React.lazy suspends once even with the chunk loaded, and the PDF then waits for
// React's 300 ms fallback throttle on every warm load (final review). The fallback is ordinary content.
const PdfViewer = readyLazy(() => loadViewer().then(m => m.default), {
  fallback: (
    <div className="lt-pdf-empty">
      <Spinner size={20} label="正在加载 PDF 查看器" />
    </div>
  ),
  peek: () => peekViewer()?.default ?? null,
});

/** The window events of a navigation: the browser's, and the ones wouter dispatches for its history calls. */
const LOCATION_EVENTS = ['popstate', 'pushState', 'replaceState'] as const;

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/** pdfOpen in the project presence (ARCH §8.6 "pdfOpen 上报"). */
function usePdfOpenPresence(rootRef: RefObject<HTMLElement | null>) {
  const collab = useContext(CollabSessionContext);
  const trigger = useSession(s => s.me?.editorPrefs.autoCompileTrigger ?? true);
  const [inView, setInView] = useState(false);
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === 'visible');

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const io = new IntersectionObserver(entries => setInView(entries.some(e => e.isIntersecting)));
    io.observe(el);
    const onVisibility = () => setPageVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      io.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [rootRef]);

  const open = inView && pageVisible && trigger;
  useEffect(() => {
    collab?.presence.setLocal({ pdfOpen: open });
  }, [collab, open]);
  useEffect(() => () => collab?.presence.setLocal({ pdfOpen: false }), [collab]);
}

/** The `history.state` field that marks this entry's `?logs=1` as applied. */
export const LOG_LINK_STATE = 'ltLogShown';

/**
 * Opens the log panel for a `?logs=1` link of this paper, unless this history entry's link was applied
 * already. Checked on mount and on every navigation (wouter's history events): following the same link
 * again from the discussion column pushes a new entry with the same URL.
 */
function useLogLink(projectId: number) {
  useEffect(() => {
    const apply = () => {
      const state: unknown = history.state;
      const prev = state !== null && typeof state === 'object' ? (state as Record<string, unknown>) : null;
      if (location.pathname !== `/p/${projectId}` || parseProjectQuery(location.search).logs === undefined || prev?.[LOG_LINK_STATE]) return;
      history.replaceState({ ...prev, [LOG_LINK_STATE]: true }, '');
      usePdfStore.getState().patch(projectId, { logOpen: true });
    };
    apply();
    for (const type of LOCATION_EVENTS) addEventListener(type, apply);
    return () => {
      for (const type of LOCATION_EVENTS) removeEventListener(type, apply);
    };
  }, [projectId]);
}

export function PdfPane({ projectId }: { projectId: number }) {
  const collab = useContext(CollabSessionContext);
  const bus = useContext(EditorBusContext);
  const rootRef = useRef<HTMLDivElement>(null);
  const snapshot = useCompileSnapshot(projectId);
  const project = useProjectDetail(projectId);
  const ui = useCompileUi(projectId);
  const canRun = useCan(project, 'compile.run') || !project;
  const canClear = useCan(project, 'compile.stop');
  const pdfBuild = useProjectPdf(projectId, p => p.pdfBuild);
  const shownBuildId = useProjectPdf(projectId, p => p.shownBuildId);
  const loadError = useProjectPdf(projectId, p => p.loadError);
  const logOpen = useProjectPdf(projectId, p => p.logOpen);
  const build = snapshot?.build ?? null;

  useResolvePdfBuild(projectId, snapshot);
  usePdfOpenPresence(rootRef);
  useLogLink(projectId);
  useEffect(() => registerWorkspace({ projectId, collab, bus }), [projectId, collab, bus]);

  // The log feeds the badge counts' details and the editor markers: fetch it when there is something
  // in it, or when the panel is open (ARCH §6.13).
  useEffect(() => {
    if (build && logWanted(build, logOpen)) ensureLog(build);
  }, [build, logOpen]);

  // Compile shortcuts while focus is outside the editor (the editor's own keymap handles them inside and
  // marks the event handled).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat) return;
      const mode = compileModeForKey(e, isEditable(e.target));
      if (!mode) return;
      e.preventDefault();
      void requestCompile(projectId, collab, { mode });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [projectId, collab]);

  const failure = build && !build.hasPdf ? failureBanner(build) : null;
  const showingOld = !!pdfBuild && pdfBuild.buildId !== build?.buildId;
  const neverCompiled = snapshot !== undefined && !build && !pdfBuild;

  return (
    <div className="lt-pdf-pane" ref={rootRef}>
      <PdfToolbar projectId={projectId} project={project} collab={collab} build={build} />
      {project && <IncludeOnlyBanner projectId={projectId} project={project} collab={collab} />}
      <div className="lt-pdf-canvas">
        {ui.progress && <div className="lt-pdf-progress" aria-hidden />}
        {ui.phase === 'offline' ? (
          <div className="lt-pdf-banner" role="status">
            <span className="lt-pdf-banner-text">{pdfBuild ? '编译服务暂时不可用，显示的是上一次的 PDF' : '编译服务暂时不可用'}</span>
          </div>
        ) : (
          failure && (
            <div className="lt-pdf-banner" role="status">
              <span className="lt-pdf-banner-text">
                {failure} · {showingOld ? '显示的是上一次成功的 PDF' : '还没有成功的 PDF'}
              </span>
              <Button size="sm" variant="ghost" onClick={() => usePdfStore.getState().patch(projectId, { logOpen: true })}>
                查看日志
              </Button>
            </div>
          )
        )}
        <div className="lt-pdf-stage">
          {pdfBuild && (
            <ErrorBoundary
              fallback={
                <div className="lt-pdf-empty" role="alert">
                  <p>PDF 查看器加载失败。</p>
                  <Button onClick={() => window.location.reload()}>重新加载</Button>
                </div>
              }
            >
              <PdfViewer projectId={projectId} bus={bus} />
            </ErrorBoundary>
          )}
          {pdfBuild && !shownBuildId && !loadError && (
            <div className="lt-pdf-loading" aria-hidden>
              <Spinner size={20} decorative />
            </div>
          )}
          {loadError && !shownBuildId && (
            <div className="lt-pdf-empty" role="alert">
              <p>PDF 加载失败：{loadError}</p>
              <Button onClick={() => retryPdf(projectId)}>重试</Button>
            </div>
          )}
          {neverCompiled && (
            <div className="lt-pdf-empty">
              <p>还没有编译过这篇论文。</p>
              {canRun && (
                <Button variant="primary" onClick={() => void requestCompile(projectId, collab)} disabled={ui.disabled}>
                  编译
                </Button>
              )}
            </div>
          )}
          {!neverCompiled && !pdfBuild && snapshot && build && !ui.progress && (
            <div className="lt-pdf-empty">
              <p>还没有成功编译出的 PDF。</p>
            </div>
          )}
        </div>
        {logOpen && (
          <LogsPane
            projectId={projectId}
            build={build}
            project={project}
            bus={bus}
            pdfError={loadError}
            onRetryPdf={() => retryPdf(projectId)}
            canClearCache={canClear}
          />
        )}
      </div>
      <SynctexCapsule projectId={projectId} bus={bus} paneRef={rootRef} />
    </div>
  );
}
