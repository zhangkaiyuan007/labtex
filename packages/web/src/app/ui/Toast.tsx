// Toast (DESIGN §4.16). Imperative API — toast({ message, kind, action }) from anywhere, including SSE
// handlers — rendered by the one <Toaster/> that the app root mounts.
//
// Look: inverse colours, radius 12, padding 10 12 10 14, 13/18, an 18px icon on the left, action buttons
// 13/18 600 in --lt-accent-text-inverse, a 24px ✕; errors add a 3px danger bar and the "!" icon.
// Timing: plain and success 4 s, with an action 6 s, errors stay until closed; hovering pauses the timer.
// At most three, 8px apart, newest at the bottom; bottom-left 16px from the edges on desktop, bottom
// centre on phones (above the composer: pages with a composer set --lt-toast-bottom).
// Above dialogs (a toast can come from inside one, e.g. "已复制邀请链接"), below tooltips.
//
// Announcements: the region and two visually hidden live regions (polite role="status", assertive
// role="alert") are always in the DOM, so screen readers announce a toast's text when it is added to
// them; a live region inserted together with its text is often not announced at all.

import { Check, CircleAlert, X } from 'lucide-react';
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { Portal } from './floating.tsx';
import { readTimeToken } from './internal.ts';
import './Toast.css';

export type ToastKind = 'info' | 'success' | 'error';

export interface ToastOptions {
  message: ReactNode;
  kind?: ToastKind;
  action?: { label: string; onClick: () => void };
  /** Replaces the default icon (e.g. the 20px avatar of a mention toast, DESIGN §2.2). */
  icon?: ReactNode;
  /** Milliseconds; null keeps it until closed. Defaults follow DESIGN §4.16. */
  duration?: number | null;
  /** Reusing an id replaces that toast instead of adding one (e.g. repeated "已复制"). */
  id?: string;
}

interface ToastRecord extends Required<Pick<ToastOptions, 'message' | 'kind'>> {
  id: string;
  action?: ToastOptions['action'];
  icon?: ReactNode;
  duration: number | null;
  leaving: boolean;
}

const MAX_TOASTS = 3;
let toasts: readonly ToastRecord[] = [];
let seq = 0;
const listeners = new Set<() => void>();

function emit(next: readonly ToastRecord[]) {
  toasts = next;
  for (const l of [...listeners]) l();
}

export function defaultDuration(kind: ToastKind, hasAction: boolean): number | null {
  if (kind === 'error') return null;
  return hasAction ? 6000 : 4000;
}

/** Shows a toast; returns its id (for dismissToast). A plain string is an info toast. */
export function toast(opts: ToastOptions | string): string {
  const o: ToastOptions = typeof opts === 'string' ? { message: opts } : opts;
  const kind = o.kind ?? 'info';
  const record: ToastRecord = {
    id: o.id ?? `toast-${++seq}`,
    message: o.message,
    kind,
    action: o.action,
    icon: o.icon,
    duration: o.duration === undefined ? defaultDuration(kind, !!o.action) : o.duration,
    leaving: false,
  };
  const rest = toasts.filter(t => t.id !== record.id);
  // Over the limit, the oldest visible toasts go first.
  const live = rest.filter(t => !t.leaving);
  const drop = new Set(live.slice(0, Math.max(0, live.length - (MAX_TOASTS - 1))).map(t => t.id));
  emit([...rest.filter(t => !drop.has(t.id)), record]);
  return record.id;
}

/** Starts the exit animation of a toast and removes it afterwards. */
export function dismissToast(id: string): void {
  if (!toasts.some(t => t.id === id && !t.leaving)) return;
  emit(toasts.map(t => (t.id === id ? { ...t, leaving: true } : t)));
  const ms = readTimeToken('--lt-dur-fast', 150);
  const remove = () => emit(toasts.filter(t => t.id !== id));
  if (ms <= 0) remove();
  else setTimeout(remove, ms);
}

/** Removes every toast at once (logout, tests). */
export function clearToasts(): void {
  emit([]);
}

export function useToasts(): readonly ToastRecord[] {
  return useSyncExternalStore(
    cb => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => toasts,
    () => toasts,
  );
}

/** The toast region; mounted once by the app root. */
export function Toaster() {
  const list = useToasts();
  const live = list.filter(t => !t.leaving);
  return (
    <Portal toBody>
      <div className="lt-toaster" role="region" aria-label="通知">
        {list.map(t => (
          <ToastItem key={t.id} t={t} />
        ))}
        <div className="lt-visually-hidden" role="status" aria-live="polite">
          {live.filter(t => t.kind !== 'error').map(t => <div key={t.id}>{t.message}</div>)}
        </div>
        <div className="lt-visually-hidden" role="alert" aria-live="assertive">
          {live.filter(t => t.kind === 'error').map(t => <div key={t.id}>{t.message}</div>)}
        </div>
      </div>
    </Portal>
  );
}

function ToastItem({ t }: { t: ToastRecord }) {
  // Remaining time survives hover pauses: the timer restarts with what was left.
  const remaining = useRef(t.duration);
  const started = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pause = () => {
    if (timer.current === null || remaining.current === null) return;
    clearTimeout(timer.current);
    timer.current = null;
    remaining.current = Math.max(0, remaining.current - (performance.now() - started.current));
  };
  const resume = () => {
    if (timer.current !== null || remaining.current === null || t.leaving) return;
    started.current = performance.now();
    timer.current = setTimeout(() => dismissToast(t.id), remaining.current);
  };

  useEffect(() => {
    remaining.current = t.duration;
    resume();
    return pause;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a replaced toast (same id) restarts its timer
  }, [t.duration, t.message]);

  const icon = t.icon ?? (t.kind === 'error' ? <CircleAlert /> : t.kind === 'success' ? <Check /> : null);
  return (
    <div
      className="lt-toast"
      data-kind={t.kind}
      data-state={t.leaving ? 'closing' : 'open'}
      onPointerEnter={pause}
      onPointerLeave={resume}
      onFocus={pause}
      onBlur={resume}
    >
      {icon && <span className="lt-toast-icon" aria-hidden="true">{icon}</span>}
      {/* Read through the live regions above; here it would be announced twice. */}
      <span className="lt-toast-message" aria-hidden="true">{t.message}</span>
      {t.action && (
        <button
          type="button"
          className="lt-toast-action"
          onClick={() => {
            t.action!.onClick();
            dismissToast(t.id);
          }}
        >
          {t.action.label}
        </button>
      )}
      <button type="button" className="lt-toast-close" aria-label="关闭" onClick={() => dismissToast(t.id)}>
        <X aria-hidden="true" />
      </button>
    </div>
  );
}
