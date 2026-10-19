// The words the spell checker looks at (ARCH §8.5, DESIGN §2.4 拼写检查). Only plain text is checked:
// following Overleaf's getNormalTextSpansFromLine (utils/tree-operations/text.ts, AGPL-3.0, commit e039ad2),
// the lezer tree's `Normal` nodes — which leaves out command names, math, comments and verbatim — minus the
// node types marked with noSpellCheckProp (the arguments of \cite, \ref, \label, \usepackage, …). Within
// that text only Latin-script words are taken: Chinese and other CJK characters are never checked.

import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { noSpellCheckProp } from '../lang-latex/tokens.ts';

export interface SpellWord { from: number; to: number; text: string }

/** An accent control symbol (\" \' \` \^ \~ \= \.) right before a word, possibly with its opening brace… */
const ACCENT_BEFORE = /\\[`'^"~=.]\{?$/;
/** …or right after it. */
const ACCENT_AFTER = /^\\[`'^"~=.]/;

/** Latin letters with inner apostrophes (don't, l'homme); no digits, so identifiers like x1 are split off. */
const WORD_RE = /\p{Script=Latin}+(?:['’]\p{Script=Latin}+)*/gu;

/** Plain-text words in [from, to] of a LaTeX document, in document order. */
export function wordsInRange(state: EditorState, from: number, to: number): SpellWord[] {
  const out: SpellWord[] = [];
  const doc = state.doc;
  syntaxTree(state).iterate({
    from,
    to,
    enter: node => {
      if (node.type.prop(noSpellCheckProp)?.some(context => node.matchContext(context))) return false;
      if (node.type.name !== 'Normal') return true;
      const start = Math.max(node.from, from);
      const end = Math.min(node.to, to);
      // A word cut by the range boundary is not checked: its other half lies outside.
      const text = doc.sliceString(start, end);
      for (const m of text.matchAll(WORD_RE)) {
        const wFrom = start + m.index!;
        const wTo = wFrom + m[0].length;
        if ((wFrom === start && start > node.from) || (wTo === end && end < node.to)) continue;
        if (m[0].length < 2) continue;
        // A word with an accent command inside (na\"ive, caf\'{e}) reaches the tree as fragments around the
        // control symbol: they are not words of their own, so neither half is checked.
        if (ACCENT_BEFORE.test(doc.sliceString(Math.max(0, wFrom - 3), wFrom)) || ACCENT_AFTER.test(doc.sliceString(wTo, wTo + 2))) continue;
        out.push({ from: wFrom, to: wTo, text: m[0].replace(/’/g, "'") });
      }
      return false;
    },
  });
  return out;
}
