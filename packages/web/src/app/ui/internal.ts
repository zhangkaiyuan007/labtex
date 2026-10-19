// Helpers shared by the UI primitives. Not exported from ui/index.ts: features use the components.

import { cloneElement, isValidElement, type ReactElement, type Ref, type RefCallback, type SyntheticEvent } from 'react';

/** Joins class names, skipping falsy parts. */
export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

/**
 * Reads a time token such as `--lt-delay-tooltip: 400ms` from the root element, so the delays in
 * DESIGN §3.10 live in tokens.css only. Falls back when the token is missing (tests, or before the
 * stylesheet loaded). Reduced motion sets some of them to 0ms, which is honoured.
 */
export function readTimeToken(name: `--lt-${string}`, fallbackMs: number): number {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallbackMs;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const m = /^(\d*\.?\d+)(ms|s)$/.exec(raw);
  if (!m) return fallbackMs;
  const v = Number(m[1]);
  return m[2] === 's' ? v * 1000 : v;
}

/** Combines refs (callback or object) into one callback ref. */
export function mergeRefs<T>(...refs: (Ref<T> | undefined | null)[]): RefCallback<T> {
  return value => {
    for (const ref of refs) {
      if (typeof ref === 'function') ref(value);
      else if (ref) (ref as { current: T | null }).current = value;
    }
  };
}

type AnyHandler = (e: SyntheticEvent) => void;

/**
 * Clones the trigger element of a Tooltip / Popover / Menu / HoverCard with extra props: event handlers
 * are chained (the child's own handler runs first and can preventDefault to skip ours), the ref is
 * merged, anything else is added.
 */
export function withTriggerProps(child: ReactElement, extra: Record<string, unknown> & { ref?: Ref<HTMLElement> }): ReactElement {
  if (!isValidElement(child)) throw new Error('trigger must be a single React element');
  const own = child.props as Record<string, unknown> & { ref?: Ref<HTMLElement> };
  const merged: Record<string, unknown> = { ...extra };
  for (const [key, value] of Object.entries(extra)) {
    if (!/^on[A-Z]/.test(key) || typeof value !== 'function') continue;
    const theirs = own[key];
    if (typeof theirs !== 'function') continue;
    merged[key] = (e: SyntheticEvent) => {
      (theirs as AnyHandler)(e);
      if (!e.defaultPrevented) (value as AnyHandler)(e);
    };
  }
  if (extra.ref) merged.ref = mergeRefs(own.ref, extra.ref);
  return cloneElement(child, merged);
}

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])', 'select:not([disabled])',
  'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])', '[contenteditable="true"]',
].join(',');

/** Keyboard-focusable descendants, in DOM order. */
export function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => !el.hasAttribute('inert') && !el.closest('[inert]'));
}

/** Whether the element currently shows keyboard focus (falls back to plain focus where unsupported). */
export function hasFocusVisible(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return el === document.activeElement;
  }
}

let idCounter = 0;
/** Stable-enough unique ids for aria-* wiring outside React's useId (imperative layers). */
export function nextId(prefix: string): string {
  return `${prefix}-${++idCounter}`;
}
