// Compile errors and warnings in the editor (ARCH §8.6; DESIGN §2.6 "编辑器里的标注", after Overleaf's
// extensions/annotations.ts [OL §2.4]): the latest build's log entries for this file become markers in a
// gutter left of the line numbers (an error is a filled circle, a warning a triangle); only errors tint
// their line (--lt-error-line), nothing is underlined (wavy lines belong to the spell checker), and the
// messages show when hovering a marker, never over the text.
//
// Overleaf draws these with @codemirror/lint. labtex does not: the editor does not use that package, and
// the CodeMirror code the PDF feature runs has to be code the editor's chunks already contain
// (docs/contract-changes.md "2026-10-18 · PDF chunk budget"). Everything here is @codemirror/view's gutter,
// decorations and tooltips, which is what lintGutter itself is made of.
//
// The diagnostics come from the log of the latest build, fetched when it has errors or warnings
// (logs/log-data.ts). They are placed by line when they arrive; after that the markers map through edits
// (CodeMirror's gutter-marker mapping keeps them on line starts and drops one whose line is joined to the
// previous one), so they stay on their lines while the author fixes things.
//
// CodeMirror comes in as an argument (cm.ts): this module is part of the PDF chunk, which must not
// contain any of it.

import type { EditorState, Extension, RangeSet as RangeSetType } from '@codemirror/state';
import type { DecorationSet, EditorView as EditorViewType, GutterMarker as GutterMarkerType, PluginValue, Tooltip } from '@codemirror/view';
import type { LogEntry, ParsedLog } from '@labtex/shared';
import type { EditorExtContext, EditorExtensionFactory } from '../../../app/contracts.ts';
import { subscribeLatestLog } from '../logs/log-data.ts';
import type { CmCore } from './cm.ts';

export type DiagnosticSeverity = 'error' | 'warning';

/** One compile error or warning of this file, on a line of the document. */
export interface CompileDiagnostic {
  /** Start of the line it is on. */
  readonly from: number;
  readonly severity: DiagnosticSeverity;
  readonly source: 'LaTeX' | 'BibTeX';
  readonly message: string;
}

/** The diagnostics of one file from a parsed log; lines past the end land on the last line. */
export function diagnosticsFor(state: EditorState, entries: readonly LogEntry[], fileId: number): CompileDiagnostic[] {
  const out: CompileDiagnostic[] = [];
  for (const e of entries) {
    if (e.fileId !== fileId || e.line === null || (e.level !== 'error' && e.level !== 'warning')) continue;
    out.push({
      from: state.doc.line(Math.min(Math.max(1, e.line), state.doc.lines)).from,
      severity: e.level,
      source: e.source === 'bibtex' || e.source === 'biber' ? 'BibTeX' : 'LaTeX',
      message: e.message,
    });
  }
  return out;
}

/** The hover zone around a marker, in px, inside which its messages stay open (as in @codemirror/lint). */
const HOVER_MARGIN = 10;

/** The list of messages a hovered marker shows. */
function messagesDom(diagnostics: readonly CompileDiagnostic[]): HTMLElement {
  const list = document.createElement('ul');
  list.className = 'lt-pdf-diagnostics';
  for (const d of diagnostics) {
    const item = document.createElement('li');
    item.className = `lt-pdf-diagnostic lt-pdf-diagnostic-${d.severity}`;
    const text = document.createElement('span');
    text.textContent = d.message;
    const source = document.createElement('div');
    source.className = 'lt-pdf-diagnostic-source';
    source.textContent = d.source;
    item.append(text, source);
    list.append(item);
  }
  return list;
}

/** The factory of the compile-lint extension, built on the editor's CodeMirror (once, at load). */
export function compileLint(cm: CmCore): EditorExtensionFactory {
  const { Prec, RangeSet, StateEffect, StateField, Decoration, EditorView, GutterMarker, ViewPlugin, gutter, showTooltip } = cm;

  /** The marker of one line: the worst severity on it, and every message. */
  class LineMarker extends GutterMarker {
    readonly diagnostics: readonly CompileDiagnostic[];
    readonly severity: DiagnosticSeverity;
    constructor(diagnostics: readonly CompileDiagnostic[]) {
      super();
      this.diagnostics = diagnostics;
      this.severity = diagnostics.some(d => d.severity === 'error') ? 'error' : 'warning';
    }
    override eq(other: GutterMarkerType): boolean {
      // An unchanged marker keeps its element (and the open messages) when the next build reports it again.
      return other instanceof LineMarker && other.diagnostics.length === this.diagnostics.length &&
        other.diagnostics.every((d, i) => d.severity === this.diagnostics[i]!.severity && d.message === this.diagnostics[i]!.message && d.source === this.diagnostics[i]!.source);
    }
    override toDOM(view: EditorViewType): Node {
      const dom = document.createElement('div');
      dom.className = `lt-pdf-marker lt-pdf-marker-${this.severity}`;
      dom.addEventListener('mouseover', () => view.plugin(hover)?.enter(dom, this.diagnostics));
      return dom;
    }
  }

  function markerSet(diagnostics: readonly CompileDiagnostic[]): RangeSetType<LineMarker> {
    const byLine = new Map<number, CompileDiagnostic[]>();
    for (const d of diagnostics) {
      const list = byLine.get(d.from);
      if (list) list.push(d);
      else byLine.set(d.from, [d]);
    }
    return RangeSet.of([...byLine].map(([from, list]) => new LineMarker(list).range(from)), true);
  }

  const setDiagnostics = StateEffect.define<readonly CompileDiagnostic[]>();
  const markers = StateField.define<RangeSetType<LineMarker>>({
    create: () => RangeSet.empty,
    update(set, tr) {
      let next = set.map(tr.changes);
      for (const e of tr.effects) if (e.is(setDiagnostics)) next = markerSet(e.value);
      return next;
    },
  });

  const errorLine = Decoration.line({ class: 'lt-pdf-error-line' });
  const errorLines = EditorView.decorations.compute([markers], (state): DecorationSet => {
    const ranges = [];
    for (let it = state.field(markers).iter(); it.value; it.next()) if (it.value.severity === 'error') ranges.push(errorLine.range(it.from));
    return Decoration.set(ranges);
  });

  // The messages of the hovered marker. Hidden on any edit or new set of markers: the element it is
  // anchored to may have been redrawn.
  const setTooltip = StateEffect.define<Tooltip | null>();
  const tooltip = StateField.define<Tooltip | null>({
    create: () => null,
    update(tip, tr) {
      for (const e of tr.effects) if (e.is(setTooltip)) return e.value;
      return tip && (tr.docChanged || tr.effects.some(e => e.is(setDiagnostics))) ? null : tip;
    },
    provide: f => showTooltip.from(f),
  });

  /** One editor's hovered marker: opens its messages, and closes them once the pointer has left both. */
  class MarkerHover implements PluginValue {
    readonly #view: EditorViewType;
    #marker: HTMLElement | null = null;
    constructor(view: EditorViewType) {
      this.#view = view;
    }
    enter(marker: HTMLElement, diagnostics: readonly CompileDiagnostic[]): void {
      const view = this.#view;
      if (marker === this.#marker && view.state.field(tooltip)) return;
      this.#marker = marker;
      const rect = marker.getBoundingClientRect();
      view.dispatch({
        effects: setTooltip.of({
          pos: view.lineBlockAtHeight((rect.top + rect.bottom) / 2 - view.documentTop).from,
          create: () => ({ dom: messagesDom(diagnostics), getCoords: () => marker.getBoundingClientRect() }),
        }),
      });
      window.addEventListener('mousemove', this.#track);   // the same listener twice is one listener
    }
    readonly #track = (e: MouseEvent): void => {
      const marker = this.#marker;
      if (marker?.isConnected) {
        const r = marker.getBoundingClientRect();
        const near = e.clientX > r.left - HOVER_MARGIN && e.clientX < r.right + HOVER_MARGIN &&
          e.clientY > r.top - HOVER_MARGIN && e.clientY < r.bottom + HOVER_MARGIN;
        if (near) return;
      }
      if (e.target instanceof Element && e.target.closest('.lt-pdf-diagnostics')) return;
      this.#stop();
      if (this.#view.state.field(tooltip)) this.#view.dispatch({ effects: setTooltip.of(null) });
    };
    #stop(): void {
      window.removeEventListener('mousemove', this.#track);
      this.#marker = null;
    }
    destroy(): void {
      this.#stop();
    }
  }
  const hover = ViewPlugin.define(view => new MarkerHover(view));

  const markerGutter = gutter({ class: 'lt-pdf-gutter', markers: view => view.state.field(markers) });

  const theme = EditorView.baseTheme({
    '.lt-pdf-error-line': { backgroundColor: 'var(--lt-error-line)' },
    '.lt-pdf-gutter': { width: '16px' },
    '.lt-pdf-gutter .cm-gutterElement': { display: 'flex', justifyContent: 'center', alignItems: 'flex-start' },
    // Centred on the first visual line of the line block (a LaTeX paragraph is often one long wrapped line).
    '.lt-pdf-marker': { width: '8px', height: '8px', marginTop: 'calc((1lh - 8px) / 2)' },
    '.lt-pdf-marker-error': { borderRadius: '50%', backgroundColor: 'var(--lt-danger-fill)' },
    '.lt-pdf-marker-warning': { clipPath: 'polygon(50% 0, 100% 100%, 0 100%)', backgroundColor: 'var(--lt-warning-fill)', width: '9px' },
    '.cm-tooltip.lt-pdf-diagnostics': { margin: '0', padding: '0', listStyle: 'none', maxWidth: '320px', overflow: 'hidden' },
    '.lt-pdf-diagnostic': {
      padding: 'var(--lt-space-1) var(--lt-space-2)', borderLeft: '3px solid transparent', whiteSpace: 'pre-wrap',
      fontFamily: 'var(--lt-font-ui)', fontSize: 'var(--lt-fs-xs)', lineHeight: 'var(--lt-lh-xs)',
    },
    '.lt-pdf-diagnostic-error': { borderLeftColor: 'var(--lt-danger-fill)' },
    '.lt-pdf-diagnostic-warning': { borderLeftColor: 'var(--lt-warning-fill)' },
    '.lt-pdf-diagnostic-source': { fontSize: 'var(--lt-fs-2xs)', lineHeight: 'var(--lt-lh-2xs)', color: 'var(--lt-text-3)' },
  });

  return (ctx: EditorExtContext): Extension => {
    const feed = ViewPlugin.define(view => {
      let alive = true;
      const apply = (log: ParsedLog | null) => {
        // Never dispatch from inside an update (the first call comes from the plugin's construction).
        queueMicrotask(() => {
          if (alive) view.dispatch({ effects: setDiagnostics.of(log ? diagnosticsFor(view.state, log.entries, ctx.fileId) : []) });
        });
      };
      const unsubscribe = subscribeLatestLog(ctx.projectId, (_build, log) => apply(log));
      return {
        destroy() {
          alive = false;
          unsubscribe();
        },
      };
    });
    // The highest precedence puts the gutter first, left of the line numbers.
    return [Prec.highest(markerGutter), markers, errorLines, tooltip, hover, theme, feed];
  };
}
