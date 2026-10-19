// Spell checking in the editor (ARCH §8.5, DESIGN §2.4 拼写检查): the visible lines are checked 300 ms
// after the text or the viewport changed — but no later than SPELL_MAX_WAIT_MS after the first change, so
// collaborators typing without a 300 ms pause cannot hold the check off; misspelled words get a wavy
// `--lt-spell` underline. Right click
// on such a word, or the menu key / Shift+F10 with the cursor in it, opens the suggestion menu (rendered by
// EditorPane). Squiggles appear only after the worker has its dictionary (the first check waits for it).
//
// Remote typing never blocks a result: the changes made while the worker was busy are tracked, the found
// words are mapped through them, and words those changes touched are left for the next round.

import { syntaxTreeAvailable } from '@codemirror/language';
import { ChangeSet, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, keymap, ViewPlugin, type DecorationSet, type PluginValue, type ViewUpdate } from '@codemirror/view';
import type { SpellClient } from './client.ts';
import { wordsInRange, type SpellWord } from './words.ts';

export const SPELL_DEBOUNCE_MS = 300;
/** A check waits at most this long after the first change it is for, however busy the document is. */
export const SPELL_MAX_WAIT_MS = 1000;

export interface SpellMenuRequest { view: EditorView; word: SpellWord; x: number; y: number }

export interface SpellingConfig {
  client: SpellClient;
  openMenu: (req: SpellMenuRequest) => void;
}

const misspelledMark = Decoration.mark({ class: 'lt-spell-error' });

/** Replace the misspellings in [from, to] (the range that was checked) with `words`. */
const setMisspellings = StateEffect.define<{ from: number; to: number; words: { from: number; to: number }[] }>();
/** Forget every misspelling (a word was learnt; the next round redraws). */
const clearMisspellings = StateEffect.define<null>();

export const misspellingsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    if (tr.docChanged) {
      deco = deco.map(tr.changes);
      // A word being edited loses its squiggle until it is checked again.
      tr.changes.iterChangedRanges((_fA, _tA, fromB, toB) => {
        deco = deco.update({ filterFrom: fromB, filterTo: toB, filter: (from, to) => to < fromB || from > toB });
      });
    }
    for (const e of tr.effects) {
      if (e.is(clearMisspellings)) deco = Decoration.none;
      else if (e.is(setMisspellings)) {
        const { from, to, words } = e.value;
        deco = deco.update({
          filterFrom: from,
          filterTo: to,
          filter: (f, t) => t < from || f > to,
          add: words.map(w => misspelledMark.range(w.from, w.to)),
          sort: true,
        });
      }
    }
    return deco;
  },
  provide: f => EditorView.decorations.from(f),
});

/** The misspelled word at `pos`, if any. */
export function misspellingAt(view: EditorView, pos: number): SpellWord | null {
  let found: SpellWord | null = null;
  view.state.field(misspellingsField, false)?.between(pos, pos, (from, to) => {
    found = { from, to, text: view.state.sliceDoc(from, to) };
    return false;
  });
  return found;
}

class SpellChecker implements PluginValue {
  #view: EditorView;
  #client: SpellClient;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** When the oldest change still waiting for a check arrived (null: none waiting). */
  #waitingSince: number | null = null;
  /** Changes since the running check started (null: no check running). */
  #since: ChangeSet | null = null;
  #rerun = false;
  #destroyed = false;
  #unsubscribe: () => void;

  constructor(view: EditorView, client: SpellClient) {
    this.#view = view;
    this.#client = client;
    this.#unsubscribe = client.onChange(() => {
      // Accepted words changed (learnt / ignored): recheck what is visible from scratch.
      queueMicrotask(() => {
        if (this.#destroyed) return;
        this.#view.dispatch({ effects: clearMisspellings.of(null) });
        this.#schedule(0);
      });
    });
    this.#schedule(0);
  }

  update(update: ViewUpdate) {
    if (update.docChanged && this.#since) this.#since = this.#since.compose(update.changes);
    if (update.docChanged || update.viewportChanged) this.#schedule(SPELL_DEBOUNCE_MS);
  }

  destroy() {
    this.#destroyed = true;
    this.#unsubscribe();
    if (this.#timer !== null) clearTimeout(this.#timer);
  }

  /** Debounces by `delay`, without pushing the check past SPELL_MAX_WAIT_MS since the first waiting change. */
  #schedule(delay: number) {
    const now = Date.now();
    this.#waitingSince ??= now;
    const wait = Math.max(0, Math.min(delay, this.#waitingSince + SPELL_MAX_WAIT_MS - now));
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#waitingSince = null;
      void this.#run();
    }, wait);
  }

  async #run() {
    if (this.#destroyed) return;
    if (this.#since) {
      // A check is in flight; run again when it is done.
      this.#rerun = true;
      return;
    }
    const view = this.#view;
    const state = view.state;
    const ranges = view.visibleRanges.map(r => ({ from: state.doc.lineAt(r.from).from, to: state.doc.lineAt(r.to).to }));
    if (ranges.length === 0) return;
    if (!syntaxTreeAvailable(state, ranges.at(-1)!.to)) {
      // Wait for the parser to reach the viewport (it works in the background).
      this.#schedule(SPELL_DEBOUNCE_MS);
      return;
    }
    const perRange = ranges.map(r => ({ ...r, words: wordsInRange(state, r.from, r.to) }));
    this.#since = ChangeSet.empty(state.doc.length);
    let misspelled: Set<string>;
    try {
      misspelled = await this.#client.check(perRange.flatMap(r => r.words.map(w => w.text)));
    } catch (err) {
      this.#since = null;
      console.warn('[spelling] check failed', err);
      return;
    }
    const since = this.#since;
    this.#since = null;
    if (this.#destroyed) return;
    const effects = perRange.map(r => ({
      from: since.mapPos(r.from, -1),
      to: since.mapPos(r.to, 1),
      words: r.words
        .filter(w => misspelled.has(w.text) && !since.touchesRange(w.from, w.to))
        .map(w => ({ from: since.mapPos(w.from, 1), to: since.mapPos(w.to, -1) })),
    }));
    view.dispatch({ effects: effects.map(e => setMisspellings.of(e)) });
    if (this.#rerun) {
      this.#rerun = false;
      this.#schedule(0);
    }
  }
}

/** Spell checking for a LaTeX file. Leave it out when spelling is off (personal or project setting). */
export function spelling(config: SpellingConfig): Extension {
  let keyboardMenu = false;
  const openAtCursor = (view: EditorView): boolean => {
    const head = view.state.selection.main.head;
    const word = misspellingAt(view, head) ?? (head > 0 ? misspellingAt(view, head - 1) : null);
    if (!word) return false;
    // The word may be scrolled out of view (no coordinates): the menu then opens at the editor's corner.
    const at = view.coordsAtPos(word.from) ?? view.contentDOM.getBoundingClientRect();
    config.openMenu({ view, word, x: at.left, y: at.bottom });
    return true;
  };
  return [
    misspellingsField,
    ViewPlugin.define(view => new SpellChecker(view, config.client)),
    keymap.of([{ key: 'Shift-F10', run: openAtCursor }]),
    EditorView.domEventHandlers({
      keydown(event) {
        if (event.key === 'ContextMenu') keyboardMenu = true;
        return false;
      },
      contextmenu(event, view) {
        const fromKeyboard = keyboardMenu;
        keyboardMenu = false;
        if (fromKeyboard) {
          if (!openAtCursor(view)) return false;
          event.preventDefault();
          return true;
        }
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        const word = pos === null ? null : misspellingAt(view, pos);
        if (!word) return false;
        event.preventDefault();
        config.openMenu({ view, word, x: event.clientX, y: event.clientY });
        return true;
      },
    }),
  ];
}

/** Replaces a misspelled word with a suggestion, if the word is still where the menu found it. */
export function replaceWord(view: EditorView, word: SpellWord, replacement: string): boolean {
  if (view.state.sliceDoc(word.from, word.to) !== word.text || view.state.readOnly) return false;
  view.dispatch({ changes: { from: word.from, to: word.to, insert: replacement }, userEvent: 'input.spell' });
  return true;
}

export type { SpellWord };
