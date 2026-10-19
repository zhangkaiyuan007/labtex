// The outline as a CodeMirror StateField (ARCH §8.5), plus the conversion to the contract's OutlineItem
// with section numbers (shared/sections.ts numberSections, the same algorithm as the history snapshots;
// where `\appendix` takes effect is found by the same rules too, appendix.ts).
//
// Unlike Overleaf's projection field, the field itself never parses: a transaction only maps the known
// items through its changes and widens a "dirty" range. A view plugin re-extracts the dirty range a
// moment later, outside the keystroke (local or remote), and stores the result with an effect. Typing
// therefore never waits for the parser; the outline lags the text by at most OUTLINE_DELAY_MS.

import { StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state';
import { ViewPlugin, type EditorView, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { numberSections } from '@labtex/shared';
import type { OutlineItem } from '../../../app/contracts.ts';
import { mapAppendix, refreshAppendix, UNSCANNED, type AppendixState } from './appendix.ts';
import { mapItem, updateProjection, type FlatOutlineItem, type ProjectionResult } from './extract.ts';

/** How long after a change the outline is brought up to date. */
export const OUTLINE_DELAY_MS = 100;
/** Parse budget of the first extraction and of later incremental ones (Overleaf's values). */
const FIRST_BUDGET_MS = 500;
const INCREMENTAL_BUDGET_MS = 20;

export interface OutlineState extends ProjectionResult {
  /** Range of the current document that changed since the last extraction, or null when up to date. */
  dirty: { from: number; to: number } | null;
  /** Where `\appendix` takes effect (headings after `appendix.at` get letters). */
  appendix: AppendixState;
}

const setOutline = StateEffect.define<OutlineState>();

export const outlineField = StateField.define<OutlineState>({
  create: state => ({ items: [], status: 'pending', dirty: { from: 0, to: state.doc.length }, appendix: UNSCANNED }),
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setOutline)) value = effect.value;
    if (!tr.docChanged) return value;
    let from = Number.MAX_SAFE_INTEGER;
    let to = -1;
    tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
      from = Math.min(from, fromB);
      to = Math.max(to, toB);
    });
    if (value.dirty) {
      from = Math.min(from, tr.changes.mapPos(value.dirty.from, -1));
      to = Math.max(to, tr.changes.mapPos(value.dirty.to, 1));
    }
    return {
      items: value.items.map(item => mapItem(item, tr)),
      status: value.status,
      dirty: { from, to },
      appendix: mapAppendix(value.appendix, tr),
    };
  },
});

/** Brings the field up to date synchronously (the scheduler's step; tests call it directly). */
export function refreshOutline(state: EditorState): OutlineState {
  const value = state.field(outlineField);
  if (!value.dirty && value.status === 'complete') return value;
  const dirty = value.dirty ?? { from: 0, to: state.doc.length };
  const budget = value.status === 'pending' ? FIRST_BUDGET_MS : INCREMENTAL_BUDGET_MS;
  const result = updateProjection(state, dirty.from, Math.min(dirty.to, state.doc.length), value, budget);
  // Every change since the last refresh lies in `dirty`, unless this is the first one.
  const appendix = refreshAppendix(value.appendix, state.doc, value.status === 'pending' ? null : Math.min(dirty.from, state.doc.length));
  return { ...result, dirty: result.status === 'complete' ? null : dirty, appendix };
}

class OutlineScheduler implements PluginValue {
  #timer: ReturnType<typeof setTimeout> | null = null;
  #view: EditorView;

  constructor(view: EditorView) {
    this.#view = view;
    this.#schedule();
  }

  update(update: ViewUpdate) {
    const value = update.state.field(outlineField);
    if (value.dirty || value.status !== 'complete') this.#schedule();
  }

  destroy() {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #schedule() {
    if (this.#timer !== null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      const next = refreshOutline(this.#view.state);
      if (next !== this.#view.state.field(outlineField)) this.#view.dispatch({ effects: setOutline.of(next) });
    }, OUTLINE_DELAY_MS);
  }
}

/** The outline field and its scheduler (LaTeX files only). */
export function outlineExtension(): Extension {
  return [outlineField, ViewPlugin.fromClass(OutlineScheduler)];
}

// ---------------------------------------------------------------------------------------------------
// Contract items
// ---------------------------------------------------------------------------------------------------

// resolveIncludePath moved to shared/sections.ts (the server's comment digests resolve includes the same way).
export { resolveIncludePath } from '@labtex/shared';

/** The directory part of a project path ('' for top-level files). */
export function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/**
 * Flat outline → the contract's OutlineItem list: headings numbered with shared numberSections (starred
 * ones and frames unnumbered; headings after \appendix lettered), include lines with their resolved path.
 */
export function toOutlineItems(state: Pick<OutlineState, 'items' | 'appendix'>, includePath: (arg: string) => string): OutlineItem[] {
  const headings = state.items.filter(i => i.kind === 'section');
  const appendixAt = state.appendix.at;
  const numbered = numberSections(headings.map(h => ({
    level: h.level,
    starred: h.starred,
    appendix: appendixAt !== null && h.from > appendixAt,
  })));
  const numbers = new Map<FlatOutlineItem, string | null>(headings.map((h, i) => [h, numbered[i]!.number]));
  return state.items.map(item => ({
    title: item.title,
    number: numbers.get(item) ?? null,
    level: item.level,
    line: item.line,
    from: item.from,
    includePath: item.kind === 'include' && item.includeArg !== null ? includePath(item.includeArg) : null,
  }));
}

/** Index of the heading (not include line) in effect at `line`, by binary search; -1 before the first. */
export function headingIndexAt(items: readonly OutlineItem[], line: number): number {
  let lo = 0;
  let hi = items.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid]!.line <= line) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  // Include lines are not sections: step back to the heading before them.
  while (found >= 0 && items[found]!.includePath !== null) found--;
  return found;
}
