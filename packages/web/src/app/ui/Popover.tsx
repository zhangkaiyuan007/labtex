// Popover: a non-modal floating panel opened by a click on its trigger (or controlled, against any anchor
// element or point). Used for lists that do not fit a menu: the resolved-comments list (DESIGN §2.5,
// 280 wide), the presence list (§2.4, 320 wide), the "+N" people list. Focus moves into it on open and
// back to the trigger on close; Escape and a click outside close it (DESIGN §6.2). In the tab order it
// sits right after its trigger: Tab past its end continues after the trigger, Shift+Tab out of it lands
// on the trigger, and focus leaving it any other way closes it (panelFocusHandlers).

import { useEffect, useId, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { panelFocusHandlers, Portal, useFloatingPosition, useLayer, usePresence, type Placement, type VirtualElement } from './floating.tsx';
import './floating.css';
import { cx, focusableIn, withTriggerProps } from './internal.ts';

export interface PopoverProps {
  /** Trigger element; optional in controlled mode with `anchor`. */
  children?: ReactElement;
  content: ReactNode | ((close: () => void) => ReactNode);
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  anchor?: Element | VirtualElement | null;
  placement?: Placement;
  offset?: number;
  width?: number | string;
  /** Accessible name of the panel. */
  label: string;
  /** Where focus goes on open: the first focusable element (default) or the panel itself. */
  initialFocus?: 'first' | 'panel';
  className?: string;
  style?: CSSProperties;
}

export function Popover({
  children,
  content,
  open: openProp,
  onOpenChange,
  anchor,
  placement = 'bottom-start',
  offset = 4,
  width,
  label,
  initialFocus = 'first',
  className,
  style,
}: PopoverProps) {
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = (v: boolean) => {
    if (openProp === undefined) setOpenState(v);
    onOpenChange?.(v);
  };
  const close = () => setOpen(false);

  const id = useId();
  const { mounted, state } = usePresence(open, '--lt-dur-fast', 150);
  const { setTrigger, setFloating, floatingStyles, trigger: triggerEl, floating: floatingEl } = useFloatingPosition({ open: mounted, placement, offset, anchor, fitHeight: true });
  const panel = useRef<HTMLDivElement | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);

  useLayer(open, {
    elements: () => [floatingEl.current, triggerEl.current],
    onEscape: close,
    onOutside: close,
  });

  // Focus in on open, back out on close (only if focus is still inside, i.e. the user did not move on).
  useEffect(() => {
    if (!open) return;
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = panel.current;
    if (el) (initialFocus === 'first' ? (focusableIn(el)[0] ?? el) : el).focus();
    return () => {
      const inside = el?.contains(document.activeElement) || document.activeElement === document.body;
      if (inside) returnTo.current?.focus();
    };
  }, [open, initialFocus]);

  const focus = panelFocusHandlers({ panel, returnTo: () => triggerEl.current ?? returnTo.current, close });

  const trigger =
    children &&
    withTriggerProps(children, {
      ref: setTrigger,
      onClick: () => setOpen(!open),
      'aria-haspopup': 'dialog',
      'aria-expanded': open,
      'aria-controls': open ? id : undefined,
    });

  return (
    <>
      {trigger}
      {mounted && (
        <Portal>
          <div
            ref={el => {
              panel.current = el;
              setFloating(el);
            }}
            id={id}
            role="dialog"
            aria-label={label}
            tabIndex={-1}
            className={cx('lt-float', 'lt-popover', className)}
            data-state={state}
            style={{ ...floatingStyles, width, ...style }}
            onKeyDown={focus.onKeyDown}
            onBlur={focus.onBlur}
          >
            {typeof content === 'function' ? content(close) : content}
          </div>
        </Portal>
      )}
    </>
  );
}
