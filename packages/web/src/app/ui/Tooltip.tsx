// Tooltip (DESIGN §4.0, §3.10): inverse colours, 12/16, max 320 wide, optional shortcut keycaps.
// Opens 400 ms (--lt-delay-tooltip) after the pointer rests on the trigger or keyboard focus reaches it
// (the trigger or, for a wrapper, any element inside it); moving to another trigger within 300 ms opens
// the next one at once. Closes on blur, press or Escape, and 100 ms (--lt-dur-instant) after the pointer
// left both trigger and tooltip — the pointer may move onto the tooltip (WCAG 1.4.13 hoverable).
// While open it is a layer of its own, so the first Escape only dismisses it, not the dialog or menu
// underneath. The trigger is the single child element; it receives the ref and handlers.

import { useEffect, useId, useRef, useState, type FocusEvent, type PointerEvent, type ReactElement, type ReactNode } from 'react';
import { Portal, useFloatingPosition, useLayer, usePresence, type Placement } from './floating.tsx';
import { cx, hasFocusVisible, readTimeToken, withTriggerProps } from './internal.ts';
import { formatShortcut } from './shortcut.ts';
import './Tooltip.css';

export interface TooltipProps {
  content: ReactNode;
  /** Shortcut shown as keycaps after the content, e.g. 'Mod+Enter' (DESIGN §4.11). */
  shortcut?: string;
  placement?: Placement;
  /** Gap to the trigger in px. */
  offset?: number;
  /**
   * Whether the trigger gets aria-describedby. Off when the tooltip only repeats the trigger's
   * accessible name (icon buttons), so screen readers do not read it twice.
   */
  describe?: boolean;
  disabled?: boolean;
  children: ReactElement;
}

/** A tooltip closed less than this long ago lets the next one open without delay (DESIGN §3.10). */
const WARM_WINDOW_MS = 300;
let lastClosedAt = -Infinity;
let openCount = 0;

export function Tooltip({ content, shortcut, placement = 'bottom', offset = 6, describe = true, disabled = false, children }: TooltipProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { mounted, state } = usePresence(open, '--lt-dur-fast', 150);
  const { setTrigger, setFloating, floatingStyles } = useFloatingPosition({ open: mounted, placement, offset });

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const show = () => {
    if (disabled) return;
    clear();
    const warm = openCount > 0 || performance.now() - lastClosedAt < WARM_WINDOW_MS;
    const delay = warm ? 0 : readTimeToken('--lt-delay-tooltip', 400);
    if (delay === 0) setOpen(true);
    else timer.current = setTimeout(() => setOpen(true), delay);
  };
  const hide = () => {
    clear();
    setOpen(false);
  };
  /** Leaving the trigger or the tooltip: close after a short grace period that re-entering cancels. */
  const hideSoon = () => {
    clear();
    timer.current = setTimeout(() => setOpen(false), readTimeToken('--lt-dur-instant', 100));
  };

  // Track how many tooltips are visible and when the last one closed, for the warm-up rule.
  useEffect(() => {
    if (!open) return;
    openCount++;
    return () => {
      openCount--;
      lastClosedAt = performance.now();
    };
  }, [open]);

  // Escape goes to the topmost layer: an open tooltip is one (it claims no clicks, so `elements` is empty).
  useLayer(open, { elements: () => [], onEscape: hide });

  useEffect(() => clear, []);
  useEffect(() => {
    if (disabled) hide();
  }, [disabled]);

  const trigger = withTriggerProps(children, {
    ref: setTrigger,
    onPointerEnter: (e: PointerEvent) => {
      if (e.pointerType !== 'touch') show();
    },
    onPointerLeave: hideSoon,
    onPointerDown: hide,
    onFocus: (e: FocusEvent) => {
      // e.target: a wrapper trigger (PresenceBadge's group) receives its buttons' focus here.
      if (e.target instanceof Element && hasFocusVisible(e.target)) show();
    },
    onBlur: hide,
    ...(describe && mounted ? { 'aria-describedby': id } : {}),
  });

  const keys = shortcut ? formatShortcut(shortcut) : [];
  return (
    <>
      {trigger}
      {mounted && (
        <Portal>
          <div
            ref={setFloating}
            id={id}
            role="tooltip"
            className={cx('lt-tooltip')}
            data-state={state}
            style={floatingStyles}
            onPointerEnter={clear}
            onPointerLeave={hideSoon}
          >
            <span className="lt-tooltip-text">{content}</span>
            {keys.length > 0 && (
              <span className="lt-tooltip-keys">
                {keys.map((k, i) => (
                  <kbd key={i} className="lt-kbd">{k}</kbd>
                ))}
              </span>
            )}
          </div>
        </Portal>
      )}
    </>
  );
}
