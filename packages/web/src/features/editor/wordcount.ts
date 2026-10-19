// Word count of the current file (ARCH §8.5 字数统计, DESIGN §2.4 文件菜单): front-end only. Commands,
// comments and math are left out; English words and Chinese characters are counted separately.
//
// The walk over the lezer tree follows Overleaf's client-side counter
// services/web/frontend/js/features/word-count-modal/utils/count-words-in-file.ts and
// find-preamble-extent.ts (https://github.com/overleaf/overleaf, commit e039ad2), AGPL-3.0, cut down to one
// file and to labtex's two counts: no \input recursion (the dialog counts the current file only), no
// TeXcount %TC: directives, no per-context (abstract / caption / footnote) breakdown.

import { ensureSyntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { NodeType, type SyntaxNodeRef } from '@lezer/common';

export interface WordCount {
  /** Latin-script words (hyphenated words count once). */
  words: number;
  /** Han characters (and kana / hangul): each counts as one. */
  cjkChars: number;
  headers: number;
  mathInline: number;
  mathDisplay: number;
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const WORD_RE = /\p{Script=Latin}+(?:[-'’]\p{Script=Latin}+)*/gu;

/** Counts one LaTeX document. Only the body is counted when there is a \begin{document}. */
export function countWords(state: EditorState): WordCount {
  const count: WordCount = { words: 0, cjkChars: 0, headers: 0, mathInline: 0, mathDisplay: 0 };
  const tree = ensureSyntaxTree(state, state.doc.length, 2000);
  if (!tree) return countPlain(state.doc.toString(), count);
  const doc = state.doc;
  const texts: string[] = [];

  let bodyFrom = 0;
  tree.iterate({
    enter: node => {
      if (node.type.is('DocumentEnvironment')) {
        bodyFrom = node.node.getChild('Content')?.from ?? node.from;
        return false;
      }
      return undefined;
    },
  });

  const matcher = NodeType.match<(n: SyntaxNodeRef) => boolean | void>({
    Comment: () => false,
    Normal(n) {
      texts.push(doc.sliceString(n.from, n.to));
    },
    Math(n) {
      const parent = n.node.parent;
      if (parent?.type.is('InlineMath') || parent?.type.is('ParenMath')) count.mathInline++;
      else count.mathDisplay++;
      return false;
    },
    BeginEnv: () => false,
    'ShortTextArgument ShortOptionalArg': () => false,
    SectioningArgument() {
      count.headers++;
    },
    'BlankLine LineBreak'() {
      texts.push('\n');
    },
  });

  tree.iterate({
    from: bodyFrom,
    enter: node => {
      // Parts of a text split by markup (inter\textbf{nal}) count as separate words, like Overleaf.
      const handle = matcher(node.type);
      if (handle) return handle(node);
      return undefined;
    },
  });
  return countPlain(texts.join(' '), count);
}

function countPlain(text: string, count: WordCount): WordCount {
  count.cjkChars += text.match(CJK_RE)?.length ?? 0;
  count.words += text.match(WORD_RE)?.length ?? 0;
  return count;
}
