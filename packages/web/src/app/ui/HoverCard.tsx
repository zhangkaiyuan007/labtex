// HoverCard (DESIGN §2.2 rail, §4.3 LIVE item): opens 100 ms after the pointer rests on the trigger
// (--lt-delay-hovercard-open) and closes 500 ms after it left both trigger and card
// (--lt-delay-hovercard-close). Keyboard: → on the focused trigger opens it with focus inside, Escape
// closes it and returns focus (DESIGN §4.3, §6.2); Tab past its end continues after the trigger,
// Shift+Tab out of it lands on the trigger, and focus leaving it otherwise closes it. Touch: a 500 ms
// long press opens it (§2.10).
// Default placement right-start, 8px away; 240–300 wide, padding 8, radius 8.

import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactElement, type ReactNode } from 'react';
import { panelFocusHandlers, Portal, useFloatingPosition, useLayer, usePresence, type Placement } from './floating.tsx';
import './floating.css';
import './HoverCard.css';
import { cx, focusableIn, readTimeToken, withTriggerProps } from './internal.ts';

export interface HoverCardProps {
  children: ReactElement;
  content: ReactNode;
  placement?: Placement;
  offset?: number;
  minWidth?: number;
  maxWidth?: number;
  /** No card (e.g. readers without access, DESIGN §4.3: "users = null 没有悬停卡"). */
  disabled?: boolean;
  /** Accessible name of the card. */
  label?: string;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

const LONG_PRESS_MS = 500;

export function HoverCard({
  children,
  content,
  placement = 'right-start',
  offset = 8,
  minWidth = 240,
  maxWidth = 300,
  disabled = false,
  label,
  onOpenChange,
  className,
}: HoverCardProps) {
  const [open, setOpenState] = useState(false);
  const id = useId();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const focusInside = useRef(false);
  const suppressClick = useRef(false);
  const { mounted, state } = usePresence(open, '--lt-dur-fast', 150);
  const { setTrigger, setFloating, floatingStyles, trigger: triggerEl, floating: floatingEl, placement: side } = useFloatingPosition({ open: mounted, placement, offset });

  const setOpen = (v: boolean) => {
    setOpenState(v);
    onOpenChange?.(v);
  };
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const schedule = (v: boolean) => {
    clear();
    if (disabled && v) return;
    const ms = v ? readTimeToken('--lt-delay-hovercard-open', 100) : readTimeToken('--lt-delay-hovercard-close', 500);
    timer.current = setTimeout(() => setOpen(v), ms);
  };
  const closeNow = (refocus: boolean) => {
    clear();
    setOpen(false);
    if (refocus) triggerEl.current?.focus();
  };

  useEffect(() => clear, []);
  useEffect(() => {
    if (disabled) closeNow(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled]);

  useLayer(open, {
    elements: () => [floatingEl.current, triggerEl.current],
    onEscape: () => closeNow(true),
    onOutside: () => closeNow(false),
  });

  // Opened from the keyboard: move focus into the card (first control, else the card itself).
  useEffect(() => {
    if (!open || !focusInside.current) return;
    focusInside.current = false;
    const el = card.current;
    if (el) (focusableIn(el)[0] ?? el).focus();
  }, [open]);

  const focus = panelFocusHandlers({ panel: card, returnTo: () => triggerEl.current, close: () => closeNow(false) });

  const trigger = withTriggerProps(children, {
    ref: setTrigger,
    'aria-describedby': open ? id : undefined,
    onPointerEnter: (e: PointerEvent) => {
      if (e.pointerType === 'mouse' || e.pointerType === 'pen') schedule(true);
    },
    onPointerLeave: (e: PointerEvent) => {
      if (e.pointerType !== 'touch') schedule(false);
      else clear();
    },
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType !== 'touch' || disabled) return;
      clear();
      timer.current = setTimeout(() => {
        suppressClick.current = true;
        setOpen(true);
      }, LONG_PRESS_MS);
    },
    onPointerUp: (e: PointerEvent) => {
      if (e.pointerType === 'touch' && !open) clear();
    },
    onClickCapture: (e: MouseEvent) => {
      // The click that ends a long press must not also activate the trigger (open the paper).
      if (!suppressClick.current) return;
      suppressClick.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' && !disabled && !open) {
        e.preventDefault();
        focusInside.current = true;
        clear();
        setOpen(true);
      }
    },
  });

  const sideName = (side ?? placement).split('-')[0];
  return (
    <>
      {trigger}
      {mounted && (
        <Portal>
          <div
            ref={el => {
              card.current = el;
              setFloating(el);
            }}
            id={id}
            role="dialog"
            aria-label={label}
            tabIndex={-1}
            className={cx('lt-float', 'lt-hovercard', className)}
            data-state={state}
            data-side={sideName}
            style={{ ...floatingStyles, minWidth, maxWidth }}
            onKeyDown={focus.onKeyDown}
            onBlur={focus.onBlur}
            onPointerEnter={() => clear()}
            onPointerLeave={e => {
              if (e.pointerType !== 'touch') schedule(false);
            }}
          >
            {content}
          </div>
        </Portal>
      )}
    </>
  );
}
