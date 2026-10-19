// LaTeX language support (ARCH §8.5): the ported lezer-latex grammar, folding and highlighting
// (latex-language.ts), bracket closing, autocompletion and Overleaf's indent rule.

import { indentService, LanguageSupport } from '@codemirror/language';
import { latexCloseBrackets } from './close-brackets.ts';
import { latexCompletionSources } from './complete.ts';
import { LaTeXLanguage } from './latex-language.ts';

export { LaTeXLanguage } from './latex-language.ts';
export { completionKeysFacet, bibKeysIn, labelsIn, type CompletionKeys } from './complete.ts';

/**
 * Ported from Overleaf languages/latex/latex-indent-service.ts (commit e039ad2, AGPL-3.0): a new line
 * keeps the indentation of the previous line instead of guessing from the syntax tree.
 */
const latexIndent = indentService.of(context => (context.simulatedBreak ? null : undefined));

export function latex(): LanguageSupport {
  return new LanguageSupport(LaTeXLanguage, [
    latexCloseBrackets(),
    latexIndent,
    ...latexCompletionSources.map(source => LaTeXLanguage.data.of({ autocomplete: source })),
  ]);
}
