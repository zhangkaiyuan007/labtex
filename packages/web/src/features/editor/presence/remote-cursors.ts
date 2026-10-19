// Remote carets and selections in the editor (ARCH §5.3 layer 1, §8.5; DESIGN §2.4 "远程光标").
//
// y-codemirror.next 0.3.6 draws remote carets as inline widgets whose `eq` compares only the colour, with no
// per-client identity in the DOM; it therefore cannot show a name tag for 3 s after that person moved, keep
// the tag of the person I follow, or draw a later joiner with the same colour dashed. So labtex passes
// `awareness = null` to yCollab (sync and undo only) and this module does what yRemoteSelections did:
//
// - writes my selection into the file awareness as `cursor: { anchor, head }` (RelPosJSON, the same field
//   and encoding yCollab uses), and clears it when the view goes away;
// - draws everyone else's selection in a layer under the text and their caret, flag and name tag in a layer
//   above it (like Overleaf's cursor-highlights.ts), so remote cursors never re-render text lines. The
//   elements keep y-codemirror's class names (cm-ySelection, cm-ySelectionCaret, cm-ySelectionCaretDot,
//   cm-ySelectionInfo) so DESIGN's styling contract still names them.
//
// Positions: a client's relative positions are resolved when its awareness cursor changes, then mapped
// through document changes (heads stick to the following character, like a RelPos with assoc 0). Other
// clients' cursors are not validated by the server: a malformed one counts as no cursor (relpos.ts).
//
// My own caret is written after the frame that shows the change (frame.ts), at most once per frame: building
// relative positions walks the Y.Text, and every awareness write is encoded and sent at once. Other people's
// edits that do not touch my selection leave its relative position unchanged, so they write nothing.

import { EditorSelection, StateEffect, StateField, type Extension } from '@codemirror/state';
import { EditorView, layer, RectangleMarker, ViewPlugin, type LayerMarker, type PluginValue, type ViewUpdate } from '@codemirror/view';
import type { AwarenessUser, RelPosJSON } from '@labtex/shared';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterFrameTask } from '../frame.ts';
import { cursorRelPos, resolveRelPos } from '../relpos.ts';

/** How long a name tag stays after its owner moved or typed (DESIGN §2.4). */
export const LABEL_VISIBLE_MS = 3000;
/** Height of a name tag (11/16 text + 2px padding): carets closer than this to the top show it below. */
const LABEL_ROOM_PX = 18;

export interface RemoteCursorsConfig {
  awareness: Awareness;
  text: Y.Text;
  /** My user id: my own other tabs are not drawn (like the presence badges). */
  selfUserId: number;
  now?: () => number;
}

/** Who I follow (their tag stays visible); set by the follow controller. */
export const setFollowedUser = StateEffect.define<number | null>();
const followedUserField = StateField.define<number | null>({
  create: () => null,
  update: (value, tr) => tr.effects.reduce((v, e) => (e.is(setFollowedUser) ? e.value : v), value),
});

/** Redraw request from the plugin itself (tags expiring, hover changes). */
const refresh = StateEffect.define<null>();

export interface RemoteCursor {
  clientId: number;
  user: AwarenessUser;
  tabId: string | null;
  anchor: number;
  head: number;
  /** When this cursor last moved (awareness change), for the 3 s tag. */
  movedAt: number;
}

interface Entry extends RemoteCursor {
  key: string;
  rel: { anchor: RelPosJSON; head: RelPosJSON } | null;
  resolved: boolean;
}

/** The live plugin of each view (one remoteCursors() per view). */
const instances = new WeakMap<EditorView, RemoteCursorsPlugin>();

class RemoteCursorsPlugin implements PluginValue {
  readonly entries = new Map<number, Entry>();
  hovered: number | null = null;
  /** Caret geometry of the last draw, in layer coordinates, for hover hit-testing. */
  carets: { clientId: number; left: number; top: number; height: number }[] = [];

  #view: EditorView;
  #conf: Required<RemoteCursorsConfig>;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #lastLocal = '';
  #destroyed = false;
  readonly #writeTask = afterFrameTask(() => {
    if (!this.#destroyed) this.#writeLocal(this.#view);
  });
  #onChange: (changes: { added: number[]; updated: number[]; removed: number[] }) => void;

  constructor(view: EditorView, conf: RemoteCursorsConfig) {
    this.#view = view;
    this.#conf = { now: Date.now, ...conf };
    this.#onChange = ({ added, updated, removed }) => {
      const self = this.#conf.awareness.clientID;
      const others = [...added, ...updated, ...removed].filter(id => id !== self);
      if (others.length === 0) return;
      // An exception here would escape Awareness.emit and keep the listeners after this one from running
      // (the follow controller's among them).
      try {
        if (this.#readStates(others)) this.#requestRedraw();
      } catch (err) {
        console.error('[editor] remote cursors: cannot read awareness states', err);
      }
    };
    instances.set(view, this);
    this.#readStates([...this.#conf.awareness.getStates().keys()]);
    this.#writeLocal(view);
    // Subscribed last: if anything above throws, CodeMirror drops the plugin and no listener is left behind.
    this.#conf.awareness.on('change', this.#onChange);
  }

  update(update: ViewUpdate) {
    if (update.docChanged) {
      for (const e of this.entries.values()) {
        if (e.resolved) {
          e.anchor = update.changes.mapPos(e.anchor, 1);
          e.head = update.changes.mapPos(e.head, 1);
        } else this.#resolveEntry(e);
      }
    }
    if (update.selectionSet || update.focusChanged || (update.docChanged && touchesSelection(update))) this.#writeTask.schedule();
  }

  destroy() {
    this.#destroyed = true;
    this.#writeTask.cancel();
    if (instances.get(this.#view) === this) instances.delete(this.#view);
    this.#conf.awareness.off('change', this.#onChange);
    if (this.#timer !== null) clearTimeout(this.#timer);
    // Leaving the file: others should not keep seeing my caret here.
    const local = this.#conf.awareness.getLocalState();
    if (local && local.cursor != null) this.#conf.awareness.setLocalStateField('cursor', null);
  }

  /** Cursors currently known (tests and the follow controller read them). */
  cursors(): RemoteCursor[] {
    return [...this.entries.values()].filter(e => e.resolved).map(({ clientId, user, tabId, anchor, head, movedAt }) => ({ clientId, user, tabId, anchor, head, movedAt }));
  }

  /** Whether a client's tag is visible now, and whether its caret is dashed. */
  appearance(e: RemoteCursor, followed: number | null, now: number): { label: boolean; dashed: boolean } {
    // Same colour as someone who was here first → dashed, tag always on (DESIGN §2.4).
    let dashed = false;
    for (const other of this.entries.values()) {
      if (other.clientId === e.clientId) break;   // Map order = first seen
      if (other.resolved && other.user.colorIndex === e.user.colorIndex && other.user.id !== e.user.id) {
        dashed = true;
        break;
      }
    }
    const label = dashed || followed === e.user.id || this.hovered === e.clientId || now - e.movedAt < LABEL_VISIBLE_MS;
    return { label, dashed };
  }

  setHovered(clientId: number | null) {
    if (clientId === this.hovered) return;
    this.hovered = clientId;
    this.#requestRedraw();
  }

  /** Reads the awareness states of `ids`; returns whether anything visible changed. */
  #readStates(ids: readonly number[]): boolean {
    const states = this.#conf.awareness.getStates();
    let changed = false;
    for (const id of ids) {
      if (id === this.#conf.awareness.clientID) continue;
      // `user` is the server's (ARCH §5.4); `tabId` and `cursor` are whatever the client sent.
      const st = states.get(id) as { user?: AwarenessUser; tabId?: unknown; cursor?: unknown } | undefined;
      const user = st?.user;
      if (!st || !user || user.id === this.#conf.selfUserId) {
        changed = this.entries.delete(id) || changed;
        continue;
      }
      const cursor = cursorRelPos(st.cursor);
      const tabId = typeof st.tabId === 'string' ? st.tabId : null;
      const key = JSON.stringify(cursor);
      const prev = this.entries.get(id);
      if (prev && prev.key === key && prev.user.colorIndex === user.colorIndex && prev.user.name === user.name) continue;
      const entry: Entry = prev ?? { clientId: id, user, tabId, anchor: 0, head: 0, movedAt: 0, key: '', rel: null, resolved: false };
      entry.user = user;
      entry.tabId = tabId;
      if (entry.key !== key) {
        entry.key = key;
        entry.rel = cursor;
        entry.movedAt = this.#conf.now();
        this.#resolveEntry(entry);
      }
      if (!prev) this.entries.set(id, entry);
      changed = true;
    }
    return changed;
  }

  #resolveEntry(e: Entry) {
    if (!e.rel) {
      e.resolved = false;
      return;
    }
    const anchor = resolveRelPos(e.rel.anchor, this.#conf.text);
    const head = resolveRelPos(e.rel.head, this.#conf.text);
    const length = this.#view.state.doc.length;
    // Not resolvable yet (the content it points at has not arrived): retried on the next document change.
    e.resolved = anchor !== null && head !== null && anchor <= length && head <= length;
    if (e.resolved) {
      e.anchor = anchor!;
      e.head = head!;
    }
  }

  #writeLocal(view: EditorView) {
    const { awareness, text } = this.#conf;
    if (!awareness.getLocalState()) return;
    // Like yCollab: only a focused editor reports its selection; a blurred one keeps the last one.
    if (!view.hasFocus) return;
    const sel = view.state.selection.main;
    const anchor = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, sel.anchor)) as RelPosJSON;
    const head = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, sel.head)) as RelPosJSON;
    const key = JSON.stringify([anchor, head]);
    if (key === this.#lastLocal) return;
    this.#lastLocal = key;
    awareness.setLocalStateField('cursor', { anchor, head });
  }

  /** Redraws now (in a separate transaction, never inside an update) and re-arms the tag timer. */
  #requestRedraw() {
    queueMicrotask(() => {
      if (!this.#destroyed) this.#view.dispatch({ effects: refresh.of(null) });
    });
  }

  /** Schedules a redraw when the next visible tag expires. */
  armTimer(now: number) {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    let next = Infinity;
    for (const e of this.entries.values()) {
      const expires = e.movedAt + LABEL_VISIBLE_MS;
      if (expires > now) next = Math.min(next, expires);
    }
    if (next !== Infinity) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.#requestRedraw();
      }, next - now + 5);
    }
  }

  get now(): number {
    return this.#conf.now();
  }
}

/** Whether a change touches my main selection (a remote insert at my caret moves it relative to the text). */
function touchesSelection(update: ViewUpdate): boolean {
  const { from, to } = update.startState.selection.main;
  return update.changes.touchesRange(from, to) !== false;
}

/** Layer coordinates of the editor's scroll container (CodeMirror's private getBase). */
function layerBase(view: EditorView): { left: number; top: number } {
  const rect = view.scrollDOM.getBoundingClientRect();
  const left = view.textDirection === 1 /* LTR */ ? rect.left : rect.right - view.scrollDOM.clientWidth * view.scaleX;
  return { left: left - view.scrollDOM.scrollLeft * view.scaleX, top: rect.top - view.scrollDOM.scrollTop * view.scaleY };
}

interface CaretSpec {
  clientId: number;
  left: number;
  top: number;
  height: number;
  colorIndex: number;
  name: string;
  /** Name tag shown (moved in the last 3 s, hovered, followed, or dashed). */
  label: boolean;
  /** Same colour as someone who joined this file earlier: dashed caret. */
  dashed: boolean;
  /** The person I follow. */
  followed: boolean;
}

class CaretMarker implements LayerMarker, CaretSpec {
  readonly clientId: number;
  readonly left: number;
  readonly top: number;
  readonly height: number;
  readonly colorIndex: number;
  readonly name: string;
  readonly label: boolean;
  readonly dashed: boolean;
  readonly followed: boolean;

  constructor(spec: CaretSpec) {
    this.clientId = spec.clientId;
    this.left = spec.left;
    this.top = spec.top;
    this.height = spec.height;
    this.colorIndex = spec.colorIndex;
    this.name = spec.name;
    this.label = spec.label;
    this.dashed = spec.dashed;
    this.followed = spec.followed;
  }

  eq(other: LayerMarker): boolean {
    return other instanceof CaretMarker && other.clientId === this.clientId && other.left === this.left && other.top === this.top
      && other.height === this.height && other.colorIndex === this.colorIndex && other.name === this.name && other.label === this.label
      && other.dashed === this.dashed && other.followed === this.followed;
  }

  draw(): HTMLElement {
    const caret = document.createElement('div');
    caret.className = 'cm-ySelectionCaret';
    const dot = document.createElement('div');
    dot.className = 'cm-ySelectionCaretDot';
    const info = document.createElement('div');
    info.className = 'cm-ySelectionInfo';
    caret.append(dot, info);
    this.#apply(caret);
    return caret;
  }

  update(dom: HTMLElement, prev: LayerMarker): boolean {
    if (!(prev instanceof CaretMarker) || prev.clientId !== this.clientId) return false;
    this.#apply(dom);
    return true;
  }

  #apply(caret: HTMLElement) {
    caret.style.left = `${this.left}px`;
    caret.style.top = `${this.top}px`;
    caret.style.height = `${this.height}px`;
    caret.dataset.ucolor = String(this.colorIndex);
    caret.dataset.client = String(this.clientId);
    caret.toggleAttribute('data-label', this.label);
    caret.toggleAttribute('data-dashed', this.dashed);
    caret.toggleAttribute('data-followed', this.followed);
    // No room for the tag above a caret on the first visual line: CSS puts it below.
    caret.toggleAttribute('data-below', this.top < LABEL_ROOM_PX);
    const info = caret.lastElementChild as HTMLElement;
    if (info.textContent !== this.name) info.textContent = this.name;
  }
}

const shouldRedraw = (u: ViewUpdate) =>
  u.docChanged || u.viewportChanged || u.transactions.some(tr => tr.effects.some(e => e.is(refresh) || e.is(setFollowedUser)));

/** Remote selections and carets for one file (one EditorView). */
export function remoteCursors(config: RemoteCursorsConfig): Extension {
  const plugin = ViewPlugin.define(view => new RemoteCursorsPlugin(view, config), {
    eventHandlers: {
      mousemove(event, view) {
        const self = view.plugin(plugin);
        // Nothing to hover: skip the layout read below on every mouse move.
        if (!self || (self.carets.length === 0 && self.hovered === null)) return;
        const base = layerBase(view);
        const x = event.clientX - base.left;
        const y = event.clientY - base.top;
        const hit = self.carets.find(c => Math.abs(x - c.left) <= 4 && y >= c.top - 6 && y <= c.top + c.height);
        self.setHovered(hit?.clientId ?? null);
      },
      mouseleave(_event, view) {
        view.plugin(plugin)?.setHovered(null);
      },
    },
  });

  const selectionLayer = layer({
    above: false,
    class: 'lt-remote-selections',
    update: shouldRedraw,
    markers(view) {
      const self = view.plugin(plugin);
      if (!self) return [];
      const out: LayerMarker[] = [];
      for (const c of self.cursors()) {
        if (c.anchor === c.head) continue;
        out.push(...RectangleMarker.forRange(view, `cm-ySelection lt-uc-${c.user.colorIndex}`, EditorSelection.range(c.anchor, c.head)));
      }
      return out;
    },
  });

  const caretLayer = layer({
    above: true,
    class: 'cm-ySelectionLayer',
    update: shouldRedraw,
    markers(view) {
      const self = view.plugin(plugin);
      if (!self) return [];
      const now = self.now;
      const followed = view.state.field(followedUserField);
      const out: CaretMarker[] = [];
      const carets: RemoteCursorsPlugin['carets'] = [];
      for (const c of self.cursors()) {
        const [rect] = RectangleMarker.forRange(view, '', EditorSelection.cursor(c.head, 1));
        if (!rect) continue;   // outside the rendered viewport
        const { label, dashed } = self.appearance(c, followed, now);
        out.push(new CaretMarker({
          clientId: c.clientId, left: rect.left, top: rect.top, height: rect.height,
          colorIndex: c.user.colorIndex, name: c.user.name, label, dashed, followed: followed === c.user.id,
        }));
        carets.push({ clientId: c.clientId, left: rect.left, top: rect.top, height: rect.height });
      }
      self.carets = carets;
      self.armTimer(now);
      return out;
    },
  });

  return [followedUserField, plugin, selectionLayer, caretLayer];
}

/** The remote cursors a view currently shows (for the follow controller and tests). */
export function remoteCursorsOf(view: EditorView): RemoteCursor[] {
  return instances.get(view)?.cursors() ?? [];
}

/** How each remote caret looks right now: name tag shown, dashed (tests; the caret layer draws the same). */
export function remoteCursorLooks(view: EditorView): { clientId: number; name: string; label: boolean; dashed: boolean }[] {
  const plugin = instances.get(view);
  if (!plugin) return [];
  const followed = view.state.field(followedUserField, false) ?? null;
  const now = plugin.now;
  return plugin.cursors().map(c => ({ clientId: c.clientId, name: c.user.name, ...plugin.appearance(c, followed, now) }));
}
