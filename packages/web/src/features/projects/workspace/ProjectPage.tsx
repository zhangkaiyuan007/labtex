// ProjectPage `/p/:projectId` (ARCH §8.2, DESIGN §2.4): assembles the paper workspace — top bar, offline
// banner, rail with its panel (files + outline, search, comments), editor, PDF and the discussion column in
// resizable panels — and owns what the panels share: the CollabSession and the EditorBus (app/contexts.ts).
//
// Opening is parallel (ARCH §8.13): on mount the page prefetches its queries (project, threads, compile),
// creates the session and opens the last file of this paper (localStorage lt.lastFile.<id>) before the file
// tree or the editor chunk is there, so a file with a local copy is ready at once. When the paper's tree is
// already cached, the remembered file must be a text file in it; and once a fresh tree has arrived, local
// copies of files deleted meanwhile (while this tab was elsewhere) are dropped.
//
// Below 600 (and on landscape phones) it is the read-only reading mode of DESIGN §2.10 (MobileProject).

import { HttpError, type ProjectDetail, type ProjectPresenceState } from '@labtex/shared';
import { useQueryClient } from '@tanstack/react-query';
import { MessageSquare } from 'lucide-react';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import { useSearch } from 'wouter';
import { api, apiWith } from '../../../app/api.ts';
import { lastFileKey } from '../../../app/browser-keys.ts';
import { CollabSessionContext, EditorBusContext } from '../../../app/contexts.ts';
import type { CollabSession, EditorBus, EditorExtContext, EditorModule, FileHandle, ProjectPageProps } from '../../../app/contracts.ts';
import { NotifyPromptBanner } from '../../../app/layout/NotifyPromptBanner.tsx';
import { PageFallback } from '../../../app/layout/PageFallback.tsx';
import { links, navigate, parseProjectQuery } from '../../../app/links.ts';
import { usePageTitle } from '../../../app/notify.ts';
import { qk } from '../../../app/query.ts';
import { onServerEvent } from '../../../app/sse.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Button, IconButton, toast } from '../../../app/ui/index.ts';
import { createCollabSession } from '../collab/index.ts';
import { pruneLocalCopies } from '../events.ts';
import { compileQuery, projectQuery, useProject } from '../data.ts';
import { ShareDialog } from '../dialogs/ShareDialog.tsx';
import { GitDialog } from '../dialogs/GitDialog.tsx';
import { ProjectSettingsDialog } from '../dialogs/ProjectSettingsDialog.tsx';
import { FileTreePanel } from '../files/FileTreePanel.tsx';
import { useCurrentFileId, useViewportClass, type ViewportClass } from '../hooks.ts';
import { ProjectSearchPanel } from '../search/ProjectSearchPanel.tsx';
import { useWorkspace, type RailTab } from '../store.ts';
import { MobileProject } from './MobileProject.tsx';
import { EditorPane, loadEditorModule, OutlinePanel, PdfPane, ProjectChatPanel, ReviewPanel } from './modules.ts';
import { OfflineBanner } from './OfflineBanner.tsx';
import { Rail } from './Rail.tsx';
import { focusEditor, focusWorkspaceRegion } from './regions.ts';
import { ShortcutsDialog } from './ShortcutsDialog.tsx';
import { ChatUnread, TopBar } from './TopBar.tsx';
import './workspace.css';

/** The file the editor opened last in this paper (written by the editor, ARCH §8.13), if any. */
export function readLastFile(projectId: number): number | null {
  try {
    const n = Number(localStorage.getItem(lastFileKey(projectId)));
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Factories the page uses; tests replace them. */
export const workspaceDeps = {
  createSession: createCollabSession as (projectId: number) => CollabSession,
  loadEditor: loadEditorModule as () => Promise<EditorModule>,
};

/** The warm handle of the last file is let go once the editor shows a file, or after this long anyway. */
const WARM_HOLD_MS = 30_000;

/**
 * The text column the editor keeps while the review column (WP8, 230 px) is open: about 48 characters at the
 * default 14 px. Below it the file panel folds (Overleaf hides its file tree while the review panel is
 * open), then — from 1200 to 1599, where DESIGN §2.4 folds it by default anyway — the discussion column; from
 * 1600 up the discussion stays (discussing while commenting is the point of the workspace; the text keeps
 * about 310 px there). Both for as long as the review column stays open. At 1440 with the discussion open
 * (110 px of text before) both fold.
 */
export const MIN_REVIEW_TEXT_PX = 400;

interface AutoFold { rail: boolean; chat: boolean }
const NO_FOLD: AutoFold = { rail: false, chat: false };

/**
 * Watches the editor pane: while its review column is open (`.lt-review-host[data-state="open"]`, CSS-only
 * coupling to WP8's class, as workspace.css does with WP9's) and the text column is narrower than
 * MIN_REVIEW_TEXT_PX, it folds what it may (`can`) — the file panel first, then the discussion column — one
 * at a time, re-measuring after each. Everything it folded comes back when the
 * review column closes; once the user opens something again by hand (unfold), nothing more is folded until then.
 */
function useReviewRoom(pane: HTMLElement | null, can: AutoFold) {
  const [fold, setFold] = useState<AutoFold>(NO_FOLD);
  const keep = useRef<AutoFold>(NO_FOLD);
  const latest = useRef({ can, fold });
  latest.current = { can, fold };
  useEffect(() => {
    if (!pane || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const check = () => {
      frame = 0;
      const { can: c, fold: f } = latest.current;
      const open = pane.querySelector<HTMLElement>('.lt-review-host')?.dataset.state === 'open';
      if (!open) {
        keep.current = NO_FOLD;
        if (f.rail || f.chat) setFold(NO_FOLD);
        return;
      }
      const text = pane.querySelector<HTMLElement>('.cm-content');
      const width = text ? text.getBoundingClientRect().width : Infinity;
      if (width >= MIN_REVIEW_TEXT_PX) return;
      if (c.rail && !f.rail && !keep.current.rail) setFold({ ...f, rail: true });
      else if (c.chat && !f.chat && !keep.current.chat) setFold({ ...f, chat: true });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(check);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(pane);
    // Only the review host's data-state: CodeMirror rewrites its own DOM on every keystroke, and a check per
    // keystroke (a forced layout) would cost typing latency.
    const mutations = new MutationObserver(schedule);
    mutations.observe(pane, { subtree: true, attributes: true, attributeFilter: ['data-state'] });
    schedule();
    return () => {
      resize.disconnect();
      mutations.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [pane]);
  // The user opens something again by hand: their layout from then on, nothing more is folded for them.
  const unfold = useCallback((what: keyof AutoFold) => {
    keep.current = { rail: true, chat: true };
    setFold(f => ({ ...f, [what]: false }));
  }, []);
  // A fold of something closed by hand meanwhile is dropped.
  const effective: AutoFold = { rail: fold.rail && can.rail, chat: fold.chat && can.chat };
  return { fold: effective, unfold };
}

export function ProjectPage({ projectId }: ProjectPageProps) {
  const vp = useViewportClass();
  const qc = useQueryClient();
  useEffect(() => {
    // Everything the workspace asks for, at once: one round trip in parallel instead of a cascade (§8.13).
    // The same requests and cached shapes as the features that own them (WP8 threads, WP9 compile).
    void qc.prefetchQuery(projectQuery(projectId));
    void qc.prefetchQuery({
      queryKey: qk.threads(projectId),
      queryFn: async ({ signal }) => (await apiWith('GET /api/projects/:projectId/threads', { projectId }, { signal }, { status: 'all' })).threads,
    });
    void qc.prefetchQuery(compileQuery(projectId));
  }, [qc, projectId]);

  // Deleted, or access revoked while here: leave (the events handler has already dropped the local copies).
  useEffect(() => onServerEvent('project.removed', ev => {
    if (ev.projectId !== projectId) return;
    toast({ kind: 'info', message: ev.reason === 'deleted' ? '这篇论文已被删除' : '你已经不能访问这篇论文' });
    navigate(links.projects(), { replace: true });
  }), [projectId]);

  if (vp === 'phone') return <MobileProject key={projectId} projectId={projectId} />;
  return <Workspace key={projectId} projectId={projectId} vp={vp} />;
}

/** The session of this workspace: created on mount, destroyed on unmount (StrictMode-safe). */
function useWorkspaceSession(projectId: number): CollabSession | null {
  const [session, setSession] = useState<CollabSession | null>(null);
  useEffect(() => {
    const s = workspaceDeps.createSession(projectId);
    setSession(s);
    return () => {
      s.destroy();
      setSession(null);
    };
  }, [projectId]);
  return session;
}

/**
 * The file to open before anything else: the remembered one, unless the cached tree of the paper (when there
 * is one) says it is no longer a text file of this paper. Without a cached tree it is opened anyway — the
 * server refuses a file that is gone, and a local copy is claimed for this paper before it loads.
 */
export function warmFileId(projectId: number, cached: Pick<ProjectDetail, 'files'> | undefined): number | null {
  const last = readLastFile(projectId);
  if (last === null || !cached) return last;
  return cached.files.some(f => f.id === last && f.kind === 'text') ? last : null;
}

/** Opens the last file right away and keeps that handle until the editor has a file of its own. */
function useWarmLastFile(session: CollabSession | null, bus: EditorBus | null, projectId: number): void {
  const qc = useQueryClient();
  const warm = useRef<{ handle: FileHandle | null; released: boolean } | null>(null);
  useEffect(() => {
    if (!session) return;
    const last = warmFileId(projectId, qc.getQueryData<ProjectDetail>(qk.project(projectId)));
    if (last === null) return;
    const w = { handle: null as FileHandle | null, released: false };
    warm.current = w;
    session.openFile(last).then(h => {
      if (w.released) h.release();
      else w.handle = h;
    }, () => {});
    const timer = setTimeout(() => release(w), WARM_HOLD_MS);
    return () => {
      clearTimeout(timer);
      release(w);
    };
  }, [session, projectId, qc]);
  useEffect(() => {
    if (!bus) return;
    return bus.onCursor(() => {
      if (warm.current) release(warm.current);
    });
  }, [bus]);
}

/**
 * Once per workspace (it is keyed by the paper), with the first tree fetched from the server: drop local
 * copies of files deleted meanwhile.
 */
function usePruneLocalCopies(project: { data?: ProjectDetail; isFetchedAfterMount: boolean; isSuccess: boolean }): void {
  const me = useSession(s => s.me?.id);
  const done = useRef(false);
  const fresh = project.isSuccess && project.isFetchedAfterMount ? project.data : undefined;
  useEffect(() => {
    if (done.current || !fresh || me === undefined) return;
    done.current = true;
    void pruneLocalCopies(me, fresh);
  }, [fresh, me]);
}

function release(w: { handle: FileHandle | null; released: boolean }): void {
  if (w.released) return;
  w.released = true;
  w.handle?.release();
  w.handle = null;
}

/** The handle of the current file, for the menubar items' EditorExtContext (opened again when it is replaced). */
function useCurrentHandle(session: CollabSession | null, fileId: number | null): FileHandle | null {
  const [handle, setHandle] = useState<FileHandle | null>(null);
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    if (!session || fileId === null) {
      setHandle(null);
      return;
    }
    let alive = true;
    let h: FileHandle | null = null;
    let off: (() => void) | undefined;
    session.openFile(fileId).then(x => {
      h = x;
      if (!alive) {
        x.release();
        return;
      }
      setHandle(x);
      off = x.onReplaced(() => setGeneration(g => g + 1));
    }, () => {});
    return () => {
      alive = false;
      off?.();
      h?.release();
    };
  }, [session, fileId, generation]);
  return handle;
}

function Workspace({ projectId, vp }: { projectId: number; vp: Exclude<ViewportClass, 'phone'> }) {
  // Read this paper's remembered layout before the first render of the panels (they subscribe to it).
  useState(() => useWorkspace.getState().enter(projectId));
  const project = useProject(projectId);
  const detail = project.data;
  usePageTitle(detail ? `${detail.name} · labtex` : 'labtex');
  const session = useWorkspaceSession(projectId);
  const [editorModule, setEditorModule] = useState<EditorModule | null>(null);
  useEffect(() => {
    let alive = true;
    workspaceDeps.loadEditor().then(m => alive && setEditorModule(m), err => console.error('[projects] editor chunk failed', err));
    return () => {
      alive = false;
    };
  }, []);
  const bus = useMemo(() => editorModule?.createEditorBus() ?? null, [editorModule]);
  useWarmLastFile(session, bus, projectId);
  usePruneLocalCopies(project);
  const currentFileId = useCurrentFileId(bus);
  const handle = useCurrentHandle(session, currentFileId);
  const search = useSearch();

  const prefs = useWorkspace(s => s.prefs);
  const narrowPane = useWorkspace(s => s.narrowPane);
  const command = useWorkspace(s => s.command);
  const pendingOpen = useWorkspace(s => s.pendingOpen);
  const [dialog, setDialog] = useState<'settings' | 'share' | 'shortcuts' | 'git' | null>(null);
  const [railOverlay, setRailOverlay] = useState(false);
  const [chatOverlay, setChatOverlay] = useState(false);

  // A file picked before the editor chunk was there.
  useEffect(() => {
    if (bus && pendingOpen !== null) {
      bus.openFile(pendingOpen);
      useWorkspace.getState().setPendingOpen(null);
    }
  }, [bus, pendingOpen]);

  // Commands for the page itself.
  const lastSeq = useRef(command?.seq ?? 0);
  useEffect(() => {
    if (!command || command.seq === lastSeq.current) return;
    lastSeq.current = command.seq;
    if (command.name === 'settings' || command.name === 'share' || command.name === 'shortcuts' || command.name === 'git') setDialog(command.name);
  }, [command]);

  // ?logs=1 (ARCH §8.1): the PDF pane opens its log panel itself; the page makes sure the pane is shown.
  const revealedFor = useRef<string | null>(null);
  useEffect(() => {
    if (revealedFor.current === search) return;
    revealedFor.current = search;
    if (parseProjectQuery(search).logs === undefined) return;
    const ws = useWorkspace.getState();
    if (vp === 'narrow') ws.setNarrowPane('pdf');
    else if (ws.prefs.layout === 'editor') ws.setPrefs({ layout: 'split' });
  }, [search, vp]);

  // Deep links (ARCH §8.1): ?quote= jumps to a quoted passage, ?file=&line= to a line, ?follow= follows.
  // ?thread= is the comments feature's (it opens the thread card), ?logs= the PDF pane's.
  const handledLink = useRef<string | null>(null);
  useEffect(() => {
    if (!bus || !session || handledLink.current === search) return;
    handledLink.current = search;
    const q = parseProjectQuery(search);
    if (q.follow !== undefined) session.presence.setLocal({ following: q.follow, followPaused: false });
    const toLine = () => {
      if (q.file !== undefined) bus.openFile(q.file, { ...(q.line !== undefined ? { line: q.line } : {}), flash: true });
    };
    if (q.quote !== undefined) {
      api('GET /api/messages/:messageId', { messageId: q.quote }).then(({ message }) => {
        const a = message.anchor;
        if (!a || a.projectId !== projectId || a.fileId === null || a.redacted) {
          toast({ kind: 'info', message: '原文已不在，已跳到附近' });
          toLine();
          return;
        }
        bus.openFile(a.fileId, { anchor: { from: a.from, to: a.to }, line: a.lineHint, flash: true });
        if (message.anchorState === 'detached') toast({ kind: 'info', message: '原文已不在，已跳到附近' });
      }, () => toLine());
    } else {
      toLine();
    }
  }, [bus, session, search, projectId]);

  // Keyboard: F6 / Shift+F6 between the regions (DESIGN §6.2), Mod+Shift+F project search, ? the shortcut
  // list (not while typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === 'F6' && !mod && !e.altKey) {
        if (focusWorkspaceRegion(e.shiftKey)) e.preventDefault();
        return;
      }
      if (mod && e.shiftKey && (e.key === 'F' || e.key === 'f')) {
        e.preventDefault();
        openRail('search');
        useWorkspace.getState().send('search');
        return;
      }
      const t = e.target as HTMLElement | null;
      const typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      if (e.key === '?' && !mod && !typing) {
        e.preventDefault();
        setDialog('shortcuts');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const overlays = vp === 'tablet' || vp === 'narrow';
  const showEditor = vp === 'narrow' ? narrowPane === 'editor' : prefs.layout !== 'pdf';
  const showPdf = vp === 'narrow' ? narrowPane === 'pdf' : prefs.layout !== 'editor';
  // DESIGN §2.4: open by default from 1600 up; from 1200 to 1599 folded while the PDF is shown, unless chosen.
  const chatChosen = overlays ? chatOverlay : (prefs.chatOpen ?? (vp === 'wide' || !showPdf));
  // Room for the review column (MIN_REVIEW_TEXT_PX): folds while it is open, undone when it closes.
  const [editorPane, setEditorPane] = useState<HTMLDivElement | null>(null);
  const { fold, unfold } = useReviewRoom(editorPane, { rail: !overlays && prefs.railOpen, chat: !overlays && vp !== 'wide' && chatChosen });
  const chatOpen = chatChosen && !fold.chat;
  const railInline = !overlays && prefs.railOpen && !fold.rail;

  const openRail = (tab: RailTab) => {
    if (overlays) {
      useWorkspace.getState().setPrefs({ railTab: tab });
      setRailOverlay(true);
    } else {
      useWorkspace.getState().setPrefs({ railTab: tab, railOpen: true });
      if (fold.rail) unfold('rail');
    }
  };
  const selectRailTab = (tab: RailTab) => {
    if (!overlays) {
      if (fold.rail) {
        useWorkspace.getState().setPrefs({ railTab: tab, railOpen: true });
        unfold('rail');
        return;
      }
      useWorkspace.getState().selectRailTab(tab);
      return;
    }
    if (railOverlay && prefs.railTab === tab) setRailOverlay(false);
    else openRail(tab);
  };
  const toggleChat = () => {
    if (overlays) setChatOverlay(v => !v);
    else if (fold.chat) unfold('chat');
    else useWorkspace.getState().setPrefs({ chatOpen: !chatOpen });
  };

  const ctx: EditorExtContext | null = useMemo(
    () => (session && bus && handle && detail ? { projectId, fileId: handle.fileId, file: handle, role: detail.myRole, bus, collab: session } : null),
    [session, bus, handle, detail, projectId],
  );
  const hasSelection = useCallback(() => {
    const sel = bus?.getSelection();
    return sel !== null && sel !== undefined && sel.to > sel.from;
  }, [bus]);

  const jumpTo = (st: ProjectPresenceState) => {
    if (st.fileId === null || !bus) return;
    bus.openFile(st.fileId, st.cursor && st.cursor.fileId === st.fileId ? { line: st.cursor.line } : undefined);
  };

  const panelIds = [railInline ? 'rail' : null, showEditor ? 'editor' : null, showPdf ? 'pdf' : null, !overlays && chatOpen ? 'chat' : null]
    .filter((x): x is string => x !== null);
  const layout = useDefaultLayout({ id: `lt.ws.${projectId}.panels`, panelIds, storage: safeStorage() });

  // Deleted or not ours: say so. Any other failure (offline, a hiccup) keeps the workspace: the cached detail
  // and the files' local copies carry it until the server answers again.
  if (project.isError && isGone(project.error)) return <ProjectUnavailable />;

  const railContent = (
    <div className="lt-ws-railpanel">
      {prefs.railTab === 'files' ? (
        <Group orientation="vertical" id={`lt.ws.${projectId}.files`} className="lt-ws-files">
          <Panel id="tree" minSize="10%" defaultSize="50%">
            <FileTreePanel projectId={projectId} />
          </Panel>
          <Separator className="lt-ws-sep" data-orientation="horizontal" />
          <Panel id="outline" minSize="10%" defaultSize="50%">
            <Lazy><OutlinePanel projectId={projectId} /></Lazy>
          </Panel>
        </Group>
      ) : prefs.railTab === 'search' ? (
        <ProjectSearchPanel projectId={projectId} />
      ) : (
        <Lazy><ReviewPanel projectId={projectId} /></Lazy>
      )}
    </div>
  );

  // Inline, the column's header carries ⇥ "收起讨论栏" (the top bar's toggle); the overlay closes its own way.
  const chatPanel = (inline: boolean) => detail ? (
    <div className="lt-ws-chat">
      <Lazy><ProjectChatPanel projectId={projectId} topicId={detail.topicId} variant="column" {...(inline ? { onCollapse: toggleChat } : {})} /></Lazy>
    </div>
  ) : null;

  return (
    <CollabSessionContext.Provider value={session}>
      <EditorBusContext.Provider value={bus}>
        <div className="lt-ws" data-vp={vp} data-testid="workspace">
          {/* DESIGN §6.2 跳过链接: the first thing Tab reaches, shown only while it has the focus. */}
          <a
            className="lt-ws-skip"
            href="#editor"
            onClick={e => {
              e.preventDefault();   // no '#' in the URL
              focusEditor();
            }}
          >
            跳到编辑器
          </a>
          <TopBar
            projectId={projectId}
            project={detail}
            session={session}
            ctx={ctx}
            hasSelection={hasSelection}
            narrow={vp === 'narrow'}
            chatOpen={chatOpen}
            onToggleChat={toggleChat}
            onShare={() => setDialog('share')}
            onSettings={() => setDialog('settings')}
            onJump={jumpTo}
          />
          {session && <OfflineBanner session={session} />}
          <NotifyPromptBanner />
          <div className="lt-ws-main">
            <Rail
              projectId={projectId}
              currentFileId={currentFileId}
              onSelect={selectRailTab}
              selected={overlays ? (railOverlay ? prefs.railTab : null) : (railInline ? prefs.railTab : null)}
              onSettings={() => setDialog('settings')}
              onShortcuts={() => setDialog('shortcuts')}
            />
            <Group
              orientation="horizontal"
              id={`lt.ws.${projectId}.panels`}
              className="lt-ws-panels"
              defaultLayout={layout.defaultLayout}
              onLayoutChanged={layout.onLayoutChanged}
            >
              {railInline && (
                <>
                  <Panel id="rail" defaultSize={240} minSize={180} maxSize={480} groupResizeBehavior="preserve-pixel-size">{railContent}</Panel>
                  <Separator className="lt-ws-sep" />
                </>
              )}
              {/* The editor Panel gets its own test id: the panels library would otherwise give it its id as data-testid,
                  the same as the editor host's T.editor, and `getByTestId(T.editor)` would match both. The DOM id stays
                  (the skip link). */}
              {showEditor && (
                <Panel id="editor" data-testid="workspace-panel-editor" minSize="5%">
                  <div className="lt-ws-pane" data-testid="workspace-editor" ref={setEditorPane}>
                    <Lazy><EditorPane projectId={projectId} /></Lazy>
                  </div>
                </Panel>
              )}
              {showEditor && showPdf && <Separator className="lt-ws-sep" />}
              {showPdf && (
                <Panel id="pdf" minSize="5%">
                  <div className="lt-ws-pane" data-testid="workspace-pdf">
                    <Lazy><PdfPane projectId={projectId} /></Lazy>
                    {!chatOpen && (
                      <IconButton
                        className="lt-ws-chat-fab lt-overlay"
                        size="md"
                        label="展开讨论"
                        icon={<MessageSquare size={20} />}
                        onClick={toggleChat}
                        badge={<ChatUnread project={detail} />}
                      />
                    )}
                  </div>
                </Panel>
              )}
              {!overlays && chatOpen && (
                <>
                  <Separator className="lt-ws-sep" />
                  <Panel id="chat" defaultSize={340} minSize={300} maxSize={480} groupResizeBehavior="preserve-pixel-size">{chatPanel(true)}</Panel>
                </>
              )}
            </Group>
            {overlays && railOverlay && <div className="lt-ws-overlay lt-ws-overlay-rail">{railContent}</div>}
            {overlays && chatOverlay && <div className="lt-ws-overlay lt-ws-overlay-chat">{chatPanel(false)}</div>}
          </div>
        </div>
        {dialog === 'settings' && <ProjectSettingsDialog projectId={projectId} onClose={() => setDialog(null)} />}
        {dialog === 'share' && <ShareDialog projectId={projectId} onClose={() => setDialog(null)} />}
        {dialog === 'shortcuts' && <ShortcutsDialog onClose={() => setDialog(null)} />}
        {dialog === 'git' && <GitDialog projectId={projectId} onClose={() => setDialog(null)} />}
      </EditorBusContext.Provider>
    </CollabSessionContext.Provider>
  );
}

function Lazy({ children }: { children: ReactNode }) {
  return <Suspense fallback={<PageFallback inline />}>{children}</Suspense>;
}

/** localStorage, or a no-op where it is blocked (panel sizes are just not remembered). */
function safeStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  try {
    const s = localStorage;
    s.getItem('lt.probe');
    return s;
  } catch {
    return { getItem: () => null, setItem: () => {} };
  }
}

/** The project does not exist (any more) or the reader may not see it. */
function isGone(e: unknown): boolean {
  return e instanceof HttpError && (e.code === 'not_found' || e.code === 'forbidden' || e.code === 'unauthenticated');
}

function ProjectUnavailable() {
  return (
    <main className="lt-ws-gone">
      <h1 className="lt-ws-gone-title">打不开这篇论文</h1>
      <p className="lt-ws-gone-text">它可能已被删除，或者你没有访问权限。</p>
      <Button variant="primary" onClick={() => navigate(links.projects())}>回到论文列表</Button>
    </main>
  );
}
