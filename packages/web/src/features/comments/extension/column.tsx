// The review column's mount point (ARCH §8.2, §8.7; DESIGN §2.5 布局): a host element appended to the
// editor's scrollDOM — next to the content, so it scrolls with the text, as Overleaf's ReviewPanelContainer
// portals into view.scrollDOM — with a React root of its own rendering <ReviewColumn>. The extension runs
// outside the workspace's React tree, so the root brings the app's QueryClient with it; everything else
// the column needs (session store, comments store, toasts, dialogs) is module state or portals to <body>.
//
// The plugin also keeps the host as tall as the document, and `--lt-half-leading` on the editor element
// (view.dom: CodeMirror rewrites the content element's style attribute, not this one's): the comment
// highlight pads its marks by half the leading so the colour fills the whole line height (DESIGN §2.5).
//
// When the host's width changes (the panel opens or closes, the strip appears), the text column changes
// width inside an unchanged scroller, and soft-wrapped lines re-wrap. CodeMirror re-measures line heights
// only when the scroller's width or the content's height changed (a short file's content is held at the
// scroller's height), so its height map — line numbers, clicks, the lint gutter — would stay on the old
// wrapping. requestMeasure() alone does not re-measure content either: the host flips a measure compartment
// between two empty themes, a theme change being what makes CodeMirror measure the content again.

import { QueryClientProvider } from '@tanstack/react-query';
import { Compartment, type EditorState, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { createRoot, type Root } from 'react-dom/client';
import { queryClient } from '../../../app/query.ts';
import { ReviewColumn } from '../components/ReviewColumn.tsx';
import type { DraftRange } from '../local-types.ts';
import { useComments } from '../store.ts';
import type { ViewBridge } from './bridge.ts';
import { cursorThreadId, draftField, focusField, threadRangesField } from './state.ts';

export const HALF_LEADING_PROPERTY = '--lt-half-leading';

/** Flipped between two distinct empty themes to make CodeMirror measure the text again (see the header). */
export const remeasure = new Compartment();
const THEME_A = EditorView.theme({});
const THEME_B = EditorView.theme({});

export class ReviewColumnHost implements PluginValue {
  readonly host: HTMLDivElement;
  readonly #view: EditorView;
  readonly #bridge: ViewBridge;
  readonly #root: Root;
  readonly #resize: ResizeObserver | null;
  #width = -1;
  #flip = false;

  constructor(view: EditorView, bridge: ViewBridge) {
    this.#view = view;
    this.#bridge = bridge;
    bridge.view = view;
    this.host = document.createElement('div');
    this.host.className = 'lt-review-host';
    this.host.dataset.state = 'hidden';
    view.scrollDOM.appendChild(this.host);
    this.#root = createRoot(this.host);
    this.#root.render(
      <QueryClientProvider client={queryClient}>
        <ReviewColumn bridge={bridge} host={this.host} />
      </QueryClientProvider>,
    );
    this.#measure();
    // Resize observations come after layout and outside CodeMirror's update cycle, so dispatching is safe.
    this.#resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      const width = entries.at(-1)?.contentRect.width ?? this.host.offsetWidth;
      if (width === this.#width) return;
      const first = this.#width < 0;
      this.#width = width;
      if (!first) this.remeasureText();
    });
    this.#resize?.observe(this.host);
  }

  /** Makes CodeMirror measure line heights again (the text column changed width; see the header). */
  remeasureText(): void {
    if (this.#view.state.field(threadRangesField, false) === undefined) return;   // destroyed state
    this.#flip = !this.#flip;
    this.#view.dispatch({ effects: remeasure.reconfigure(this.#flip ? THEME_B : THEME_A) });
  }

  update(u: ViewUpdate): void {
    // The pick ended in this editor (the user moved the cursor): the workspace-wide selection follows.
    const picked = u.startState.field(focusField).selected;
    if (picked !== null && u.state.field(focusField).selected === null && useComments.getState().selectedThreadId === picked) {
      useComments.getState().select(null);
    }
    // Render only when what the column shows changed; a keystroke that just moves anchors re-places the
    // cards (debounced, in the measure cycle) without a React render on the typing path.
    if (columnKey(u.state) !== columnKey(u.startState)) this.#bridge.notify();
    else if (u.docChanged || u.geometryChanged) this.#bridge.relayout();
    if (u.geometryChanged) this.#measure();
  }

  destroy(): void {
    this.#resize?.disconnect();
    if (this.#bridge.view === this.#view) this.#bridge.view = null;
    const root = this.#root;
    // Never unmount synchronously: the view may be destroyed during a React render (EditorPane unmount).
    queueMicrotask(() => root.unmount());
    this.host.remove();
  }

  /** The half leading of the text and the document height, in CodeMirror's measure cycle. */
  #measure(): void {
    const view = this.#view;
    view.requestMeasure({
      key: this,
      read: () => {
        const fontSize = Number.parseFloat(getComputedStyle(view.contentDOM).fontSize);
        return {
          half: Number.isFinite(fontSize) ? Math.max(0, (view.defaultLineHeight - fontSize) / 2) : null,
          height: view.contentHeight,
        };
      },
      write: ({ half, height }) => {
        if (half !== null) {
          const value = `${Math.round(half * 100) / 100}px`;
          if (view.dom.style.getPropertyValue(HALF_LEADING_PROPERTY) !== value) view.dom.style.setProperty(HALF_LEADING_PROPERTY, value);
        }
        // The scroller's flex line is only as tall as the editor: the column takes the document's height
        // itself, so its background and sticky header run the whole length of the text.
        const minHeight = `${Math.ceil(height)}px`;
        if (this.host.style.minHeight !== minHeight) this.host.style.minHeight = minHeight;
      },
    });
  }
}

const draftKey = (d: DraftRange | null) => (d ? (d.collapsed ? 'collapsed' : 'draft') : '');

/**
 * Everything of the editor state the column renders: the placed threads in order, the locally detached
 * ones, whether there is a draft (and whether its text is gone), and which card is active (selected, or
 * holding the cursor). Positions are not part of it — they are read when the cards are placed.
 */
export function columnKey(state: EditorState): string {
  const { ranges, detached } = state.field(threadRangesField);
  const focus = state.field(focusField);
  return `${ranges.map(r => r.id).join(',')}|${[...detached].sort((a, b) => a - b).join(',')}|${draftKey(state.field(draftField))}|${focus.selected}|${cursorThreadId(state)}`;
}

export function reviewColumn(bridge: ViewBridge): Extension {
  return [remeasure.of(THEME_A), ViewPlugin.define(view => new ReviewColumnHost(view, bridge))];
}
