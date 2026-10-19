// Editor colours (DESIGN §3.6): syntax colours as --lt-tok-* tokens, so one HighlightStyle serves both
// themes (tokens.css switches the values with light-dark()). Everything else of the editor's look is in
// EditorPane.css.

import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

const highlight = HighlightStyle.define([
  // Control sequences (lezer-latex's tagName is a sub-tag of typeName: Overleaf's tok-typeName).
  { tag: [t.typeName, t.tagName], color: 'var(--lt-tok-control)' },
  { tag: t.keyword, color: 'var(--lt-tok-keyword)' },
  { tag: [t.literal, t.number, t.variableName], color: 'var(--lt-tok-literal)' },
  // Math and verbatim.
  { tag: t.string, color: 'var(--lt-tok-math)' },
  { tag: t.comment, color: 'var(--lt-tok-comment)' },
  // Environment names, keys, paths; BibTeX field names and citation keys.
  { tag: [t.attributeValue, t.name], color: 'var(--lt-tok-attr)' },
  { tag: [t.function(t.variableName), t.attributeName], color: 'var(--lt-tok-function)' },
  { tag: t.operator, color: 'var(--lt-tok-operator)' },
  { tag: t.link, textDecoration: 'underline' },
  { tag: t.strong, fontWeight: 'var(--lt-weight-semibold)' },
  { tag: t.invalid, color: 'var(--lt-danger)' },
]);

/** Structural theme: CodeMirror's own elements on labtex tokens (the rest is in EditorPane.css). */
const structure = EditorView.theme({
  '&': { height: '100%', color: 'var(--lt-cm-fg)', backgroundColor: 'var(--lt-cm-bg)' },
  '.cm-scroller': {
    fontFamily: 'var(--lt-font-mono)',
    fontSize: 'var(--lt-fs-editor)',
    lineHeight: 'var(--lt-lh-editor)',
    fontVariantNumeric: 'slashed-zero',
  },
  '.cm-content': { caretColor: 'var(--lt-cm-fg)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftWidth: '2px', borderLeftColor: 'var(--lt-cm-fg)', marginLeft: '-1px' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--lt-cm-selection)',
  },
  '.cm-activeLine': { backgroundColor: 'var(--lt-cm-active-line)' },
  '.cm-gutters': { backgroundColor: 'var(--lt-cm-gutter-bg)', color: 'var(--lt-cm-gutter-fg)', border: 'none' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--lt-cm-active-line)' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 var(--lt-space-1) 0 var(--lt-space-2)', fontVariantNumeric: 'tabular-nums' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--lt-bg-muted)', border: 'none', color: 'var(--lt-text-2)' },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: 'transparent', outline: '1px solid var(--lt-border-strong)' },
  '.cm-tooltip': {
    backgroundColor: 'var(--lt-bg-float)',
    color: 'var(--lt-text-1)',
    border: '1px solid var(--lt-float-border)',
    borderRadius: 'var(--lt-radius-md)',
    boxShadow: 'var(--lt-shadow-2)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--lt-font-mono)', maxHeight: '16em' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { lineHeight: 1.4, padding: '2px var(--lt-space-2)' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--lt-bg-selected)', color: 'var(--lt-text-1)' },
  '.cm-completionMatchedText': { textDecoration: 'none', color: 'var(--lt-accent-text)', fontWeight: 'var(--lt-weight-semibold)' },
  '.cm-panels': { backgroundColor: 'var(--lt-bg-surface)', color: 'var(--lt-text-1)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--lt-border-subtle)' },
  '.cm-searchMatch': { backgroundColor: 'var(--lt-jump-hl)' },
  '.cm-searchMatch.cm-searchMatch-selected': { outline: '1px solid var(--lt-jump-outline)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--lt-bg-selected)' },
});

export function editorTheme(): Extension {
  return [structure, syntaxHighlighting(highlight)];
}
