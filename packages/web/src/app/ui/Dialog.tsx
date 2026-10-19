// Dialog (DESIGN §4.15): sm 400 / md 560 / lg 720 wide, at most calc(100vh − 64px) high, radius 16,
// surface colour, --lt-shadow-3 (plus a 1px border in dark mode). Header 56 with an 18/24 title and a
// ✕; body padding 0 24 24; footer 64 with right-aligned buttons and a top border once the body scrolls.
// On phones (< 600, and landscape phones) it becomes a bottom sheet with a drag handle (DESIGN §2.10).
//
// Behaviour: role="dialog", aria-modal, labelled by the title; focus moves to the first field (else the
// primary button, else the dialog) and returns to the opener on close; Tab stays inside; Escape, the
// scrim and ✕ close it — after `confirmClose` agrees when there is unsaved input.
//
// Menus, popovers, hover cards and tooltips opened inside the dialog render into the dialog's root
// (LayerContainerContext), after the panel, so they stack above it instead of under the modal layer.

import { X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import './Dialog.css';
import { LayerContainerContext, Portal, useLayer, usePresence } from './floating.tsx';
import { IconButton } from './IconButton.tsx';
import { cx, focusableIn } from './internal.ts';

export type DialogSize = 'sm' | 'md' | 'lg';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  /** Visible title; also the accessible name. */
  title: ReactNode;
  size?: DialogSize;
  children?: ReactNode;
  /** Buttons, secondary before primary; laid out right-aligned with 8px gaps. */
  footer?: ReactNode;
  /**
   * Asked before a user-initiated close (Escape, scrim, ✕) when there is unsaved input; return false to
   * keep the dialog open. Not asked when the caller sets `open` to false itself.
   */
  confirmClose?: () => boolean | Promise<boolean>;
  /** Element to focus on open instead of the default choice. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Hide the header row (the ⌘K switcher draws its own top field, DESIGN §4.15); `title` stays the label. */
  hideHeader?: boolean;
  className?: string;
  'data-testid'?: string;
}

let scrollLocks = 0;
let savedOverflow = '';

function lockScroll(): () => void {
  if (scrollLocks++ === 0) {
    savedOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  return () => {
    scrollLocks -= 1;
    if (scrollLocks === 0) document.body.style.overflow = savedOverflow;
  };
}

export function Dialog({
  open,
  onClose,
  title,
  size = 'md',
  children,
  footer,
  confirmClose,
  initialFocus,
  hideHeader = false,
  className,
  'data-testid': testId,
}: DialogProps) {
  const titleId = useId();
  const { mounted, state } = usePresence(open, '--lt-dur-fast', 150);
  const panel = useRef<HTMLDivElement | null>(null);
  const body = useRef<HTMLDivElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [scrolls, setScrolls] = useState(false);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);

  const requestClose = async () => {
    if (confirmClose && !(await confirmClose())) return;
    onClose();
  };

  useLayer(open, { elements: () => [panel.current], onEscape: () => void requestClose(), modal: true });

  useEffect(() => {
    if (!open) return;
    return lockScroll();
  }, [open]);

  // Initial focus on open; focus back to the opener on close.
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = panel.current;
    if (el) {
      const target =
        initialFocus?.current ??
        el.querySelector<HTMLElement>('.lt-dialog-body :is(input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled]))') ??
        el.querySelector<HTMLElement>('.lt-dialog-footer :is([data-variant="primary"], [data-variant="danger"]):not(:disabled)') ??
        el;
      target.focus();
    }
    return () => {
      const back = opener.current;
      opener.current = null;
      if (back && back.isConnected) back.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on open / close
  }, [open]);

  // Footer border appears once the body has more content than room.
  useLayoutEffect(() => {
    const el = body.current;
    if (!mounted || !el) return;
    const check = () => setScrolls(el.scrollHeight > el.clientHeight + 1);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    return () => ro.disconnect();
  });

  if (!mounted) return null;

  const trapTab = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || !panel.current) return;
    const items = focusableIn(panel.current);
    if (items.length === 0) {
      e.preventDefault();
      panel.current.focus();
      return;
    }
    const first = items[0]!;
    const last = items.at(-1)!;
    const activeEl = document.activeElement;
    if (e.shiftKey && (activeEl === first || activeEl === panel.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && activeEl === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <Portal>
      <div ref={setRoot} className="lt-dialog-root" data-state={state}>
        <LayerContainerContext value={root}>
          <div className="lt-dialog-scrim" aria-hidden="true" onClick={() => void requestClose()} />
          <div
            ref={panel}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            tabIndex={-1}
            className={cx('lt-dialog', className)}
            data-size={size}
            data-state={state}
            data-testid={testId}
            onKeyDown={trapTab}
          >
            <div className="lt-dialog-handle" aria-hidden="true" />
            {hideHeader ? (
              <h2 id={titleId} className="lt-visually-hidden">{title}</h2>
            ) : (
              <div className="lt-dialog-header">
                <h2 id={titleId} className="lt-dialog-title">{title}</h2>
                <IconButton label="关闭" icon={<X />} size="md" round onClick={() => void requestClose()} />
              </div>
            )}
            <div ref={body} className="lt-dialog-body" data-headless={hideHeader || undefined}>
              {children}
            </div>
            {footer !== undefined && (
              <div className="lt-dialog-footer" data-divider={scrolls || undefined}>
                {footer}
              </div>
            )}
          </div>
        </LayerContainerContext>
      </div>
    </Portal>
  );
}

/** A titled section of a dialog body: 13/18 600 --lt-text-2 heading, 24 between sections. */
export function DialogSection({ title, children, className }: { title?: ReactNode; children?: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section className={cx('lt-dialog-section', className)} aria-labelledby={title ? id : undefined}>
      {title && <h3 id={id} className="lt-dialog-section-title">{title}</h3>}
      {children}
    </section>
  );
}
