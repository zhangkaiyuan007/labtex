// EditorPane (ARCH §8.2, §8.4, §8.5; DESIGN §2.4 编辑器窗格): file tabs (36), format toolbar (32), CodeMirror,
// the follow banner over the content, the spelling and selection menus, and the word count dialog. The
// editor itself (EditorSession) lives outside React; this component creates it once per workspace, keeps its
// options in line with the project, the preferences and the registry, and renders the chrome around it.
//
// Inputs: the CollabSession and EditorBus of ProjectPage (WP3, contexts.ts), the project detail
// (qk.project, shared with WP3's cache), my preferences and the public settings (session store), and the
// editor extensions / selection actions other features registered (registry.ts).
// Deep links (`?file=&line=`, `?quote=`, `?follow=`, ARCH §8.1) are ProjectPage's: it calls EditorBus.openFile
// and sets my presence `following`, which the follow controller picks up like a click on an avatar.
// Until ProjectPage has created the session and the bus (its first render may come before them), the pane
// shows a skeleton instead of failing.
//
// Read-only (a commenter or viewer, an archived paper) says so: a chip at the end of the tab row, and a
// toast the first time a keystroke is refused. A file deleted by someone else while it is on screen leaves
// a notice in the editor area (who deleted it; "另存为新文件" for text the server had not taken yet) instead
// of another file.

import { can, DEFAULT_EDITOR_PREFS, DEFAULT_RUNTIME_SETTINGS, HttpError, type FileEntry, type ProjectDetail } from '@labtex/shared';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { api } from '../../app/api.ts';
import { CollabSessionContext, EditorBusContext } from '../../app/contexts.ts';
import type { CollabSession, EditorBus, EditorMenuItem, ProjectPanelProps } from '../../app/contracts.ts';
import { getEditorMenuItems, useEditorExtensions, useEditorMenuItems } from '../../app/registry.ts';
import { useMe, useSession } from '../../app/stores/session.ts';
import { T } from '../../app/testids.ts';
import { Button, Skeleton, toast } from '../../app/ui/index.ts';
import { SECTION_LEVELS } from './actions.ts';
import { EditorBusImpl } from './bus.ts';
import { currentSectionLevel } from './commands.ts';
import './EditorPane.css';
import type { GoneNotice } from './local-types.ts';
import { FileTabs } from './pane/FileTabs.tsx';
import { FollowBanner } from './pane/FollowBanner.tsx';
import { FormatToolbar, type SelectionAction } from './pane/FormatToolbar.tsx';
import { SelectionMenu, SpellMenu, type SelectionMenuAction } from './pane/menus.tsx';
import { WordCountDialog } from './pane/WordCountDialog.tsx';
import { useProjectDetail } from './project.ts';
import { EditorSession, isLatexPath, type ContextMenuRequest, type EditorSessionOptions } from './session.ts';
import { spellClient } from './spelling/default-client.ts';
import type { SpellMenuRequest } from './spelling/extension.ts';
import { useEditorStore } from './store.ts';

const LINE_HEIGHTS = { compact: 1.33, normal: 1.6, wide: 2 } as const;

/** Why the files are read-only for me, or null when I may write (or the project is not loaded yet). */
export function readOnlyReason(project: Pick<ProjectDetail, 'myRole' | 'archived'> | undefined): string | null {
  if (!project) return null;
  if (project.archived) return '论文已归档';
  if (can(project.myRole, 'file.write')) return null;
  return project.myRole === 'commenter' ? '你是评论者（可以加批注）' : '你是查看者';
}

/** What the toolbar shows about the cursor; replaced only when a field changes. */
interface CursorChrome { hasSelection: boolean; sectionLabel: string; readOnly: boolean }

export function EditorPane({ projectId }: ProjectPanelProps) {
  const collab = useContext(CollabSessionContext);
  const bus = useContext(EditorBusContext);
  if (!collab || !bus) {
    return (
      <section className="lt-editor" aria-label="编辑器" aria-busy="true">
        <div className="lt-editor-body">
          <div className="lt-editor-empty"><Skeleton lines={6} /></div>
        </div>
      </section>
    );
  }
  return <Pane projectId={projectId} collab={collab} contextBus={bus} />;
}

function Pane({ projectId, collab, contextBus }: ProjectPanelProps & { collab: CollabSession; contextBus: EditorBus }) {
  const me = useMe();
  const publicSettings = useSession(s => s.publicSettings);
  const project = useProjectDetail(projectId);
  const extensions = useEditorExtensions();
  const menuItems = useEditorMenuItems();
  const openFiles = useEditorStore(s => s.openFiles);
  const currentFileId = useEditorStore(s => s.currentFileId);
  const syncing = useEditorStore(s => s.syncing);
  const follow = useEditorStore(s => s.follow);
  const wordCountFileId = useEditorStore(s => s.wordCountFileId);
  const gone = useEditorStore(s => s.gone);

  const bus = useBusImpl(contextBus);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const refusedOnce = useRef(false);
  const sessionRef = useRef<EditorSession | null>(null);
  const [session, setSession] = useState<EditorSession | null>(null);
  const [spellRequest, setSpellRequest] = useState<SpellMenuRequest | null>(null);
  const [selectionMenu, setSelectionMenu] = useState<{ x: number; y: number; actions: SelectionMenuAction[] } | null>(null);
  const [chrome, setChrome] = useState<CursorChrome>({ hasSelection: false, sectionLabel: SECTION_LEVELS[0]!.label, readOnly: true });

  const prefs = me?.editorPrefs ?? DEFAULT_EDITOR_PREFS;
  const editorSettings = publicSettings?.editor ?? DEFAULT_RUNTIME_SETTINGS.editor;
  const role = project?.myRole ?? 'viewer';
  const archived = project?.archived ?? false;
  const writable = project ? can(role, 'file.write', { archived }) : null;
  const roReason = readOnlyReason(project);
  const roReasonRef = useRef(roReason);
  roReasonRef.current = roReason;
  const files = project?.files;
  const options = useMemo<EditorSessionOptions>(
    () => ({
      files: files ?? [],
      mainFileId: project?.settings.mainFileId ?? null,
      role,
      writable,
      prefs,
      spellProject: (project?.settings.spellLang ?? 'en') === 'en',
      activeThresholdMs: editorSettings.activeThresholdMs,
      recentEditWindowMs: editorSettings.recentEditWindowMin * 60_000,
      extensions,
    }),
    [files, project?.settings.mainFileId, project?.settings.spellLang, role, writable, prefs, editorSettings, extensions],
  );
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // One EditorSession per workspace (and per signed-in user).
  const meId = me?.id ?? null;
  const meName = me?.displayName ?? '';
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || meId === null) return;
    useEditorStore.getState().reset(projectId);
    const s = new EditorSession(
      host,
      {
        projectId,
        collab,
        bus,
        me: { id: meId, name: meName },
        colorOf: id => useSession.getState().users.get(id)?.colorIndex ?? null,
        nameOf: id => useSession.getState().users.get(id)?.displayName ?? null,
        spellClient: () => spellClient(meId),
        openSpellMenu: req => setSpellRequest(req),
        openContextMenu: req => openSelectionMenu(sessionRef.current, req, setSelectionMenu),
        onReadOnlyInput: () => {
          // Once per workspace: a commenter who types gets told why nothing happens.
          if (refusedOnce.current) return;
          refusedOnce.current = true;
          toast({ message: `这篇论文对你是只读的：${roReasonRef.current ?? '服务器只给了查看权限'}` });
        },
      },
      optionsRef.current,
    );
    sessionRef.current = s;
    setSession(s);
    return () => {
      s.destroy();
      sessionRef.current = null;
      setSession(null);
      setSpellRequest(null);
      setSelectionMenu(null);
    };
    // meName only labels the session (a rename does not need a new editor); options go in through setOptions.
  }, [projectId, collab, bus, meId]);

  useEffect(() => {
    session?.setOptions(options);
  }, [session, options]);

  // Toolbar state follows the cursor (the bus reports moves, file switches and edits around the cursor).
  useEffect(() => {
    if (!session) return;
    const update = () => {
      const view = session.view;
      const handle = session.currentHandle;
      const level = currentSectionLevel(view);
      const next: CursorChrome = {
        hasSelection: !view.state.selection.main.empty,
        sectionLabel: SECTION_LEVELS.find(l => l.command === level)?.label ?? SECTION_LEVELS[0]!.label,
        readOnly: handle ? view.state.readOnly : true,
      };
      setChrome(prev => (prev.hasSelection === next.hasSelection && prev.sectionLabel === next.sectionLabel && prev.readOnly === next.readOnly ? prev : next));
    };
    update();
    return bus.onCursor(update);
  }, [session, bus, currentFileId, options]);

  // The file on screen was deleted by someone: say so (the notice in the editor area stays until another
  // file is shown).
  useEffect(() => {
    if (!gone) return;
    toast({ id: `lt-gone-${gone.fileId}`, message: goneText(gone) });
  }, [gone]);

  // Escape ends following wherever the focus is (the editor's own Escape binding handles it inside CodeMirror).
  const following = follow.phase === 'following' || follow.phase === 'paused';
  useEffect(() => {
    if (!session || !following) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) session.follow.escape();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [session, following]);

  const currentPath = files?.find(f => f.id === currentFileId)?.path ?? '';
  const ctx = session?.context() ?? null;
  const selectionActions: SelectionAction[] = ctx && session
    ? selectionOrder(menuItems).map(item => ({
        id: item.id,
        label: item.label,
        enabled: item.when({ hasSelection: chrome.hasSelection, role }),
        run: () => runMenuItem(session, item),
      }))
    : [];

  const style = {
    '--lt-fs-editor': `${prefs.fontSize}px`,
    '--lt-lh-editor': String(LINE_HEIGHTS[prefs.lineHeight]),
  } as CSSProperties;
  const followingId = following ? follow.target!.userId : null;

  return (
    <section
      className="lt-editor"
      aria-label="编辑器"
      data-editor-theme={prefs.editorTheme === 'light' ? 'light' : undefined}
      data-can-write={writable || undefined}
      style={style}
    >
      <div className="lt-editor-tabrow">
        <FileTabs
          collab={collab}
          files={files ?? []}
          openFiles={openFiles}
          currentFileId={currentFileId}
          syncing={syncing}
          selfId={meId}
          followingId={followingId}
          onSelect={id => session?.openFile(id)}
          onClose={id => session?.closeFile(id)}
        />
        {roReason && <span className="lt-editor-readonly" data-testid="editor-readonly">只读 · {roReason}</span>}
      </div>
      <FormatToolbar
        view={currentFileId !== null ? (session?.view ?? null) : null}
        readOnly={chrome.readOnly}
        latex={isLatexPath(currentPath)}
        sectionLabel={chrome.sectionLabel}
        selectionActions={selectionActions}
      />
      <div className="lt-editor-body">
        <div className="lt-editor-host" data-testid={T.editor} ref={hostRef} />
        {currentFileId === null && (
          <div className="lt-editor-empty">
            {gone ? (
              <GoneView notice={gone} projectId={projectId} files={files ?? []} writable={writable !== false} onOpen={id => session?.openFile(id)} />
            ) : meId === null || (openFiles.length === 0 && !project) ? <Skeleton lines={6} /> : <p>从文件树打开一个文件开始编辑。</p>}
          </div>
        )}
        {session && <FollowBanner state={follow} onClick={() => session.follow.bannerClick()} />}
      </div>
      {spellRequest && meId !== null && (
        <SpellMenu
          view={spellRequest.view}
          word={spellRequest.word}
          x={spellRequest.x}
          y={spellRequest.y}
          client={spellClient(meId)}
          onClose={() => setSpellRequest(null)}
        />
      )}
      {selectionMenu && (
        <SelectionMenu
          actions={selectionMenu.actions}
          x={selectionMenu.x}
          y={selectionMenu.y}
          contextElement={session?.view.dom}
          onClose={() => setSelectionMenu(null)}
        />
      )}
      {wordCountFileId !== null && (
        <WordCountDialog
          state={session && session.currentFileId === wordCountFileId ? session.view.state : null}
          path={files?.find(f => f.id === wordCountFileId)?.path ?? ''}
          onClose={() => useEditorStore.getState().openWordCount(null)}
        />
      )}
    </section>
  );
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function goneText(g: GoneNotice): string {
  const name = baseName(g.path) || '这个文件';
  return g.byName ? `${name} 已被 ${g.byName} 删除` : `${name} 已被删除`;
}

/**
 * Where a copy of a deleted file goes: next to it when its folder still exists, else at the top level;
 * "<name> (恢复的副本).tex", numbered when taken.
 */
export function recoveryPath(path: string, files: readonly Pick<FileEntry, 'path' | 'kind'>[]): string {
  const slash = path.lastIndexOf('/');
  const dir = slash < 0 ? '' : path.slice(0, slash);
  const keepDir = dir !== '' && files.some(f => f.kind === 'folder' && f.path === dir);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  const taken = new Set(files.map(f => f.path));
  for (let n = 1; ; n++) {
    const candidate = `${keepDir ? `${dir}/` : ''}${stem} (恢复的副本${n > 1 ? ` ${n}` : ''})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** The notice in place of a file deleted while it was on screen (focusable, so the focus has somewhere to be). */
function GoneView({ notice, projectId, files, writable, onOpen }: {
  notice: GoneNotice;
  projectId: number;
  files: readonly FileEntry[];
  writable: boolean;
  onOpen(fileId: number): void;
}) {
  const [saving, setSaving] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const next = notice.nextFileId !== null ? files.find(f => f.id === notice.nextFileId) ?? null : null;
  useEffect(() => {
    // The editor gave up the focus when the file went: take it, so keys go nowhere and readers hear why.
    if (document.activeElement === document.body || document.activeElement === null) ref.current?.focus({ preventScroll: true });
  }, [notice]);
  const saveCopy = async () => {
    if (notice.unsavedText === null) return;
    setSaving(true);
    try {
      const { file } = await api('POST /api/projects/:projectId/files', { projectId }, { path: recoveryPath(notice.path, files), kind: 'text', text: notice.unsavedText });
      toast({ kind: 'success', message: `已另存为 ${file.path}` });
      onOpen(file.id);
    } catch (e) {
      toast({ kind: 'error', message: e instanceof HttpError ? e.message : '没能另存，请重试' });
    } finally {
      setSaving(false);
    }
  };
  const copy = () => {
    if (notice.unsavedText === null) return;
    void navigator.clipboard?.writeText(notice.unsavedText).then(() => toast({ kind: 'success', message: '已复制' }), () => {});
  };
  return (
    <div className="lt-editor-gone" ref={ref} tabIndex={-1} role="status" data-testid="editor-gone">
      <p className="lt-editor-gone-title">{goneText(notice)}</p>
      {notice.unsavedText !== null && <p className="lt-editor-gone-text">这个文件里还有没同步到服务器的修改。</p>}
      <div className="lt-editor-gone-actions">
        {notice.unsavedText !== null && (writable
          ? <Button size="sm" variant="primary" disabled={saving} onClick={() => void saveCopy()}>另存为新文件</Button>
          : <Button size="sm" onClick={copy}>复制我的修改</Button>)}
        {next && <Button size="sm" onClick={() => onOpen(next.id)}>打开 {baseName(next.path)}</Button>}
      </div>
    </div>
  );
}

/**
 * The bus of the workspace. ProjectPage creates it with createEditorBus(), which is an EditorBusImpl; a bus
 * from elsewhere (a test double) cannot take the pane, so the pane then runs on a private one.
 */
function useBusImpl(bus: EditorBus): EditorBusImpl {
  return useMemo(() => {
    if (bus instanceof EditorBusImpl) return bus;
    console.error('[editor] the EditorBus in context was not made by createEditorBus(); EditorPane uses a private one');
    return new EditorBusImpl();
  }, [bus]);
}

/**
 * Registered selection actions in a fixed order, whichever feature's chunk registered first: 批注 first
 * (DESIGN §2.4 toolbar "链接 │ 加批注 │ …", the order of WP8's floating bar), the others as registered.
 */
export function selectionOrder(items: readonly EditorMenuItem[]): EditorMenuItem[] {
  return [...items.filter(i => i.id === T.addComment), ...items.filter(i => i.id !== T.addComment)];
}

function runMenuItem(session: EditorSession, item: EditorMenuItem) {
  const ctx = session.context();
  if (!ctx) return;
  const { from, to } = session.view.state.selection.main;
  item.run({ ...ctx, view: session.view, from, to });
}

/** Right click: the registered selection actions that apply, or false to leave the browser's menu. */
function openSelectionMenu(
  session: EditorSession | null,
  req: ContextMenuRequest,
  show: (menu: { x: number; y: number; actions: SelectionMenuAction[] }) => void,
): boolean {
  const ctx = session?.context();
  if (!session || !ctx) return false;
  const hasSelection = req.to > req.from;
  const actions = selectionOrder(getEditorMenuItems())
    .filter(item => item.when({ hasSelection, role: ctx.role }))
    .map(item => ({ id: item.id, label: item.label, run: () => item.run({ ...ctx, view: req.view, from: req.from, to: req.to }) }));
  if (actions.length === 0) return false;
  show({ x: req.x, y: req.y, actions });
  return true;
}
