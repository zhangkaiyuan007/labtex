// "别人最近插入的文字淡色底" (ARCH §5.3, DESIGN §2.4 / §3.4) for one file.
//
// recordRecentEdits: an editor's own input bursts become RecentEdit entries of Y.Array('recent') — `from`
// with assoc 0 and `to` with assoc −1, so text typed right before or after stays outside. When the array
// grows beyond RECENT_MAX the client deletes its own oldest entries. The undo manager only tracks
// 'content', so these writes are never undone.
//
// showRecentEdits: marks the entries of other people that are younger than the window (PublicSettings
// editor.recentEditWindowMin) in their colour, at the opacity tier of their age (1 → .66 → .33, DESIGN §2.4).
// Entries are resolved once when they appear and then mapped through document changes; the decorations are
// rebuilt only when the array changes or an entry crosses a tier boundary. Any client that can write the
// file writes the array, so entries are checked before use: a malformed one is skipped (relpos.ts).

import { StateEffect, type Extension, type Range } from '@codemirror/state';
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type PluginValue, type ViewUpdate } from '@codemirror/view';
import type { ColorIndex, RecentEdit, RelPosJSON } from '@labtex/shared';
import { ySyncAnnotation } from 'y-codemirror.next';
import * as Y from 'yjs';
import { resolveRelPos } from '../relpos.ts';
import { BurstRecorder, nextTierChange, recentTier, type Burst } from './bursts.ts';

/** Clients trim their own oldest entries beyond this many (ARCH §5.3). */
export const RECENT_MAX = 500;
/** Transaction origin of writes to Y.Array('recent'). */
export const RECENT_ORIGIN = 'lt-recent';

const relJSON = (text: Y.Text, index: number, assoc: number) =>
  Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, index, assoc)) as RelPosJSON;

/** Appends a burst to the array and trims my oldest entries when it overflows. */
export function appendRecentEdit(recent: Y.Array<RecentEdit>, text: Y.Text, userId: number, burst: { from: number; to: number; lastAt: number }) {
  const doc = recent.doc;
  const write = () => {
    recent.push([{ u: userId, from: relJSON(text, burst.from, 0), to: relJSON(text, burst.to, -1), at: burst.lastAt }]);
    let excess = recent.length - RECENT_MAX;
    // Array order is insertion order, so my first entries are my oldest.
    for (let i = 0; excess > 0 && i < recent.length; ) {
      if ((recent.get(i) as RecentEdit | null)?.u === userId) {
        recent.delete(i, 1);
        excess--;
      } else i++;
    }
  };
  if (doc) doc.transact(write, RECENT_ORIGIN);
  else write();
}

export interface RecordRecentEditsConfig {
  text: Y.Text;
  recent: Y.Array<RecentEdit>;
  userId: number;
  now?: () => number;
}

/** Records my input bursts (only installed for roles that can write). */
export function recordRecentEdits(config: RecordRecentEditsConfig): Extension {
  const now = config.now ?? Date.now;
  return ViewPlugin.define(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const recorder = new BurstRecorder((b: Burst) => appendRecentEdit(config.recent, config.text, config.userId, b));
    const arm = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const at = recorder.tick(now());
      if (at !== null) timer = setTimeout(arm, Math.max(at - now(), 0));
    };
    const plugin: PluginValue = {
      update(update: ViewUpdate) {
        for (const tr of update.transactions) {
          if (tr.docChanged) {
            // Changes from Yjs (other people, and undo / redo through the Y.UndoManager) only move the burst;
            // everything else that edits here is mine: typing, paste, completions, formatting commands.
            if (tr.annotation(ySyncAnnotation) !== undefined) recorder.remote(tr.changes);
            else recorder.local(tr.changes, now());
          } else if (tr.selection) {
            recorder.cursor(tr.selection.main.head, now());
          }
        }
        if (update.docChanged || update.selectionSet) arm();
      },
      destroy() {
        if (timer !== null) clearTimeout(timer);
        recorder.flush();
      },
    };
    return plugin;
  });
}

// ---------------------------------------------------------------------------------------------------
// Showing other people's recent insertions
// ---------------------------------------------------------------------------------------------------

export interface ShowRecentEditsConfig {
  text: Y.Text;
  recent: Y.Array<RecentEdit>;
  selfUserId: number;
  /** editor.recentEditWindowMin in milliseconds. */
  windowMs: number;
  /** The colour of a user (from the session's users map); null → not drawn. */
  colorOf: (userId: number) => ColorIndex | null;
  now?: () => number;
}

const recentChanged = StateEffect.define<null>();

interface Cached { u: number; at: number; from: number; to: number }

function entryKey(e: RecentEdit): string {
  return `${e.u}|${e.at}|${JSON.stringify(e.from)}|${JSON.stringify(e.to)}`;
}

/** Cheap shape check of an array element; the positions are validated when resolved (new entries only). */
const looksLikeEntry = (e: unknown): e is RecentEdit =>
  typeof e === 'object' && e !== null && typeof (e as RecentEdit).u === 'number' && typeof (e as RecentEdit).at === 'number';

class ShowRecentEdits implements PluginValue {
  decorations: DecorationSet = Decoration.none;
  #cache = new Map<string, Cached>();
  #conf: Required<ShowRecentEditsConfig>;
  #view: EditorView;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #observer: () => void;
  #destroyed = false;

  constructor(view: EditorView, conf: ShowRecentEditsConfig) {
    this.#view = view;
    this.#conf = { now: Date.now, ...conf };
    this.#observer = () => {
      // The array may change inside a CodeMirror update (my own flush): redraw from a microtask.
      queueMicrotask(() => {
        if (this.#destroyed) return;
        this.#sync();
        this.#view.dispatch({ effects: recentChanged.of(null) });
      });
    };
    conf.recent.observe(this.#observer);
    this.#sync();
    this.decorations = this.#build();
  }

  update(update: ViewUpdate) {
    if (update.docChanged) {
      for (const c of this.#cache.values()) {
        c.from = update.changes.mapPos(c.from, 1);
        c.to = update.changes.mapPos(c.to, -1);
      }
      this.decorations = this.decorations.map(update.changes);
    }
    if (update.transactions.some(tr => tr.effects.some(e => e.is(recentChanged)))) this.decorations = this.#build();
  }

  destroy() {
    this.#destroyed = true;
    this.#conf.recent.unobserve(this.#observer);
    if (this.#timer !== null) clearTimeout(this.#timer);
  }

  /** Brings the cache in line with the array: new entries are resolved, vanished ones dropped. */
  #sync() {
    const { recent, selfUserId, text } = this.#conf;
    const doc = text.doc;
    const seen = new Set<string>();
    const now = this.#conf.now();
    for (const e of recent.toArray() as unknown[]) {
      if (!looksLikeEntry(e) || e.u === selfUserId || now - e.at >= this.#conf.windowMs) continue;
      const key = entryKey(e);
      seen.add(key);
      if (this.#cache.has(key) || !doc) continue;
      const from = resolveRelPos(e.from, text);
      const to = resolveRelPos(e.to, text);
      if (from === null || to === null) continue;
      this.#cache.set(key, { u: e.u, at: e.at, from, to });
    }
    for (const key of this.#cache.keys()) if (!seen.has(key)) this.#cache.delete(key);
  }

  #build(): DecorationSet {
    const now = this.#conf.now();
    const length = this.#view.state.doc.length;
    const ranges: Range<Decoration>[] = [];
    let next = Infinity;
    for (const [key, c] of this.#cache) {
      const tier = recentTier(now - c.at, this.#conf.windowMs);
      if (tier === null) {
        this.#cache.delete(key);
        continue;
      }
      const change = nextTierChange(c.at, now, this.#conf.windowMs);
      if (change !== null) next = Math.min(next, change);
      const color = this.#conf.colorOf(c.u);
      if (color === null || c.to <= c.from || c.to > length) continue;
      ranges.push(Decoration.mark({ class: 'lt-recent', attributes: { 'data-ucolor': String(color), 'data-tier': String(tier) } }).range(c.from, c.to));
    }
    this.#arm(next, now);
    return Decoration.set(ranges, true);
  }

  #arm(at: number, now: number) {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    if (at === Infinity) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (!this.#destroyed) this.#view.dispatch({ effects: recentChanged.of(null) });
    }, Math.max(at - now, 0) + 5);
  }
}

/** Marks other people's recent insertions. Leave it out entirely when EditorPrefs.showRecentEdits is false. */
export function showRecentEdits(config: ShowRecentEditsConfig): Extension {
  return ViewPlugin.define(view => new ShowRecentEdits(view, config), { decorations: v => v.decorations });
}
