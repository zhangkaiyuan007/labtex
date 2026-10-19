// BibTeX language support (ARCH §8.5 lang-bibtex).
// The language definition is ported from Overleaf
// services/web/frontend/js/features/source-editor/languages/bibtex/bibtex-language.ts
// (https://github.com/overleaf/overleaf, commit e039ad2), AGPL-3.0. Overleaf's BibTeX linter is not ported
// (labtex v1 has no front-end syntax checks, ARCH §0.4).

import { indentNodeProp, LanguageSupport, LRLanguage } from '@codemirror/language';
import { parser } from './bibtex.mjs';
import { bibtexEntryCompletions } from './completions.ts';

export const BibTeXLanguage = LRLanguage.define({
  name: 'bibtex',
  parser: parser.configure({
    props: [
      // Disable the autoindent from delimited nodes
      indentNodeProp.add({
        EntryBody: () => null,
        StringBody: () => null,
        PreambleBody: () => null,
        CommentBody: () => null,
        StringLiteral: () => null,
      }),
    ],
  }),
  languageData: {
    autocomplete: bibtexEntryCompletions,
    commentTokens: { line: '%' },
  },
});

export function bibtex(): LanguageSupport {
  return new LanguageSupport(BibTeXLanguage);
}
