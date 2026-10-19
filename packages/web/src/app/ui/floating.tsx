// Floating layers: portal, positioning (@floating-ui/react-dom), the stack that decides which open layer
// an Escape or an outside click belongs to, and the mount/exit-animation lifecycle.

import {
  autoUpdate,
  flip,
  offset,
  shift,
  size,
  useFloating,
  type Placement,
  type VirtualElement,
} from '@floating-ui/react-dom';
import {
  createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { focusableIn, readTimeToken } from './internal.ts';

export type { Placement, VirtualElement };

/**
 * Where floating layers render. null = document.body. A Dialog provides its root element: z-index only
 * orders siblings, so a menu or popover opened inside a dialog has to live inside the dialog's stacking
 * context (after its panel) to appear above it — portaled to body, `--lt-z-popover` (1000) would sit
 * under `--lt-z-modal` (3000). The dialog root has no transform, so `position: fixed` stays viewport-based.
 */
export const LayerContainerContext = createContext<HTMLElement | null>(null);

/**
 * Renders children outside any overflow:hidden ancestor: into the nearest layer container (an open
 * dialog), else document.body. `toBody` skips the container (the app-wide toast region).
 */
export function Portal({ children, toBody = false }: { children: ReactNode; toBody?: boolean }) {
  const container = useContext(LayerContainerContext);
  if (typeof document === 'undefined') return null;
  return createPortal(children, (!toBody && container) || document.body);
}

// ---------------------------------------------------------------------------------------------------
// Layer stack
// ---------------------------------------------------------------------------------------------------

interface Layer {
  /** Elements that count as "inside" (the floating element and its trigger). */
  elements: () => (Element | null | undefined)[];
  onEscape?: () => void;
  onOutside?: () => void;
  /** A modal layer (Dialog) stops outside clicks from reaching the layers below it. */
  modal?: boolean;
}

const stack: Layer[] = [];

function onKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  for (let i = stack.length - 1; i >= 0; i--) {
    const l = stack[i]!;
    if (!l.onEscape) continue;
    e.preventDefault();
    e.stopPropagation();   // one Escape closes one layer, and the editor below does not see it
    l.onEscape();
    return;
  }
}

function onPointerDown(e: PointerEvent) {
  const target = e.target;
  if (!(target instanceof Node)) return;
  // Walk from the top layer down: a click inside a layer leaves it and everything below alone; a click
  // outside closes it and continues, until a modal layer (its own scrim handles clicks) stops the walk.
  for (let i = stack.length - 1; i >= 0; i--) {
    const l = stack[i]!;
    if (l.elements().some(el => el?.contains(target))) return;
    if (l.modal) return;
    l.onOutside?.();
  }
}

function push(layer: Layer): () => void {
  if (stack.length === 0) {
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
  }
  stack.push(layer);
  return () => {
    const i = stack.indexOf(layer);
    if (i !== -1) stack.splice(i, 1);
    if (stack.length === 0) {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    }
  };
}

/** Registers an open layer while `active`; the callbacks may change between renders. */
export function useLayer(active: boolean, layer: Layer): void {
  const latest = useRef(layer);
  latest.current = layer;
  useEffect(() => {
    if (!active) return;
    return push({
      elements: () => latest.current.elements(),
      onEscape: () => latest.current.onEscape?.(),
      onOutside: () => latest.current.onOutside?.(),
      modal: latest.current.modal,
    });
  }, [active]);
}

/** Number of open layers (tests, diagnostics). */
export function openLayerCount(): number {
  return stack.length;
}

/**
 * Whether `node` is inside a layer opened on top of the one that holds `owner` (e.g. a menu opened
 * from inside a popover). Layers below — the dialog the popover sits in — do not count.
 */
export function isInsideLayerAbove(owner: Element | null, node: Node | null): boolean {
  if (!owner || !node) return false;
  let i = stack.length - 1;
  while (i >= 0 && !stack[i]!.elements().some(el => el?.contains(owner))) i--;
  for (let j = i + 1; j < stack.length; j++) {
    if (stack[j]!.elements().some(el => el?.contains(node))) return true;
  }
  return false;
}

/**
 * Keyboard and focus rules for a non-modal floating panel (Popover, HoverCard), which is portaled away
 * from its trigger: in the tab order it behaves as if it came right after the trigger.
 * - Tab past the last focusable element: focus goes back to the trigger and the browser's own Tab moves
 *   on from there, to whatever follows the trigger; the panel closes.
 * - Shift+Tab before the first one (or from the panel itself): focus lands on the trigger; the panel closes.
 * - Focus moving somewhere outside both panel and trigger (a click elsewhere, a screen reader jump)
 *   closes it too, unless it moved into another open layer (a menu opened from inside the panel).
 */
export function panelFocusHandlers(p: {
  panel: RefObject<HTMLElement | null>;
  /** Where focus returns: the trigger, or whatever had focus when a controlled panel opened. */
  returnTo: () => HTMLElement | null;
  close: () => void;
}): { onKeyDown: (e: ReactKeyboardEvent) => void; onBlur: (e: { relatedTarget: EventTarget | null }) => void } {
  return {
    onKeyDown: e => {
      const panel = p.panel.current;
      if (e.key !== 'Tab' || e.defaultPrevented || !panel) return;
      const items = focusableIn(panel);
      const active = document.activeElement;
      const atEnd = e.shiftKey
        ? items.length === 0 || active === items[0] || active === panel
        : items.length === 0 || active === items.at(-1);
      if (!atEnd) return;
      const back = p.returnTo();
      if (e.shiftKey) e.preventDefault();       // Shift+Tab stops on the trigger itself
      back?.focus();                             // Tab continues from the trigger with the default action
      p.close();
    },
    onBlur: e => {
      const next = e.relatedTarget;
      if (!(next instanceof Node)) return;       // window blur, or focus going nowhere: not a decision
      const panel = p.panel.current;
      if (panel?.contains(next) || p.returnTo()?.contains(next) || isInsideLayerAbove(panel, next)) return;
      p.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Positioning
// ---------------------------------------------------------------------------------------------------

export interface FloatingOptions {
  open: boolean;
  placement: Placement;
  /** Gap between anchor and floating element in px (DESIGN gives it per component). */
  offset?: number;
  /** Position against this instead of the trigger element (context menus, editor selections). */
  anchor?: Element | VirtualElement | null;
  /** Cap the floating element's height to the space available (menus, popovers). */
  fitHeight?: boolean;
}

export interface FloatingPosition {
  floatingStyles: CSSProperties;
  /** Final placement after flipping. */
  placement: Placement;
  /** Ref callback for the trigger element (reference for positioning unless `anchor` is given). */
  setTrigger: (el: HTMLElement | null) => void;
  /** Ref callback for the floating element. */
  setFloating: (el: HTMLElement | null) => void;
  trigger: RefObject<HTMLElement | null>;
  floating: RefObject<HTMLElement | null>;
}

export function useFloatingPosition({ open, placement, offset: gap = 4, anchor, fitHeight = false }: FloatingOptions): FloatingPosition {
  const f = useFloating({
    open,
    placement,
    strategy: 'fixed',
    // top/left instead of a transform, so enter animations may use `transform` freely.
    transform: false,
    middleware: [
      offset(gap),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      ...(fitHeight
        ? [size({
            padding: 8,
            apply({ availableHeight, elements }) {
              elements.floating.style.maxHeight = `${Math.max(120, Math.floor(availableHeight))}px`;
            },
          })]
        : []),
    ],
    whileElementsMounted: autoUpdate,
  });
  const { setReference, setFloating: setFloatingEl } = f.refs;
  const trigger = useRef<HTMLElement | null>(null);
  const floating = useRef<HTMLElement | null>(null);
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;

  const setTrigger = useCallback(
    (el: HTMLElement | null) => {
      trigger.current = el;
      if (!anchorRef.current) setReference(el);
    },
    [setReference],
  );
  const setFloating = useCallback(
    (el: HTMLElement | null) => {
      floating.current = el;
      setFloatingEl(el);
    },
    [setFloatingEl],
  );
  useLayoutEffect(() => {
    setReference(anchor ?? trigger.current);
  }, [anchor, setReference]);

  return { floatingStyles: f.floatingStyles, placement: f.placement, setTrigger, setFloating, trigger, floating };
}

// ---------------------------------------------------------------------------------------------------
// Mount lifecycle with exit animation
// ---------------------------------------------------------------------------------------------------

export type PresenceState = 'open' | 'closing';

/**
 * Keeps a layer mounted for its exit animation after `open` turns false. `data-state` on the element is
 * 'open' or 'closing'; CSS animates both. The exit duration comes from a time token (0 under reduced
 * motion), so no animationend event is needed (it never fires when animations are disabled).
 */
export function usePresence(open: boolean, exitToken: `--lt-${string}`, exitFallbackMs: number): { mounted: boolean; state: PresenceState } {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    const ms = readTimeToken(exitToken, exitFallbackMs);
    if (ms <= 0) {
      setMounted(false);
      return;
    }
    const t = setTimeout(() => setMounted(false), ms);
    return () => clearTimeout(t);
  }, [open, mounted, exitToken, exitFallbackMs]);
  return { mounted: open || mounted, state: open ? 'open' : 'closing' };
}
