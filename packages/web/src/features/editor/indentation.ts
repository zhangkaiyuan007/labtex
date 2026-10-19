// Soft-wrapped lines keep their indentation, and indentation levels show as thin guides (DESIGN §2.4
// "软换行、悬挂缩进、缩进参考线照搬 [OL §5.1]").
//
// lineWrappingIndentation is ported from Overleaf
// services/web/frontend/js/features/source-editor/extensions/line-wrapping-indentation.ts
// (https://github.com/overleaf/overleaf, commit e039ad2), AGPL-3.0. Changes: no visual-editor switch
// (labtex has only the source editor); the first measurement is requested when the plugin starts (one view
// shows many files, each a new state); a deferred update is dropped once the plugin is gone; a zero
// character width (no layout) means no indentation; decorations are only touched on document changes.
//
// indentationMarkers is labtex's own: Overleaf uses @replit/codemirror-indentation-markers, which is not a
// labtex dependency (ARCH §1.4). It draws what Overleaf configures that package to draw (hideFirstIndent:
// no guide in the first column; no active-block highlight): one 1px guide at every indent level inside a
// line's leading whitespace, as background layers of the line, for the visible lines only. A blank line
// takes the smaller indentation of its non-blank neighbours, so guides run through blank lines in a block.

import { getIndentUnit } from '@codemirror/language';
import { StateEffect, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';

// ---------------------------------------------------------------------------------------------------
// Hanging indentation of wrapped lines (Overleaf)
// ---------------------------------------------------------------------------------------------------

const MAX_INDENT_FRACTION = 0.9;

const setMaxIndentEffect = StateEffect.define<number>();

/** CodeMirror's own left padding of `.cm-line`, which the indentation is added to. */
const LINE_PADDING_PX = 6;

/**
 * Calculates the indentation needed for each line based on the spaces and tabs at the start of the line.
 * Decorates each line with a `style` attribute, to ensure that wrapped lines share the same indentation.
 *
 * NOTE: performance increases linearly with document size, but decorating only the viewport causes
 * unacceptable layout shifts when scrolling.
 */
export function lineWrappingIndentation(): Extension {
  // store the current maxIndent, based on the clientWidth
  return StateField.define<number>({
    create() {
      return 0;
    },
    update(value, tr) {
      for (const effect of tr.effects) {
        if (effect.is(setMaxIndentEffect)) value = effect.value;
      }
      return value;
    },
    provide(field) {
      return [
        // calculate the max indent when the geometry changes
        ViewPlugin.define(view => {
          let destroyed = false;
          const measure = {
            key: 'line-wrapping-indentation-max-indent',
            read(v: EditorView) {
              const width = v.defaultCharacterWidth;
              return width > 0 ? (v.contentDOM.clientWidth / width) * MAX_INDENT_FRACTION : 0;
            },
            write(value: number, v: EditorView) {
              const stateValue = v.state.field(field, false);
              if (stateValue !== undefined && stateValue !== value) {
                setTimeout(() => {
                  // The plugin goes away with its state: the view shows another file now, or is gone.
                  if (!destroyed) v.dispatch({ effects: setMaxIndentEffect.of(value) });
                });
              }
            },
          };
          view.requestMeasure(measure);
          return {
            update(update: ViewUpdate) {
              if (update.geometryChanged) view.requestMeasure(measure);
            },
            destroy() {
              destroyed = true;
            },
          };
        }),

        // rebuild the decorations when needed
        ViewPlugin.define<{ decorations: DecorationSet; update(update: ViewUpdate): void }>(
          view => {
            let previousMaxIndent = 0;
            const value = {
              decorations: buildDecorations(view.state, view.state.field(field)),
              update(update: ViewUpdate) {
                const maxIndent = update.state.field(field);
                if (maxIndent !== previousMaxIndent) {
                  value.decorations = buildDecorations(update.state, maxIndent);
                } else if (update.docChanged) {
                  value.decorations = updateDecorations(value.decorations, update, maxIndent);
                }
                previousMaxIndent = maxIndent;
              },
            };
            return value;
          },
          { decorations: value => value.decorations },
        ),
      ];
    },
  });
}

export function buildDecorations(state: EditorState, maxIndent: number): DecorationSet {
  const { doc, tabSize } = state;
  const decorations: Range<Decoration>[] = [];
  let from = 0;
  for (const line of doc.iterLines()) {
    const indent = calculateIndent(line, tabSize, maxIndent);
    if (indent) decorations.push(lineIndentDecoration(indent).range(from));
    from += line.length + 1;
  }
  return Decoration.set(decorations);
}

export function updateDecorations(decorations: DecorationSet, update: ViewUpdate, maxIndent: number): DecorationSet {
  const add: Range<Decoration>[] = [];
  const { doc: startDoc } = update.startState;
  const { doc, tabSize } = update.state;
  const changedLinesFrom = new Set<number>();
  let filterFrom = doc.length;
  let filterTo = 0;

  update.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    // remove changed lines
    const fromALineNumber = startDoc.lineAt(fromA).number;
    const toALineNumber = startDoc.lineAt(toA).number;
    for (let lineNumber = fromALineNumber; lineNumber <= toALineNumber; lineNumber++) {
      const line = startDoc.line(lineNumber);
      changedLinesFrom.add(line.from);
      filterFrom = Math.min(line.from, filterFrom);
      filterTo = Math.max(line.from, filterTo);
    }
    // add changed lines
    const fromBLineNumber = doc.lineAt(fromB).number;
    const toBLineNumber = doc.lineAt(toB).number;
    for (let lineNumber = fromBLineNumber; lineNumber <= toBLineNumber; lineNumber++) {
      const line = doc.line(lineNumber);
      const indent = calculateIndent(line.text, tabSize, maxIndent);
      if (indent) add.push(lineIndentDecoration(indent).range(line.from));
    }
  });

  return decorations
    .update({ filter: from => !changedLinesFrom.has(from), filterFrom, filterTo })
    .map(update.changes)
    .update({ add, sort: true });
}

const lineIndentDecoration = (indent: number) =>
  Decoration.line({
    attributes: {
      // `text-indent: ${indent}ch hanging` would be ideal, when browsers support it
      style: `text-indent: -${indent}ch; padding-left: calc(${indent}ch + ${LINE_PADDING_PX}px)`,
    },
  });

/** Width in columns of the whitespace at the start of a line (tabs to the next tab stop), capped. */
export function calculateIndent(line: string, tabSize: number, maxIndent = Infinity): number {
  let indent = 0;
  for (const char of line) {
    if (char === ' ') indent++;
    else if (char === '\t') indent += tabSize - (indent % tabSize);
    else break;
  }
  return Math.min(indent, maxIndent);
}

// ---------------------------------------------------------------------------------------------------
// Indentation guides (labtex)
// ---------------------------------------------------------------------------------------------------

/** How far a blank line looks for a non-blank neighbour (beyond it, the blank line gets no guides). */
const BLANK_SEARCH_LINES = 200;

const GUIDE = 'linear-gradient(var(--lt-border-subtle), var(--lt-border-subtle))';

/** Columns where a line with `indent` columns of leading whitespace shows guides: unit, 2·unit, … < indent. */
export function guideColumns(indent: number, unit: number): number[] {
  const out: number[] = [];
  if (unit <= 0) return out;
  for (let col = unit; col < indent; col += unit) out.push(col);
  return out;
}

const guideDecorations = new Map<string, Decoration>();

function guideDecoration(columns: readonly number[]): Decoration {
  const key = columns.join(',');
  let deco = guideDecorations.get(key);
  if (!deco) {
    deco = Decoration.line({
      class: 'lt-indent-guides',
      attributes: {
        style: `background-image: ${columns.map(() => GUIDE).join(', ')}; ` +
          `background-position: ${columns.map(c => `calc(${c}ch + ${LINE_PADDING_PX}px) 0`).join(', ')}`,
      },
    });
    guideDecorations.set(key, deco);
  }
  return deco;
}

const isBlank = (text: string) => /^\s*$/.test(text);

/** The indentation a line's guides follow: its own, or for a blank line the smaller one of its neighbours. */
function effectiveIndent(state: EditorState, lineNumber: number): number {
  const { doc, tabSize } = state;
  const text = doc.line(lineNumber).text;
  if (!isBlank(text)) return calculateIndent(text, tabSize);
  const neighbour = (step: 1 | -1): number => {
    for (let n = lineNumber + step, i = 0; n >= 1 && n <= doc.lines && i < BLANK_SEARCH_LINES; n += step, i++) {
      const t = doc.line(n).text;
      if (!isBlank(t)) return calculateIndent(t, tabSize);
    }
    return 0;
  };
  return Math.min(neighbour(-1), neighbour(1));
}

function buildGuides(view: EditorView): DecorationSet {
  const { state } = view;
  const unit = getIndentUnit(state);
  const ranges: Range<Decoration>[] = [];
  for (const { from, to } of view.visibleRanges) {
    for (let n = state.doc.lineAt(from).number, last = state.doc.lineAt(to).number; n <= last; n++) {
      const columns = guideColumns(effectiveIndent(state, n), unit);
      if (columns.length > 0) ranges.push(guideDecoration(columns).range(state.doc.line(n).from));
    }
  }
  return Decoration.set(ranges, true);
}

/** Thin guides at the indent levels of the visible lines (not in the first column). */
export function indentationMarkers(): Extension {
  return [
    ViewPlugin.define(
      view => ({
        decorations: buildGuides(view),
        update(update: ViewUpdate) {
          if (update.docChanged || update.viewportChanged) this.decorations = buildGuides(update.view);
        },
      }),
      { decorations: v => v.decorations },
    ),
    EditorView.baseTheme({
      '.lt-indent-guides': { backgroundSize: '1px 100%', backgroundRepeat: 'no-repeat' },
    }),
  ];
}
