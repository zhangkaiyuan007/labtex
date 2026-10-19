// "添加批注" floating bar (DESIGN §2.5 加批注的浮层; ARCH §2.1 AddCommentTooltip): after a selection is
// made (120 ms after the mouse is released, --lt-delay-addcomment) a small bar appears at the selection's
// head — below it, or above it for a backwards selection; pinned to the editor's top-right corner (40 from
// the top) when the head has scrolled out of view. "Right" is the text's right edge (textRightEdge): with the
// review column on the right (labtex's layout, DESIGN §2.5) the bar stays left of it instead of covering the
// cards.
//
// The bar shows every selection action registered with registerEditorMenuItem (ARCH §8.4) whose `when`
// accepts the current role: WP8's 批注 first (DESIGN §2.5 order), then the others in registration order —
// WP2's 发到频道. Each button's data-testid is the item id, so the ids 'add-comment' and 'send-to-channel'
// are the §8.10 selectors.

import { getEditorMenuItems } from '../../../app/registry.ts';
import type { EditorMenuItem } from '../../../app/contracts.ts';
import { T } from '../../../app/testids.ts';
import { ViewPlugin, type EditorView, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { ArrowUpRight, MessageSquarePlus } from 'lucide-react';
import { createRoot, type Root } from 'react-dom/client';
import type { ViewBridge } from './bridge.ts';
import { draftField } from './state.ts';

/** Fallback for --lt-delay-addcomment when the stylesheet is not there (tests). */
const SHOW_DELAY_MS = 120;
/** Distance between the selection and the bar, and the pinned position's top (DESIGN §2.5). */
const GAP = 8;
const PINNED_TOP = 40;

const ICONS: Record<string, typeof MessageSquarePlus> = { [T.addComment]: MessageSquarePlus, [T.sendToChannel]: ArrowUpRight };

/**
 * The items in the bar's order: 批注 first, then the rest as registered. The features register on their
 * own schedule (each loads its chunk first), so the registry's order alone would vary from load to load.
 */
export function barItems(items: readonly EditorMenuItem[]): EditorMenuItem[] {
  return [...items.filter(i => i.id === T.addComment), ...items.filter(i => i.id !== T.addComment)];
}

function showDelay(): number {
  if (typeof getComputedStyle !== 'function') return SHOW_DELAY_MS;
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--lt-delay-addcomment').trim();
  const m = /^(\d+(?:\.\d+)?)ms$/.exec(raw);
  return m ? Number(m[1]) : SHOW_DELAY_MS;
}

function Bar({ items, onRun }: { items: readonly EditorMenuItem[]; onRun: (item: EditorMenuItem) => void }) {
  return (
    <>
      {items.map(item => {
        const Icon = ICONS[item.id];
        return (
          <button
            key={item.id}
            type="button"
            className="lt-addcomment-btn"
            data-testid={item.id}
            // Keep the editor's selection: the click must not move focus out of the text first.
            onMouseDown={e => e.preventDefault()}
            onClick={() => onRun(item)}
          >
            {Icon && <Icon size={16} aria-hidden />}
            {item.label}
          </button>
        );
      })}
    </>
  );
}

export class AddCommentTooltip implements PluginValue {
  readonly dom: HTMLDivElement;
  readonly #view: EditorView;
  readonly #bridge: ViewBridge;
  readonly #root: Root;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #pointerDown = false;
  #visible = false;
  #items: readonly EditorMenuItem[] = [];

  constructor(view: EditorView, bridge: ViewBridge) {
    this.#view = view;
    this.#bridge = bridge;
    this.dom = document.createElement('div');
    this.dom.className = 'lt-addcomment';
    this.dom.setAttribute('role', 'toolbar');
    this.dom.setAttribute('aria-label', '选区操作');
    this.dom.hidden = true;
    view.dom.appendChild(this.dom);
    this.#root = createRoot(this.dom);
    view.dom.addEventListener('pointerdown', this.#onPointerDown);
    document.addEventListener('pointerup', this.#onPointerUp, true);
    view.dom.addEventListener('keydown', this.#onKeyDown);
  }

  update(u: ViewUpdate): void {
    // A comment started some other way (Ctrl/⌘+Shift+C, the menu) takes over from the bar.
    if (u.state.field(draftField, false) && !u.startState.field(draftField, false)) {
      this.hide();
      return;
    }
    if (u.selectionSet || u.docChanged || u.focusChanged) this.#schedule();
    else if (this.#visible && (u.geometryChanged || u.viewportChanged)) this.#position();
  }

  destroy(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#view.dom.removeEventListener('pointerdown', this.#onPointerDown);
    document.removeEventListener('pointerup', this.#onPointerUp, true);
    this.#view.dom.removeEventListener('keydown', this.#onKeyDown);
    const root = this.#root;
    queueMicrotask(() => root.unmount());   // never unmount during a React render
    this.dom.remove();
  }

  get visible(): boolean {
    return this.#visible;
  }

  readonly #onPointerDown = (e: PointerEvent) => {
    if (this.dom.contains(e.target as Node)) return;
    this.#pointerDown = true;
    this.hide();
  };

  readonly #onPointerUp = () => {
    if (!this.#pointerDown) return;
    this.#pointerDown = false;
    this.#schedule();
  };

  readonly #onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this.#visible) this.hide();
  };

  #schedule(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const sel = this.#view.state.selection.main;
    // Focus moving from the text into the bar itself (keyboard users) keeps it.
    if (sel.empty || (!this.#view.hasFocus && !this.dom.contains(document.activeElement))) {
      this.hide();
      return;
    }
    if (this.#pointerDown) return;   // shown after the mouse is released
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.show();
    }, showDelay());
  }

  /** Shows the bar for the current selection (no-op without a selection or without applicable items). */
  show(): void {
    const sel = this.#view.state.selection.main;
    const role = this.#bridge.ctx.role;
    this.#items = sel.empty ? [] : barItems(getEditorMenuItems()).filter(i => i.when({ hasSelection: true, role }));
    if (this.#items.length === 0) {
      this.hide();
      return;
    }
    this.#root.render(<Bar items={this.#items} onRun={this.#run} />);
    this.dom.hidden = false;
    this.#visible = true;
    this.#position();
  }

  hide(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (!this.#visible && this.dom.hidden) return;
    this.#visible = false;
    this.dom.hidden = true;
  }

  readonly #run = (item: EditorMenuItem) => {
    const { from, to } = this.#view.state.selection.main;
    this.hide();
    item.run({ ...this.#bridge.ctx, view: this.#view, from, to });
  };

  #position(): void {
    const view = this.#view;
    view.requestMeasure({
      key: this,
      read: () => {
        const sel = view.state.selection.main;
        const backwards = sel.head < sel.anchor;
        const coords = view.coordsAtPos(sel.head, backwards ? 1 : -1);
        const outer = view.dom.getBoundingClientRect();
        const scroller = view.scrollDOM.getBoundingClientRect();
        const bar = this.dom.getBoundingClientRect();
        // The bar never covers the review column (or another feature's margin strip), pinned or not.
        const textRight = textRightEdge(view) - outer.left;
        return { coords, outer, scroller, bar, backwards, textRight };
      },
      write: ({ coords, outer, scroller, bar, backwards, textRight }) => {
        const inView = coords !== null && coords.bottom > scroller.top && coords.top < scroller.bottom;
        let left: number;
        let top: number;
        if (!inView) {
          left = textRight - bar.width - GAP;
          top = PINNED_TOP;
        } else {
          left = coords.left - outer.left;
          top = backwards ? coords.top - outer.top - bar.height - GAP : coords.bottom - outer.top + GAP;
        }
        left = Math.max(GAP, Math.min(left, textRight - bar.width - GAP));
        this.dom.style.left = `${Math.round(left)}px`;
        this.dom.style.top = `${Math.round(Math.max(0, top))}px`;
        if (inView) delete this.dom.dataset.pinned;
        else this.dom.dataset.pinned = '';
      },
    });
  }
}

/**
 * The right edge of the text, in viewport x: the left of the first element that takes room right of the
 * content in the scroller — the review column (open or strip), or another feature's margin strip such as
 * WP2's "来自频道" markers — and never past the scroller's visible width (its scrollbar excluded).
 */
export function textRightEdge(view: EditorView): number {
  let edge = view.scrollDOM.getBoundingClientRect().left + view.scrollDOM.clientWidth;
  const contentLeft = view.contentDOM.getBoundingClientRect().left;
  for (const el of view.scrollDOM.children) {
    if (el === view.contentDOM || !(el instanceof HTMLElement)) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.left <= contentLeft) continue;   // empty hosts; the gutters left of the text
    const position = getComputedStyle(el).position;
    if (position === 'absolute' || position === 'fixed') continue;   // CodeMirror's selection and cursor layers
    edge = Math.min(edge, r.left);
  }
  return edge;
}

export function addCommentTooltip(bridge: ViewBridge) {
  return ViewPlugin.define(view => new AddCommentTooltip(view, bridge));
}
