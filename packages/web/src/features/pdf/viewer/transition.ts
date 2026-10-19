// How a new build's document replaces the old one on screen (DESIGN §2.4): a 250 ms crossfade in an
// element-scoped View Transition where the browser has one, otherwise at once. Also at once while the tab
// is hidden, with reduced motion, and when the user typed in the last 2 s: a transition snapshots the pane
// and animates for 250 ms, frames the keystrokes then wait for (D8; latency budget of ARCH §8.6).

import { editedWithin } from '../../../app/local-edits.ts';

/** No crossfade within this long after the user's last edit. */
export const TYPING_QUIET_MS = 2000;

type Transitionable = HTMLElement & { startViewTransition?: (cb: () => void) => { ready: Promise<void> } };

export function prefersReducedMotion(): boolean {
  const motion = document.documentElement.dataset.motion;
  if (motion === 'reduce') return true;
  if (motion === 'full') return false;
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Runs `apply` (the document swap) inside a View Transition of `el`, or directly; returns which it did. */
export function swapWithTransition(el: HTMLElement, apply: () => void): 'crossfade' | 'instant' {
  const t = el as Transitionable;
  if (typeof t.startViewTransition !== 'function' || document.visibilityState === 'hidden' || prefersReducedMotion()
    || editedWithin(TYPING_QUIET_MS)) {
    apply();
    return 'instant';
  }
  t.startViewTransition(apply).ready.catch(() => {});   // aborted or skipped: the update still ran
  return 'crossfade';
}
