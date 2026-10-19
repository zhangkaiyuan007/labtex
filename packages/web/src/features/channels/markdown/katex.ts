// KaTeX on demand (ARCH §8.8, 2026-10-14): the library, its CSS and fonts are only imported once a
// message containing `$` is on screen, so neither the entry nor the channel page's resident chunks carry
// them. render.ts leaves every formula as <span class="lt-math" data-tex>source</span>; typesetMath()
// replaces those in place when KaTeX has arrived, so the reader sees the TeX source until then, never a gap.
//
// The options are fixed by ARCH §8.8: no \href / \url / \includegraphics (trust: false), no huge rules
// (maxSize 20 em), no macro bombs (maxExpand 500), and a parse error shows the source in red instead of
// throwing.

export const KATEX_OPTIONS = { trust: false, strict: 'ignore', maxSize: 20, maxExpand: 500, throwOnError: false } as const;

/** The part of KaTeX used here. renderToString, not render(): the latter refuses quirks-mode documents. */
export interface KatexLike {
  renderToString(tex: string, options: typeof KATEX_OPTIONS & { displayMode: boolean }): string;
}

/** The real import: JS and CSS (the CSS pulls the fonts) as one lazy chunk. */
async function importKatex(): Promise<KatexLike> {
  const [mod] = await Promise.all([import('katex'), import('katex/dist/katex.min.css')]);
  return mod.default as KatexLike;
}

let loader: () => Promise<KatexLike> = importKatex;
let loading: Promise<KatexLike> | null = null;

/** Loads KaTeX once; a failed load (offline, chunk gone after a deploy) may be retried later. */
export function loadKatex(): Promise<KatexLike> {
  loading ??= loader().catch(err => {
    loading = null;
    throw err;
  });
  return loading;
}

const PENDING = '.lt-math[data-tex]:not([data-typeset])';

/**
 * Typesets the formulas under `root` that are not typeset yet. Resolves when done; a load failure leaves
 * the sources visible (they are readable) and resolves too.
 */
export async function typesetMath(root: HTMLElement): Promise<void> {
  if (!root.querySelector(PENDING)) return;
  let katex: KatexLike;
  try {
    katex = await loadKatex();
  } catch {
    return;
  }
  for (const el of root.querySelectorAll<HTMLElement>(PENDING)) {
    const tex = el.dataset.tex ?? '';
    const displayMode = el.dataset.display === '1';
    let html: string;
    try {
      html = katex.renderToString(tex, { ...KATEX_OPTIONS, displayMode });
    } catch {
      continue;                     // throwOnError is off; anything else keeps the source
    }
    el.innerHTML = html;            // KaTeX's own markup; with trust: false it carries no links or scripts
    el.dataset.typeset = '';
    el.setAttribute('aria-label', tex);
  }
}

/** Test seam: replace the import (and forget a previous load). */
export function setKatexLoaderForTests(fn: (() => Promise<KatexLike>) | null): void {
  loader = fn ?? importKatex;
  loading = null;
}
