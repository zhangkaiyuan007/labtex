// CodeMirror for the editor-side pieces of the PDF feature: the compile shortcuts (keymap.ts) and the
// compile-error markers (lint.ts), both handed to the editor through registerEditorExtension (register.ts).
//
// The PDF feature must not pull @codemirror/* into its chunk, and the CodeMirror code it uses has to be
// code the editor's chunks already contain (docs/contract-changes.md "2026-10-18 · PDF chunk budget"). So
// no module of this feature imports CodeMirror at run time, and the only packages it loads are
// @codemirror/state and @codemirror/view, which the editor imports statically. The extension builders take
// what they use as an argument, and this file loads it with dynamic imports when registerPdfIntegrations()
// runs, that is on a project page before the workspace mounts. Project pages load those two modules anyway
// (the comments and channels integrations import them), so this downloads nothing extra, and the instances
// are the editor's own, which CodeMirror's instanceof checks need. Where the integrations are not
// registered (the admin page's compile queue, a channel page prefetching the PDF module), nothing loads.
//
// Each import is destructured right at its `await` so the bundler still tree-shakes the two modules the
// editor shares (a namespace object would keep every export of @codemirror/view alive); the two run in
// parallel.
//
// Every other module of the feature may only `import type` from @codemirror/* (editor/cm.test.ts checks).

type State = typeof import('@codemirror/state');
type View = typeof import('@codemirror/view');

type CmState = Pick<State, 'Prec' | 'RangeSet' | 'StateEffect' | 'StateField'>;
type CmView = Pick<View, 'Decoration' | 'EditorView' | 'GutterMarker' | 'ViewPlugin' | 'gutter' | 'keymap' | 'showTooltip'>;

/** What keymap.ts and lint.ts use of @codemirror/state and @codemirror/view. */
export type CmCore = CmState & CmView;

async function loadState(): Promise<CmState> {
  const { Prec, RangeSet, StateEffect, StateField } = await import('@codemirror/state');
  return { Prec, RangeSet, StateEffect, StateField };
}

async function loadView(): Promise<CmView> {
  const { Decoration, EditorView, GutterMarker, ViewPlugin, gutter, keymap, showTooltip } = await import('@codemirror/view');
  return { Decoration, EditorView, GutterMarker, ViewPlugin, gutter, keymap, showTooltip };
}

export async function loadCmCore(): Promise<CmCore> {
  const [state, view] = await Promise.all([loadState(), loadView()]);
  return { ...state, ...view };
}
