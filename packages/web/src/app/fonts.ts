// Fonts that must not block the first paint (DESIGN §3.7; latency-verify.md G6). The entry stylesheet
// carries only Inter and JetBrains Mono (a dozen @font-face rules); Noto Sans SC — two weights of ~100
// slices each, 300+ KB of @font-face rules before this change — comes from styles/fonts-cjk.css, which Vite
// emits as its own CSS chunk. loadDeferredFonts() imports it once the first frame is painted and the main
// thread is idle; Vite's preload helper then adds the <link rel="stylesheet">.
//
// Only where it can matter: the system Chinese fonts come first in --lt-font-ui, and Windows, Apple
// systems, Android, ChromeOS and HarmonyOS always have one, so there the stylesheet would only cost a
// download — or worse, on Android, whose system CJK font cannot be named in CSS, the browser would reach
// "Noto Sans SC" before its own fallback and fetch slices for every page.

/** Platforms that always ship a Chinese system font (matched against navigator.userAgent). */
const HAS_SYSTEM_CJK_FONT = /Windows|Macintosh|Mac OS X|iPhone|iPad|iPod|Android|CrOS|HarmonyOS|OpenHarmony/i;

/** Whether the self-hosted Noto Sans SC is worth loading on this platform (unknown platforms: yes). */
export function needsWebCjkFont(userAgent: string): boolean {
  return !HAS_SYSTEM_CJK_FONT.test(userAgent);
}

export interface DeferredFontsOptions {
  /** Default: navigator.userAgent. */
  userAgent?: string;
  /** Loads the stylesheet (default: the dynamic import of styles/fonts-cjk.css). */
  load?: () => Promise<unknown>;
  /** Runs `cb` after the next paint (default: requestAnimationFrame + a task). */
  afterPaint?: (cb: () => void) => void;
  /** Runs `cb` when the main thread is idle (default: requestIdleCallback with a 2 s timeout, else a task). */
  idle?: (cb: () => void) => void;
}

let started = false;

/** Starts loading the deferred fonts once per page (where needed); later calls do nothing. */
export function loadDeferredFonts(opts: DeferredFontsOptions = {}): void {
  if (started) return;
  started = true;
  const ua = opts.userAgent ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent);
  if (!needsWebCjkFont(ua)) return;
  const load = opts.load ?? (() => import('./styles/fonts-cjk.css'));
  const afterPaint = opts.afterPaint ?? defaultAfterPaint;
  const idle = opts.idle ?? defaultIdle;
  afterPaint(() =>
    idle(() => {
      load().catch(err => {
        // The system Chinese fonts still render; a later visit tries again.
        console.warn('[fonts] could not load Noto Sans SC', err);
      });
    }),
  );
}

function defaultAfterPaint(cb: () => void): void {
  // rAF callbacks run before the frame is painted; the task they queue runs after it.
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(cb, 0));
  else setTimeout(cb, 0);
}

function defaultIdle(cb: () => void): void {
  // Safari has no requestIdleCallback.
  if (typeof requestIdleCallback === 'function') requestIdleCallback(() => cb(), { timeout: 2000 });
  else setTimeout(cb, 200);
}

/** Test helper. */
export function resetDeferredFontsForTests(): void {
  started = false;
}
