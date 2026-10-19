// Ported from Overleaf services/web/frontend/js/features/source-editor/utils/tree-operations/comments.ts
// (https://github.com/overleaf/overleaf, commit e039ad2), AGPL-3.0. Unmodified apart from types/imports.
//
// `% {` … `% }` comment pairs fold like a block.

import { ensureSyntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

const HUNDRED_MS = 100;
const SEARCH_FORWARD_LIMIT = 6000;

/** Does this Comment node look like '% {' ? */
export function commentIsOpenFold(node: SyntaxNode, state: EditorState): boolean {
  return /%\s*\{\s*/.test(state.doc.sliceString(node.from, node.to));
}

/** Does this Comment node look like '% }' ? */
export function commentIsCloseFold(node: SyntaxNode, state: EditorState): boolean {
  return /%\s*\}\s*/.test(state.doc.sliceString(node.from, node.to));
}

/** Given an opening fold Comment, finds its closing Comment, accounting for nesting. */
export function findClosingFoldComment(node: SyntaxNode, state: EditorState): SyntaxNode | undefined {
  const start = node.to + 1;
  const upto = Math.min(start + SEARCH_FORWARD_LIMIT, state.doc.length);
  const tree = ensureSyntaxTree(state, upto, HUNDRED_MS);
  if (!tree) return undefined;
  let closing: SyntaxNode | undefined;
  let nesting = 0;
  tree.iterate({
    from: start,
    to: upto,
    enter: n => {
      if (closing) return false;
      if (!n.node.type.is('Comment')) return undefined;
      if (commentIsOpenFold(n.node, state)) nesting++;
      else if (commentIsCloseFold(n.node, state)) {
        if (nesting > 0) nesting--;
        else {
          closing = n.node;
          return false;
        }
      }
      return undefined;
    },
  });
  return closing;
}

/** The range between the two braces of a `% {` / `% }` pair: the fold looks like `% {----}`. */
export function getFoldRange(startNode: SyntaxNode, endNode: SyntaxNode, state: EditorState): { from: number; to: number } | null {
  const openBrace = state.doc.sliceString(startNode.from, startNode.to).indexOf('{');
  const closeBrace = state.doc.sliceString(endNode.from, endNode.to).indexOf('}');
  if (openBrace < 0 || closeBrace < 0) return null;
  return { from: startNode.from + openBrace + 1, to: endNode.from + closeBrace };
}
