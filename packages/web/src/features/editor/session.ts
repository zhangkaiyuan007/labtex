// The editor of one workspace, outside React (EditorPane renders around it): one CodeMirror view showing one
// file at a time, the open files (tabs) with their FileHandle and undo history, the extension stack of
// ARCH §8.5, the presence writer, the follow controller and the EditorBus attachment.
//
// Switching files rebuilds the view's state from the file's Y.Text (a hidden file keeps changing through
// Yjs, so an old EditorState cannot be reused); the selection and scroll position are kept as relative
// positions per file and restored. The Y.UndoManager of a file lives as long as its tab.
//
// What depends on options that can change while a file is shown (the file's path arrives with the project
// detail after a 0-RTT open, the role changes, preferences change) sits in compartments and is reconfigured
// in place, so the document, selection and undo history survive. Read-only follows both the role in the
// project detail (at once, with the SSE refetch) and the scope the server granted the handle (its change
// event, after the socket reconnected); either one makes the file read-only.
//
// A file deleted while it is on screen is not replaced by another one: the view gets an empty read-only
// state and loses the focus, and the pane says who deleted it (store `gone`), so keystrokes meant for the
// deleted file never land at the top of main.tex. Text the server had not acknowledged is kept for the
// notice's "另存为新文件".

import { autocompletion, completionKeymap, startCompletion } from '@codemirror/autocomplete';
import { defaultKeymap, deleteLine, indentLess, toggleLineComment } from '@codemirror/commands';
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorSelection, EditorState, Prec, type Extension } from '@codemirror/state';
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  ViewPlugin,
  type KeyBinding,
  type ViewUpdate,
} from '@codemirror/view';
import { BINARY, numberInDocument, textTokens, type ColorIndex, type DocToken, type EditorPrefs, type FileEntry, type ProjectRole, type RelPosJSON } from '@labtex/shared';
import { yCollab, ySyncAnnotation } from 'y-codemirror.next';
import * as Y from 'yjs';
import { resolveAnchor } from '../../app/anchors.ts';
import { lastFileKey } from '../../app/browser-keys.ts';
import { noteLocalEdit } from '../../app/local-edits.ts';
import { onServerEvent } from '../../app/sse.ts';
import type { CollabSession, EditorExtContext, FileHandle, OutlineItem } from '../../app/contracts.ts';
import type { RegisteredExtension } from '../../app/registry.ts';
import { redo, undoKeymap } from './actions.ts';
import type { EditorBusImpl, EditorPaneHandle, OpenTarget } from './bus.ts';
import { addCursorVertically, changeCase, duplicateSelection, emacsKeymap, indentOrInsert, toggleCommand } from './commands.ts';
import { FollowController } from './follow/controller.ts';
import { afterFrameTask } from './frame.ts';
import { indentationMarkers, lineWrappingIndentation } from './indentation.ts';
import { flashRange, jumpFlash } from './jump.ts';
import type { GoneNotice } from './local-types.ts';
import { bibtex } from './lang-bibtex/index.ts';
import { bibKeysIn, completionKeysFacet, labelsIn, latex } from './lang-latex/index.ts';
import { dirOf, headingIndexAt, outlineExtension, outlineField, resolveIncludePath, toOutlineItems, type OutlineState } from './outline/field.ts';
import { remoteCursors, remoteCursorsOf, setFollowedUser } from './presence/remote-cursors.ts';
import { PresenceWriter } from './presence/writer.ts';
import { recordRecentEdits, showRecentEdits } from './recent-edits/extension.ts';
import { resolveRelPos } from './relpos.ts';
import type { SpellClient } from './spelling/client.ts';
import { spelling, type SpellMenuRequest } from './spelling/extension.ts';
import { useEditorStore, type OutlineSnapshot } from './store.ts';
import { editorTheme } from './theme.ts';

/** Undo groups close after this pause (ARCH §8.5 newGroupDelay = 250 ms, Overleaf's value). */
export const UNDO_CAPTURE_MS = 250;
/** Where a flashed line jump puts its line: this far below the top of the editor (DESIGN §2.4 SyncTeX). */
export const JUMP_LINE_TOP_PX = 72;
/** Tabs kept open; the least recently shown one closes beyond this (WP3's provider LRU holds 8). */
export const MAX_OPEN_FILES = 8;
/** How often outline changes reach the store (and the outline panel). */
const OUTLINE_PUBLISH_MS = 100;
/** How old a file text read for the document-wide section numbers may be before it is read again. */
export const INCLUDE_TEXT_TTL_MS = 30_000;

export const isLatexPath = (path: string) => /\.(tex|ltx|sty|cls|dtx)$/i.test(path);
export const isBibPath = (path: string) => /\.bib$/i.test(path);

/** A key that types or deletes text (what a read-only file refuses). */
function isEditKey(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  return e.key.length === 1 || e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Delete';
}

type FileKind = 'tex' | 'bib' | 'other';
const kindOf = (path: string): FileKind => (isLatexPath(path) ? 'tex' : isBibPath(path) ? 'bib' : 'other');

/** EditorView.requestMeasure's argument (@codemirror/view declares the interface but does not export it). */
interface MeasureRequest<T> {
  read(view: EditorView): T;
  write?(measure: T, view: EditorView): void;
  key?: unknown;
}

export interface ContextMenuRequest { view: EditorView; x: number; y: number; from: number; to: number }

export interface EditorSessionOptions {
  /** Project files (GET /api/projects/:id); empty until loaded. */
  files: readonly FileEntry[];
  mainFileId: number | null;
  /** My role in the project (ProjectDetail.myRole), for the registered extensions' context. */
  role: ProjectRole;
  /**
   * Whether the project lets me write (can(myRole, 'file.write', { archived })); null while the project
   * detail is not there (a 0-RTT open from the local copy): then the handle's readOnly alone decides.
   * False makes every file read-only at once, before the server's new scope arrives with the reconnect.
   */
  writable: boolean | null;
  prefs: EditorPrefs;
  /** ProjectSettings.spellLang === 'en' (the paper-wide switch). */
  spellProject: boolean;
  activeThresholdMs: number;
  recentEditWindowMs: number;
  /** Registered editor extensions (registry.ts), applied to every file. */
  extensions: readonly RegisteredExtension[];
}

export interface EditorSessionDeps {
  projectId: number;
  collab: CollabSession;
  bus: EditorBusImpl;
  me: { id: number; name: string };
  colorOf: (userId: number) => ColorIndex | null;
  nameOf: (userId: number) => string | null;
  spellClient: () => SpellClient;
  openSpellMenu: (req: SpellMenuRequest) => void;
  /** Right click without a misspelled word: EditorPane shows the registered selection menu, if any applies. */
  openContextMenu: (req: ContextMenuRequest) => boolean;
  /** A key that would edit a read-only file (EditorPane says why, once). */
  onReadOnlyInput?: () => void;
  /**
   * The text of a file that is not open, for the section numbers across `\input` (shared/sections.ts numberInDocument);
   * defaults to GET /api/files/:id/raw.
   */
  fetchText?: (fileId: number) => Promise<string>;
  /** localStorage, injectable for tests. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}

interface OpenFile {
  fileId: number;
  handle: FileHandle;
  undoManager: Y.UndoManager;
  saved: { anchor: RelPosJSON; head: RelPosJSON; topLine: number } | null;
  /** The outline last published for this file: shown again while the file's first extraction is pending. */
  outline: OutlineSnapshot | null;
  /** Subscriptions to the handle (read-only changes, replacement, text changes). */
  offs: Array<() => void>;
  /** This file's tokens for the document-wide numbering (shared/sections.ts numberInDocument), dropped when its text changes. */
  docTokens: { files: readonly FileEntry[]; mainDir: string; tokens: DocToken[] } | null;
}

/** A file that is not open, read for the document-wide numbering. */
interface ReadText { text: string | null; at: number; inFlight: boolean; tokens: { files: readonly FileEntry[]; mainDir: string; tokens: DocToken[] } | null }

async function fetchRawText(fileId: number): Promise<string> {
  const res = await fetch(BINARY.fileRaw(fileId), { credentials: 'same-origin' });
  if (!res.ok) throw new Error(String(res.status));
  return res.text();
}

/** What the compartments currently hold, to tell what a reconfiguration has to change. */
interface Applied {
  readOnly: boolean;
  role: ProjectRole;
  keymap: EditorPrefs['keymap'];
  kind: FileKind;
  spell: boolean;
  showRecent: boolean;
  recentWindowMs: number;
  extensions: readonly RegisteredExtension[];
}

const rel = (text: Y.Text, index: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, index)) as RelPosJSON;

/** The parts of an outline the panel shows: when they are unchanged, the store is not touched. */
const outlineKey = (o: OutlineSnapshot) =>
  `${o.fileId}|${o.pending ? 'pending' : o.partial}|${o.items.map(i => `${i.line}:${i.level}:${i.number}:${i.includePath}:${i.title}`).join('\n')}`;

export class EditorSession implements EditorPaneHandle {
  readonly view: EditorView;
  readonly follow: FollowController;
  readonly writer: PresenceWriter;

  #deps: EditorSessionDeps;
  #opts: EditorSessionOptions;
  #files = new Map<number, OpenFile>();
  #order: number[] = [];   // tab order
  #recent: number[] = [];  // most recently shown last
  #current: OpenFile | null = null;
  #openSeq = 0;
  /** The file the latest openFile call is waiting for (its handle is being opened), else null. */
  #opening: number | null = null;
  #destroyed = false;
  #detachBus: () => void;
  #outlineTimer: ReturnType<typeof setTimeout> | null = null;
  #outlineItems: OutlineItem[] = [];
  #outlineKey = '';
  #fileAwarenessOff: (() => void) | null = null;
  /** Texts of files that are not open, for the section numbers across includes. */
  #readTexts = new Map<number, ReadText>();
  /** Who deleted which file (filetree.changed `by`), for the notice of a file deleted while on screen. */
  #deletedBy = new Map<number, number | null>();
  #offDeleted: () => void;
  /**
   * The lines on screen, for presence `viewport`. Read in CodeMirror's measure phase, batched with its own
   * layout reads: reading the scroll position from an update (after every remote keystroke) would force a
   * synchronous layout of the DOM CodeMirror has just written.
   */
  readonly #viewportRequest: MeasureRequest<{ fromLine: number; toLine: number } | null> = {
    key: 'lt-presence-viewport',
    read: view => this.#visibleLines(view),
    write: lines => {
      if (lines && !this.#destroyed) this.writer.setViewport(lines.fromLine, lines.toLine);
    },
  };
  #scrollListener = () => this.#reportViewport();
  /**
   * Cursor reports after a transaction (presence section and cursor, the current heading, the bus listeners
   * of other panels) wait until the frame showing the change is out (frame.ts), once per frame.
   */
  readonly #report = afterFrameTask(() => {
    if (!this.#destroyed) this.#reportCursor();
  });

  readonly #readOnly = new Compartment();
  readonly #keymap = new Compartment();
  readonly #lang = new Compartment();
  readonly #spell = new Compartment();
  readonly #showRecent = new Compartment();
  readonly #record = new Compartment();
  readonly #registry = new Compartment();
  #applied: Applied | null = null;

  constructor(parent: HTMLElement, deps: EditorSessionDeps, opts: EditorSessionOptions) {
    this.#deps = deps;
    this.#opts = opts;
    this.view = new EditorView({ parent, state: this.#emptyState() });
    this.view.scrollDOM.addEventListener('scroll', this.#scrollListener, { passive: true });
    this.writer = new PresenceWriter(deps.collab.presence, { canWrite: false, activeThresholdMs: opts.activeThresholdMs });
    this.follow = new FollowController({
      presence: deps.collab.presence,
      currentFileId: () => this.#current?.fileId ?? null,
      openFile: fileId => this.openFile(fileId, undefined, { fromFollow: true }),
      view: () => (this.#current ? this.view : null),
      remoteCursors: () => remoteCursorsOf(this.view),
      writeFollow: (following, paused) => this.writer.setFollow(following, paused),
      nameOf: deps.nameOf,
      onState: state => {
        useEditorStore.getState().setFollow(state);
        const followed = state.phase === 'following' || state.phase === 'paused' ? state.target!.userId : null;
        if (this.#current) this.view.dispatch({ effects: setFollowedUser.of(followed) });
      },
    });
    this.#offDeleted = onServerEvent('filetree.changed', ev => {
      if (ev.projectId !== deps.projectId) return;
      for (const c of ev.changes) if (c.op === 'remove') this.#deletedBy.set(c.fileId, ev.by);
    });
    let opened = false;
    this.#detachBus = deps.bus.attach({
      openFile: (fileId, target) => {
        opened = true;
        this.openFile(fileId, target);
      },
      getCursor: () => this.getCursor(),
      getView: fileId => this.getView(fileId),
      getSelection: () => this.getSelection(),
      sectionAt: (fileId, line) => this.sectionAt(fileId, line),
    });
    if (!opened) this.#openDefault();
  }

  // ----- EditorPaneHandle (the bus) ----------------------------------------------------------------

  getCursor(): { fileId: number; line: number; column: number } | null {
    if (!this.#current) return null;
    const head = this.view.state.selection.main.head;
    const line = this.view.state.doc.lineAt(head);
    return { fileId: this.#current.fileId, line: line.number, column: head - line.from };
  }

  getView(fileId: number): EditorView | null {
    return this.#current?.fileId === fileId ? this.view : null;
  }

  getSelection(): { fileId: number; from: number; to: number; text: string } | null {
    if (!this.#current) return null;
    const { from, to } = this.view.state.selection.main;
    return { fileId: this.#current.fileId, from, to, text: this.view.state.sliceDoc(from, to) };
  }

  /** The outline heading in effect at `line` of the file on screen (document-wide numbers); null otherwise. */
  sectionAt(fileId: number, line: number): OutlineItem | null {
    if (this.#current?.fileId !== fileId || this.#outlineItems.length === 0) return null;
    const index = headingIndexAt(this.#outlineItems, line);
    return index >= 0 ? this.#outlineItems[index]! : null;
  }

  /**
   * Shows a file, opening its handle first when needed. `target`: line (1-based) and column (0-based), or a
   * text anchor (resolved with app/anchors.ts; a detached anchor falls back to the line), optionally
   * flashed. The latest call wins when several are in flight.
   *
   * Where the target lands: an anchor (a quote or a comment) a third of the way down the editor (DESIGN
   * §4.7); a flashed line (PDF double click, log entry, search hit, `?line=` link) 72 px below the top
   * (DESIGN §2.4, the SyncTeX rule, used for every line jump so they all land in the same place); any other
   * line (outline, a person's position) in the middle.
   */
  openFile(fileId: number, target?: OpenTarget, how: { fromFollow?: boolean } = {}): void {
    // Navigating yourself (file tree, outline, a log entry, a link) while following pauses it, like a
    // keystroke in the editor would: otherwise the next presence update would pull you back.
    if (!how.fromFollow) this.follow.localInput();
    void this.#open(fileId, target, how);
  }

  get currentFileId(): number | null {
    return this.#current?.fileId ?? null;
  }

  get currentHandle(): FileHandle | null {
    return this.#current?.handle ?? null;
  }

  /** The EditorExtContext of the current file (menubar items, registered extensions). */
  context(): EditorExtContext | null {
    const f = this.#current;
    return f ? this.#contextOf(f) : null;
  }

  closeFile(fileId: number) {
    const f = this.#files.get(fileId);
    if (!f) return;
    const index = this.#order.indexOf(fileId);
    this.#order = this.#order.filter(id => id !== fileId);
    this.#recent = this.#recent.filter(id => id !== fileId);
    if (this.#current?.fileId === fileId) {
      const next = this.#order[Math.min(index, this.#order.length - 1)];
      this.#current = null;
      if (next !== undefined) this.openFile(next);
      else this.#showNothing();
    }
    this.#release(f);
    this.#publishTabs();
  }

  setOptions(opts: EditorSessionOptions) {
    const prev = this.#opts;
    this.#opts = opts;
    if (opts.files.length > 0 && prev.files !== opts.files) {
      // Files deleted (or turned into folders) meanwhile: their tabs go. The one on screen is not replaced by
      // another file — unless the list just arrived: then it is the remembered file, deleted since the last
      // visit, and the main file opens instead (below).
      for (const id of [...this.#order]) {
        if (!this.#isDead(id)) continue;
        if (this.#current?.fileId === id && prev.files.length > 0) this.#lose(this.#current, prev);
        else this.closeFile(id);
      }
    }
    // Nothing shown once the file list just arrived (the remembered file opens from the local copy before the
    // list comes, and may be gone since): the main file opens, unless an open of a file that still exists is
    // under way.
    const waiting = this.#opening !== null && !this.#isDead(this.#opening);
    if (opts.files.length > 0 && !this.#current && !waiting && prev.files.length === 0) this.#openDefault();
    if (this.#current) {
      this.writer.setCanWrite(!this.#readOnlyOf(this.#current));
      this.#reconfigure();
      if (prev.files !== opts.files || prev.mainFileId !== opts.mainFileId) this.#publishOutline();
    }
  }

  /**
   * The file on screen was deleted. Deleted by me (from the file tree): the next tab opens, as for a closed
   * tab — the focus is not in the editor then. By anyone else: the view gets an empty read-only state and
   * gives up the focus, and the pane shows who deleted it, with text the server had not taken yet.
   */
  #lose(f: OpenFile, prev: EditorSessionOptions) {
    const by = this.#deletedBy.get(f.fileId) ?? null;
    if (by !== null && by === this.#deps.me.id) {
      this.closeFile(f.fileId);
      return;
    }
    const path = prev.files.find(x => x.id === f.fileId)?.path ?? '';
    const unsaved = f.handle.unsyncedChanges > 0 ? f.handle.text.toString() : null;
    if (this.view.hasFocus) this.view.contentDOM.blur();
    const index = this.#order.indexOf(f.fileId);
    this.#order = this.#order.filter(id => id !== f.fileId);
    this.#recent = this.#recent.filter(id => id !== f.fileId);
    this.#current = null;
    this.#showNothing();
    this.#release(f);
    const text = this.#opts.files.filter(x => x.kind === 'text');
    const main = this.#opts.mainFileId !== null && text.some(x => x.id === this.#opts.mainFileId) ? this.#opts.mainFileId : null;
    const notice: GoneNotice = {
      fileId: f.fileId,
      path,
      byName: by === null ? null : this.#deps.nameOf(by),
      unsavedText: unsaved,
      nextFileId: this.#order[Math.min(index, this.#order.length - 1)] ?? main ?? text[0]?.id ?? null,
    };
    useEditorStore.getState().setGone(notice);
    this.#publishTabs();
  }

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#detachBus();
    this.#report.cancel();
    this.follow.destroy();
    this.writer.setFile(null);
    this.writer.destroy();
    this.#fileAwarenessOff?.();
    if (this.#outlineTimer !== null) clearTimeout(this.#outlineTimer);
    this.view.scrollDOM.removeEventListener('scroll', this.#scrollListener);
    this.#offDeleted();
    this.view.destroy();
    for (const f of [...this.#files.values()]) this.#release(f);
    this.#files.clear();
  }

  // ----- opening files ------------------------------------------------------------------------------

  /** The file a workspace starts with. Not the user's navigation: it does not pause following. */
  #openDefault() {
    const files = this.#opts.files;
    const stored = Number(this.#storage()?.getItem(lastFileKey(this.#deps.projectId)) ?? NaN);
    const text = files.filter(f => f.kind === 'text');
    // Before the file list arrives, the remembered file opens at once (0 RTT from the local copy, ARCH §8.13).
    if (Number.isInteger(stored) && stored > 0 && (files.length === 0 || text.some(f => f.id === stored))) {
      void this.#open(stored, undefined, {});
      return;
    }
    const main = this.#opts.mainFileId;
    const pick = (main !== null && text.find(f => f.id === main)) || text.find(f => isLatexPath(f.path)) || text[0];
    if (pick) void this.#open(pick.id, undefined, {});
  }

  async #open(fileId: number, target: OpenTarget | undefined, how: { fromFollow?: boolean }) {
    const seq = ++this.#openSeq;
    this.#opening = fileId;
    try {
      if (this.#current?.fileId === fileId) {
        this.#applyTarget(target, !how.fromFollow && target !== undefined);
        return;
      }
      let f = this.#files.get(fileId);
      if (!f) {
        let handle: FileHandle;
        try {
          handle = await this.#deps.collab.openFile(fileId);
        } catch (err) {
          console.warn(`[editor] cannot open file ${fileId}`, err);
          return;
        }
        if (this.#destroyed) {
          handle.release();
          return;
        }
        // Opened twice concurrently: keep the first handle.
        f = this.#files.get(fileId);
        if (f) handle.release();
        else {
          f = { fileId, handle, undoManager: new Y.UndoManager(handle.text, { captureTimeout: UNDO_CAPTURE_MS }), saved: null, outline: null, offs: [], docTokens: null };
          this.#files.set(fileId, f);
          this.#order.push(fileId);
          this.#watchHandle(f);
          this.#trackSync(f);
        }
      }
      if (seq !== this.#openSeq || this.#destroyed) {
        this.#publishTabs();
        return;
      }
      this.#show(f, !how.fromFollow);
      this.#applyTarget(target, !how.fromFollow && target !== undefined);
      if (how.fromFollow) this.follow.fileOpened();
    } finally {
      if (seq === this.#openSeq) this.#opening = null;
    }
  }

  #show(f: OpenFile, byUser: boolean) {
    const prev = this.#current;
    if (prev) this.#save(prev);
    this.#current = f;
    if (useEditorStore.getState().gone) useEditorStore.getState().setGone(null);
    this.#recent = [...this.#recent.filter(id => id !== f.fileId), f.fileId];
    this.#enforceTabLimit();

    this.#applied = this.#wanted(f);
    const doc = f.handle.text.toString();
    let selection: EditorSelection | undefined;
    if (f.saved) {
      const a = resolveRelPos(f.saved.anchor, f.handle.text);
      const h = resolveRelPos(f.saved.head, f.handle.text);
      if (a !== null && h !== null) selection = EditorSelection.single(Math.min(a, doc.length), Math.min(h, doc.length));
    }
    this.view.setState(EditorState.create({ doc, selection, extensions: this.#extensionsFor(f, this.#applied) }));
    if (f.saved) {
      const line = Math.min(f.saved.topLine, this.view.state.doc.lines);
      this.view.dispatch({ effects: EditorView.scrollIntoView(this.view.state.doc.line(line).from, { y: 'start' }) });
    }
    const followState = this.follow.state;
    if (followState.phase === 'following' || followState.phase === 'paused') {
      this.view.dispatch({ effects: setFollowedUser.of(followState.target!.userId) });
    }

    this.#fileAwarenessOff?.();
    const onAwareness = () => this.follow.remoteActivity();
    f.handle.awareness.on('change', onAwareness);
    this.#fileAwarenessOff = () => f.handle.awareness.off('change', onAwareness);

    this.writer.setCanWrite(!this.#readOnlyOf(f));
    this.writer.setFile(f.fileId);
    if (byUser) this.writer.input();   // opening a file is activity, like a keystroke
    this.#storage()?.setItem(lastFileKey(this.#deps.projectId), String(f.fileId));
    this.#outlineKey = '';
    this.#publishTabs();
    this.#publishOutline();
    // The new file's cursor is reported at once; a report still waiting (for the previous file, or for the
    // outline just published) is dropped.
    this.#report.cancel();
    this.#reportCursor();
    this.#reportViewport();
  }

  /**
   * No file on screen (before the first one opens, after the one shown was deleted): nothing to type into, so
   * not even contenteditable. A read-only state alone left an editable empty element that took the focus and
   * swallowed keys — Mod-Enter in the frames before the file arrived compiled nothing.
   */
  #emptyState(): EditorState {
    return EditorState.create({ doc: '', extensions: [editorTheme(), EditorState.readOnly.of(true), EditorView.editable.of(false)] });
  }

  #showNothing() {
    this.#fileAwarenessOff?.();
    this.#fileAwarenessOff = null;
    this.#applied = null;
    this.view.setState(this.#emptyState());
    this.writer.setFile(null);
    this.#outlineItems = [];
    this.#outlineKey = '';
    useEditorStore.getState().setOutline(null);
  }

  #save(f: OpenFile) {
    const sel = this.view.state.selection.main;
    const top = this.view.lineBlockAtHeight(this.view.scrollDOM.scrollTop);
    f.saved = { anchor: rel(f.handle.text, sel.anchor), head: rel(f.handle.text, sel.head), topLine: this.view.state.doc.lineAt(top.from).number };
  }

  #release(f: OpenFile) {
    for (const off of f.offs.splice(0)) off();
    f.undoManager.destroy();
    f.handle.release();
    this.#files.delete(f.fileId);
    useEditorStore.getState().setSyncing(f.fileId, false);
  }

  /** The handle's scope changes and its replacement (FileHandle.onReadOnlyChange / onReplaced, ARCH §5.5). */
  #watchHandle(f: OpenFile) {
    const offRo = f.handle.onReadOnlyChange(() => {
      if (this.#destroyed || this.#current !== f) return;
      this.writer.setCanWrite(!this.#readOnlyOf(f));
      this.#reconfigure();
    });
    const offReplaced = f.handle.onReplaced(() => void this.#replace(f));
    f.offs.push(offRo, offReplaced);
    const text = f.handle.text;
    const onText = () => {
      f.docTokens = null;
    };
    text.observe(onText);
    f.offs.push(() => text.unobserve(onText));
    f.docTokens = null;
  }

  /**
   * The session started the file afresh from the server (local changes it refused): the tab gets the new
   * handle, and the view, if it shows the file, the new document (the cursor stays at its offset).
   */
  async #replace(f: OpenFile) {
    let handle: FileHandle;
    try {
      handle = await this.#deps.collab.openFile(f.fileId);
    } catch {
      if (this.#files.get(f.fileId) === f) this.closeFile(f.fileId);
      return;
    }
    if (this.#destroyed || this.#files.get(f.fileId) !== f) {
      handle.release();
      return;
    }
    const shown = this.#current === f;
    const sel = shown ? this.view.state.selection.main : null;
    for (const off of f.offs.splice(0)) off();
    f.undoManager.destroy();
    f.handle.release();
    f.handle = handle;
    f.undoManager = new Y.UndoManager(handle.text, { captureTimeout: UNDO_CAPTURE_MS });
    f.saved = null;
    this.#watchHandle(f);
    this.#trackSync(f);
    if (!shown) return;
    this.#current = null;
    this.#show(f, false);
    if (sel) {
      const len = this.view.state.doc.length;
      this.view.dispatch({ selection: EditorSelection.single(Math.min(sel.anchor, len), Math.min(sel.head, len)) });
    }
  }

  /** Read-only by the handle's scope or by the project (role, archived). */
  #readOnlyOf(f: OpenFile): boolean {
    return f.handle.readOnly || this.#opts.writable === false;
  }

  #enforceTabLimit() {
    while (this.#order.length > MAX_OPEN_FILES) {
      const victim = this.#recent.find(id => id !== this.#current?.fileId) ?? this.#order.find(id => id !== this.#current?.fileId);
      if (victim === undefined) break;
      const f = this.#files.get(victim);
      this.#order = this.#order.filter(id => id !== victim);
      this.#recent = this.#recent.filter(id => id !== victim);
      if (f) this.#release(f);
    }
  }

  #trackSync(f: OpenFile) {
    if (f.handle.serverSynced) return;
    useEditorStore.getState().setSyncing(f.fileId, true);
    void f.handle.whenServerSynced().then(() => useEditorStore.getState().setSyncing(f.fileId, false));
  }

  #applyTarget(target: OpenTarget | undefined, focus: boolean) {
    if (!target || !this.#current) return;
    const view = this.view;
    const doc = view.state.doc;
    let range: { from: number; to: number } | null = null;
    let scroll: { y: 'start' | 'center'; yMargin?: number } = { y: 'center' };
    if (target.anchor) {
      const resolved = resolveAnchor(this.#current.handle, target.anchor);
      if (resolved && !resolved.detached) {
        range = { from: resolved.from, to: resolved.to };
        scroll = { y: 'start', yMargin: Math.round(view.scrollDOM.clientHeight / 3) };
      }
    }
    if (!range && target.line !== undefined) {
      const line = doc.line(Math.min(Math.max(Math.trunc(target.line), 1), doc.lines));
      const pos = Math.min(line.from + Math.max(Math.trunc(target.column ?? 0), 0), line.to);
      range = { from: pos, to: pos };
      if (target.flash) scroll = { y: 'start', yMargin: JUMP_LINE_TOP_PX };
    }
    if (!range) return;
    view.dispatch({
      selection: EditorSelection.range(range.from, range.to),
      effects: EditorView.scrollIntoView(range.from, scroll),
    });
    if (target.flash) flashRange(view, range.from, range.to);
    if (focus) view.focus();
  }

  // ----- the extension stack (ARCH §8.5) -------------------------------------------------------------

  #wanted(f: OpenFile): Applied {
    const kind = kindOf(this.#pathOf(f.fileId));
    return {
      readOnly: this.#readOnlyOf(f),
      role: this.#opts.role,
      keymap: this.#opts.prefs.keymap,
      kind,
      spell: kind === 'tex' && this.#opts.spellProject && this.#opts.prefs.spellLang === 'en',
      showRecent: this.#opts.prefs.showRecentEdits,
      recentWindowMs: this.#opts.recentEditWindowMs,
      extensions: this.#opts.extensions,
    };
  }

  #extensionsFor(f: OpenFile, applied: Applied): Extension {
    const { handle } = f;
    const me = this.#deps.me;
    return [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      foldGutter(),
      highlightSelectionMatches(),
      autocompletion({ icons: false }),
      search({ top: true }),
      EditorView.lineWrapping,
      lineWrappingIndentation(),
      indentationMarkers(),
      indentUnit.of('    '),
      editorTheme(),
      jumpFlash(),
      // LaTeX sources are English text for screen readers (DESIGN §6.4).
      EditorView.contentAttributes.of({ lang: 'en', 'aria-label': `编辑 ${this.#pathOf(f.fileId) || '文件'}` }),
      this.#keymap.of(this.#keymapExtension(applied.keymap)),
      Prec.high(keymap.of(this.#keys())),
      keymap.of([...completionKeymap, ...searchKeymap, ...foldKeymap, ...undoKeymap, ...defaultKeymap]),
      // Escape ends following, after search / completion had their chance.
      Prec.low(keymap.of([{ key: 'Escape', run: () => this.follow.escape() }])),
      this.#lang.of(this.#langExtension(applied.kind)),
      // Before the generic context menu handler below: a right click on a misspelled word is the spell menu's.
      this.#spell.of(applied.spell ? this.#spellExtension() : []),
      completionKeysFacet.of({
        labels: () => [...this.#files.values()].filter(o => o !== f).flatMap(o => labelsIn(o.handle.text.toString())),
        bibKeys: () => [...this.#files.values()].filter(o => isBibPath(this.#pathOf(o.fileId))).flatMap(o => bibKeysIn(o.handle.text.toString())),
        texPaths: () => this.#opts.files.filter(x => isLatexPath(x.path)).map(x => x.path.replace(/\.tex$/i, '')),
      }),
      // Collaboration: sync and undo from y-codemirror.next; remote cursors are labtex's (presence/remote-cursors.ts).
      yCollab(handle.text, null, { undoManager: f.undoManager }),
      remoteCursors({ awareness: handle.awareness, text: handle.text, selfUserId: me.id }),
      // Read-only handles never record; switched on and off in place when the role changes.
      this.#record.of(this.#recordExtension(f, applied.readOnly)),
      this.#showRecent.of(applied.showRecent ? this.#showRecentExtension(f, applied.recentWindowMs) : []),
      // Read-only still lets the user select (to quote or comment, ARCH §8.5): only editing is refused.
      this.#readOnly.of(EditorState.readOnly.of(applied.readOnly)),
      EditorView.domEventHandlers({
        keydown: (event, view) => {
          this.writer.input();
          if (event.key !== 'Escape') this.follow.localInput();
          if (view.state.readOnly && isEditKey(event)) this.#deps.onReadOnlyInput?.();
          return false;
        },
        paste: (_event, view) => {
          if (view.state.readOnly) this.#deps.onReadOnlyInput?.();
          return false;
        },
        pointerdown: () => {
          this.writer.input();
          this.follow.localInput();
          return false;
        },
        wheel: () => {
          this.writer.input();
          this.follow.localInput();
          return false;
        },
        contextmenu: (event, view) => {
          const { from, to } = view.state.selection.main;
          if (!this.#deps.openContextMenu({ view, x: event.clientX, y: event.clientY, from, to })) return false;
          event.preventDefault();
          return true;
        },
      }),
      EditorView.updateListener.of(update => this.#onUpdate(f, update)),
      // Inside the measure loop a request made from a plugin's update is read in the same frame; from an update
      // listener it would cost one more measure.
      ViewPlugin.define(view => ({
        update: (u: ViewUpdate) => {
          if (u.docChanged || u.viewportChanged || u.geometryChanged) view.requestMeasure(this.#viewportRequest);
        },
      })),
      this.#registry.of(this.#registryExtensions(f)),
    ];
  }

  /** Editing shortcuts of DESIGN §6.3 that CodeMirror's default keymaps do not cover (or bind differently). */
  #keys(): KeyBinding[] {
    return [
      { key: 'Tab', run: indentOrInsert, shift: indentLess },
      { key: 'Mod-y', preventDefault: true, run: redo },
      { key: 'Mod-Shift-z', preventDefault: true, run: redo },
      { key: 'Mod-&', preventDefault: true, run: toggleLineComment },
      { key: 'Mod-?', preventDefault: true, run: toggleLineComment },
      { key: 'Ctrl-#', preventDefault: true, run: toggleLineComment },
      { key: 'Ctrl-u', preventDefault: true, run: changeCase(true) },
      { key: 'Ctrl-Shift-u', preventDefault: true, run: changeCase(false) },
      // Overleaf's Mod+D deletes the line (CodeMirror's default is "select next occurrence").
      { key: 'Mod-d', preventDefault: true, run: deleteLine },
      { key: 'Mod-Shift-d', preventDefault: true, run: duplicateSelection },
      { key: 'Ctrl-Alt-ArrowUp', preventDefault: true, run: addCursorVertically(false) },
      { key: 'Ctrl-Alt-ArrowDown', preventDefault: true, run: addCursorVertically(true) },
      { key: 'Cmd-Alt-ArrowUp', preventDefault: true, run: addCursorVertically(false) },
      { key: 'Cmd-Alt-ArrowDown', preventDefault: true, run: addCursorVertically(true) },
      { key: 'Alt-Space', preventDefault: true, run: startCompletion },
    ];
  }

  /**
   * EditorPrefs.keymap: Emacs bindings ahead of everything else; 'default' adds nothing. Any other value (an
   * option an older version offered, still in a profile snapshot) behaves like 'default'.
   */
  #keymapExtension(pref: EditorPrefs['keymap']): Extension {
    return pref === 'emacs' ? Prec.highest(keymap.of(emacsKeymap)) : [];
  }

  #langExtension(kind: FileKind): Extension {
    if (kind === 'tex') {
      return [
        latex(),
        outlineExtension(),
        Prec.high(keymap.of([
          { key: 'Mod-b', preventDefault: true, run: toggleCommand('\\textbf') },
          { key: 'Mod-i', preventDefault: true, run: toggleCommand('\\textit') },
        ])),
      ];
    }
    return kind === 'bib' ? bibtex() : [];
  }

  #spellExtension(): Extension {
    return spelling({ client: this.#deps.spellClient(), openMenu: this.#deps.openSpellMenu });
  }

  #showRecentExtension(f: OpenFile, windowMs: number): Extension {
    return showRecentEdits({ text: f.handle.text, recent: f.handle.recent, selfUserId: this.#deps.me.id, windowMs, colorOf: this.#deps.colorOf });
  }

  #recordExtension(f: OpenFile, readOnly: boolean): Extension {
    return readOnly ? [] : recordRecentEdits({ text: f.handle.text, recent: f.handle.recent, userId: this.#deps.me.id });
  }

  #contextOf(f: OpenFile): EditorExtContext {
    return { projectId: this.#deps.projectId, fileId: f.fileId, file: f.handle, role: this.#opts.role, bus: this.#deps.bus, collab: this.#deps.collab };
  }

  #registryExtensions(f: OpenFile): Extension {
    const ctx = this.#contextOf(f);
    return this.#opts.extensions.map(({ id, factory }) => {
      try {
        return factory(ctx);
      } catch (err) {
        console.error(`[editor] extension ${id} failed`, err);
        return [];
      }
    });
  }

  /**
   * Brings the compartments in line with the options and the handle's readOnly. A role change is applied in
   * place (ARCH §8.5): read-only, recording my insertions, and the registered extensions, whose factories get
   * the role in EditorExtContext (WP8's comment shortcut depends on it).
   */
  #reconfigure() {
    const f = this.#current;
    const have = this.#applied;
    if (!f || !have) return;
    const want = this.#wanted(f);
    const effects = [];
    if (want.readOnly !== have.readOnly) {
      effects.push(this.#readOnly.reconfigure(EditorState.readOnly.of(want.readOnly)));
      effects.push(this.#record.reconfigure(this.#recordExtension(f, want.readOnly)));
    }
    if (want.keymap !== have.keymap) effects.push(this.#keymap.reconfigure(this.#keymapExtension(want.keymap)));
    if (want.kind !== have.kind) effects.push(this.#lang.reconfigure(this.#langExtension(want.kind)));
    if (want.spell !== have.spell) effects.push(this.#spell.reconfigure(want.spell ? this.#spellExtension() : []));
    if (want.showRecent !== have.showRecent || want.recentWindowMs !== have.recentWindowMs) {
      effects.push(this.#showRecent.reconfigure(want.showRecent ? this.#showRecentExtension(f, want.recentWindowMs) : []));
    }
    if (want.extensions !== have.extensions || want.role !== have.role || want.readOnly !== have.readOnly) {
      effects.push(this.#registry.reconfigure(this.#registryExtensions(f)));
    }
    this.#applied = want;
    if (effects.length > 0) this.view.dispatch({ effects });
    if (want.kind !== have.kind) this.#publishOutline();
  }

  // ----- reporting: presence, bus, store ------------------------------------------------------------

  #onUpdate(f: OpenFile, update: ViewUpdate) {
    if (this.#current !== f || this.#destroyed) return;
    // My own edits (not those Yjs applies for others) hold back the PDF's swap animation (app/local-edits.ts).
    if (update.docChanged && update.transactions.some(tr => tr.docChanged && tr.annotation(ySyncAnnotation) === undefined)) noteLocalEdit();
    const before = update.startState.field(outlineField, false);
    const after = update.state.field(outlineField, false);
    // The file's first extraction is shown at once; later changes at most every OUTLINE_PUBLISH_MS.
    if (after !== before) this.#scheduleOutline(before?.status === 'pending' && after?.status !== 'pending' ? 0 : OUTLINE_PUBLISH_MS);
    if (update.selectionSet || update.docChanged) this.#report.schedule();
  }

  #reportCursor() {
    const f = this.#current;
    if (!f) return;
    const state = this.view.state;
    const head = state.selection.main.head;
    const line = state.doc.lineAt(head);
    const index = headingIndexAt(this.#outlineItems, line.number);
    const heading = index >= 0 ? this.#outlineItems[index]! : null;
    useEditorStore.getState().setCurrentHeading(index);
    this.writer.setSection(heading ? { number: heading.number, title: heading.title.slice(0, 200), level: heading.level, line: heading.line } : null);
    const text = f.handle.text;
    this.writer.setCursor(f.fileId, () => rel(text, Math.min(this.view.state.selection.main.head, text.length)), line.number);
    this.#deps.bus.emitCursor({ fileId: f.fileId, line: line.number, column: head - line.from, section: heading });
  }

  /** Reads the visible lines at the next measure (joining one CodeMirror has scheduled anyway). */
  #reportViewport() {
    if (this.#current && !this.#destroyed) this.view.requestMeasure(this.#viewportRequest);
  }

  /** First and last line on screen; heights as the follow controller applies them (scrollTop = block top). */
  #visibleLines(view: EditorView): { fromLine: number; toLine: number } | null {
    if (!this.#current) return null;
    const { scrollTop, clientHeight } = view.scrollDOM;
    const doc = view.state.doc;
    const top = view.lineBlockAtHeight(scrollTop);
    const bottom = view.lineBlockAtHeight(scrollTop + Math.max(clientHeight - 1, 0));
    return { fromLine: doc.lineAt(top.from).number, toLine: doc.lineAt(bottom.from).number };
  }

  #scheduleOutline(delay: number) {
    if (this.#outlineTimer !== null) {
      if (delay > 0) return;
      clearTimeout(this.#outlineTimer);
    }
    this.#outlineTimer = setTimeout(() => {
      this.#outlineTimer = null;
      if (!this.#destroyed) this.#publishOutline();
    }, delay);
  }

  /**
   * Puts the current file's outline into the store, when what the panel shows changed. Until the file's first
   * extraction (OUTLINE_DELAY_MS after it is shown) the outline it had the last time it was shown stands in,
   * or a pending one: never "no headings" with ⚠, which DESIGN §2.4 keeps for a parse that stopped short. A
   * file opened before the file list arrived (0 RTT) has no known type yet: pending as well, not "only .tex
   * files have an outline". The cursor's heading may have changed with it: reported after the frame, like a
   * cursor move. (Remote typing replaces the outline field ten times a second while the headings stay the
   * same; then nothing is reported.)
   */
  #publishOutline() {
    const f = this.#current;
    const value = f ? this.view.state.field(outlineField, false) : undefined;
    const pending = (file: OpenFile): OutlineSnapshot => ({ fileId: file.fileId, items: [], partial: false, pending: true });
    let snapshot: OutlineSnapshot | null;
    if (!f) snapshot = null;
    else if (!value) snapshot = this.#opts.files.length === 0 ? pending(f) : null;
    else if (value.status === 'pending') snapshot = f.outline ?? pending(f);
    else {
      const paths = new Set(this.#opts.files.map(x => x.path));
      const main = this.#opts.files.find(x => x.id === this.#opts.mainFileId);
      const mainDir = dirOf(main?.path ?? this.#pathOf(f.fileId));
      const items = toOutlineItems(value, arg => resolveIncludePath(arg, mainDir, paths));
      snapshot = { fileId: f.fileId, items: this.#numberInDocument(f, value, items, main?.path ?? null, mainDir, paths), partial: value.status === 'partial' };
    }
    this.#outlineItems = snapshot ? [...snapshot.items] : [];
    // Typing moves `from` offsets all the time; the panel only cares about what it shows.
    const key = snapshot ? outlineKey(snapshot) : 'none';
    if (key === this.#outlineKey) return;
    this.#outlineKey = key;
    useEditorStore.getState().setOutline(snapshot);
    if (f && snapshot && !snapshot.pending) f.outline = snapshot;
    this.#report.schedule();
  }

  /**
   * The outline's section numbers across the main file's include tree (shared/sections.ts numberInDocument): the counters
   * of everything included before this file carry over. Without a main file in the list (or before the
   * list arrived) the file's own numbering stands; a file the main file does not reach, or whose numbers
   * wait for another file's text, shows its headings unnumbered.
   */
  #numberInDocument(f: OpenFile, value: OutlineState, items: OutlineItem[], mainPath: string | null, mainDir: string, paths: ReadonlySet<string>): OutlineItem[] {
    const currentPath = this.#pathOf(f.fileId);
    if (!mainPath || !currentPath) return items;
    const current: DocToken[] = [];
    const appendixAt = value.appendix.at;
    let appendixDone = appendixAt === null;
    value.items.forEach((item, i) => {
      if (!appendixDone && item.from > appendixAt!) {
        current.push({ kind: 'appendix' });
        appendixDone = true;
      }
      if (item.kind === 'section') current.push({ kind: 'heading', level: item.level, starred: item.starred, ref: i });
      else if (item.kind === 'include' && items[i]!.includePath !== null) current.push({ kind: 'include', path: items[i]!.includePath! });
    });
    const resolve = (arg: string) => resolveIncludePath(arg, mainDir, paths);
    const byPath = new Map(this.#opts.files.map(x => [x.path, x] as const));
    const result = numberInDocument(mainPath, currentPath, current, path => {
      const entry = byPath.get(path);
      if (!entry || entry.kind !== 'text' || !isLatexPath(path)) return null;
      return this.#tokensOf(entry.id, mainDir, resolve);
    });
    return items.map((item, i) => {
      if (value.items[i]!.kind !== 'section') return item;
      const number = result instanceof Map ? (result.get(i) ?? null) : null;
      return number === item.number ? item : { ...item, number };
    });
  }

  /** Another file's tokens: from its live text when it is open here, else read from the server (cached). */
  #tokensOf(fileId: number, mainDir: string, resolve: (arg: string) => string): DocToken[] | undefined {
    const files = this.#opts.files;
    const open = this.#files.get(fileId);
    if (open) {
      const c = open.docTokens;
      if (c && c.files === files && c.mainDir === mainDir) return c.tokens;
      const tokens = textTokens(open.handle.text.toString(), resolve);
      open.docTokens = { files, mainDir, tokens };
      return tokens;
    }
    let r = this.#readTexts.get(fileId);
    const now = Date.now();
    if (!r || (!r.inFlight && now - r.at > INCLUDE_TEXT_TTL_MS)) {
      r = r ?? { text: null, at: 0, inFlight: false, tokens: null };
      this.#readTexts.set(fileId, r);
      this.#readText(fileId, r);
    }
    if (r.text === null) return undefined;
    const c = r.tokens;
    if (c && c.files === files && c.mainDir === mainDir) return c.tokens;
    const tokens = textTokens(r.text, resolve);
    r.tokens = { files, mainDir, tokens };
    return tokens;
  }

  #readText(fileId: number, r: ReadText) {
    r.inFlight = true;
    const done = (text: string | null) => {
      r.inFlight = false;
      r.at = Date.now();
      if (text !== null && text !== r.text) {
        r.text = text;
        r.tokens = null;
        if (!this.#destroyed) this.#scheduleOutline(0);
      }
    };
    // Unreadable (offline): an older text stays in use; without one the numbers wait (retried after the TTL).
    (this.#deps.fetchText ?? fetchRawText)(fileId).then(done, () => done(null));
  }

  #publishTabs() {
    useEditorStore.getState().setTabs([...this.#order], this.#current?.fileId ?? null);
  }

  #pathOf(fileId: number): string {
    return this.#opts.files.find(f => f.id === fileId)?.path ?? '';
  }

  /** The file list has arrived and this id is not a text file in it (deleted, or a folder now). */
  #isDead(fileId: number): boolean {
    return this.#opts.files.length > 0 && !this.#opts.files.some(f => f.id === fileId && f.kind === 'text');
  }

  #storage(): Pick<Storage, 'getItem' | 'setItem'> | null {
    if (this.#deps.storage !== undefined) return this.#deps.storage;
    try {
      return globalThis.localStorage ?? null;
    } catch {
      return null;
    }
  }
}
