// LaTeX autocompletion (ARCH §8.5): commands and environments from the static tables ported from
// Overleaf (completions/*.ts, AGPL-3.0, see their headers), argument completions for packages, classes and
// bibliography styles, and `\ref` / `\cite` keys collected from the documents open in this tab (a
// project-wide index is phase two). `prepareSnippetTemplate` is ported from Overleaf
// services/web/frontend/js/features/source-editor/languages/latex/snippets.ts (commit e039ad2, AGPL-3.0);
// the completion sources themselves are labtex's, much smaller than Overleaf's complete.ts.

import { snippet, type Completion, type CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete';
import { Facet } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { bibliographyStyles } from './completions/bibliography-styles.ts';
import { classNames } from './completions/class-names.ts';
import { environments, snippet as environmentSnippet } from './completions/environments.ts';
import { packageNames } from './completions/package-names.ts';
import topHundredSnippets from './completions/top-hundred-snippets.ts';

/** Keys that live outside the current document: labels and BibTeX keys of the other open files, project paths. */
export interface CompletionKeys {
  labels(): readonly string[];
  bibKeys(): readonly string[];
  /** Project paths of .tex files, for \input / \include (without the .tex suffix). */
  texPaths(): readonly string[];
}

const NO_KEYS: CompletionKeys = { labels: () => [], bibKeys: () => [], texPaths: () => [] };

export const completionKeysFacet = Facet.define<CompletionKeys, CompletionKeys>({
  combine: values => values.at(-1) ?? NO_KEYS,
});

/**
 * Converts an Ace-style template (`$1`, `${1:name}`) to CodeMirror's (`#{1}`, `${1:name}`) and adds a final
 * empty field so Shift-Tab can come back from the penultimate field.
 */
export function prepareSnippetTemplate(template: string): string {
  return template.replace(/\$(\d+)/g, '#{$1}') + '${}';
}

/**
 * Applies a snippet. When the replaced text opens a brace it does not close (`\\begin{fig`), a `}` right
 * after it is swallowed: typing `{` auto-closed it, and the snippet brings its own.
 */
const applySnippet = (template: string) => {
  const apply = snippet(prepareSnippetTemplate(template));
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    const replaced = view.state.sliceDoc(from, to);
    const unclosed = (replaced.match(/\{/g)?.length ?? 0) - (replaced.match(/\}/g)?.length ?? 0);
    const end = unclosed > 0 && view.state.sliceDoc(to, to + 1) === '}' ? to + 1 : to;
    apply(view, completion, from, end);
  };
};

// ---------------------------------------------------------------------------------------------------
// Static options (built once)
// ---------------------------------------------------------------------------------------------------

const COMMAND_OPTIONS: readonly Completion[] = (() => {
  const out: Completion[] = topHundredSnippets.map(s => ({
    label: s.caption,
    type: s.meta === 'env' ? 'keyword' : 'function',
    boost: Math.min(99, Math.round(s.score * 10)),
    apply: applySnippet(s.snippet),
  }));
  // `\begin{figure} … \end{figure}` as whole snippets, behind the generic \begin{}.
  for (const [name, template] of environments) {
    out.push({ label: `\\begin{${name}}`, type: 'keyword', detail: 'env', boost: -1, apply: applySnippet(template) });
  }
  return out;
})();

const ENV_NAMES: readonly string[] = [...environments.keys()];
const BIB_STYLES: readonly string[] = [...new Set(Object.values(bibliographyStyles).flat())];

// ---------------------------------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------------------------------

/** `\foo` → command snippets. */
export const commandCompletionSource: CompletionSource = (context: CompletionContext): CompletionResult | null => {
  const word = context.matchBefore(/\\[A-Za-z@]*\*?$/);
  if (!word) return null;
  // `\\` is a line break, not the start of a command.
  if (word.from > 0 && context.state.sliceDoc(word.from - 1, word.from) === '\\') return null;
  return { from: word.from, options: COMMAND_OPTIONS, validFor: /^\\[A-Za-z@]*\*?$/ };
};

/** Commands whose argument lists BibTeX keys (comma-separated). */
const CITE_COMMANDS = /^(?:cite|citep|citet|citealp|citealt|citeauthor|citeyear|citeyearpar|parencite|textcite|autocite|footcite|fullcite|nocite|smartcite|supercite)$/i;
/** Commands whose argument is a label (some take several, comma-separated, e.g. \cref{a,b}). */
const REF_COMMANDS = /^(?:ref|eqref|pageref|autoref|nameref|vref|cref|Cref|cpageref|Cpageref|labelcref)$/;

const ARG_RE = /\\([A-Za-z@]+)\*?(?:\s*\[[^\]\n]*\])*\s*\{([^{}\n]*)$/;

/** Inside the braces of a command: environment, package, class, style, label, citation key or file path. */
export const argumentCompletionSource: CompletionSource = (context: CompletionContext): CompletionResult | null => {
  const line = context.state.doc.lineAt(context.pos);
  const before = line.text.slice(0, context.pos - line.from);
  const m = ARG_RE.exec(before);
  if (!m) return null;
  const command = m[1]!;
  const arg = m[2]!;
  const keys = context.state.facet(completionKeysFacet);

  // Multi-key arguments complete the part after the last comma.
  const multi = CITE_COMMANDS.test(command) || REF_COMMANDS.test(command) || command === 'usepackage';
  const lastComma = multi ? arg.lastIndexOf(',') : -1;
  const prefixStart = lastComma + 1 + (arg.slice(lastComma + 1).length - arg.slice(lastComma + 1).trimStart().length);
  const from = context.pos - arg.length + prefixStart;
  const existing = multi ? new Set(arg.slice(0, Math.max(lastComma, 0)).split(',').map(s => s.trim()).filter(Boolean)) : new Set<string>();

  let names: readonly string[];
  let type = 'variable';
  if (command === 'begin') return null;   // beginEnvironmentCompletionSource offers whole environments
  if (command === 'end') {
    names = [...new Set([...ENV_NAMES, ...environmentsInDoc(context.state.doc.toString())])];
    type = 'type';
  } else if (command === 'usepackage' || command === 'RequirePackage') names = packageNames;
  else if (command === 'documentclass') names = classNames;
  else if (command === 'bibliographystyle') names = BIB_STYLES;
  else if (CITE_COMMANDS.test(command)) names = keys.bibKeys();
  else if (REF_COMMANDS.test(command)) names = [...new Set([...labelsIn(context.state.doc.toString()), ...keys.labels()])];
  else if (command === 'input' || command === 'include' || command === 'subfile') names = keys.texPaths();
  else return null;

  const options: Completion[] = names.filter(n => !existing.has(n)).map(label => ({ label, type }));
  if (options.length === 0) return null;
  return { from, options, validFor: /^[^},\s]*$/ };
};

/** `\begin{name}` → offers to type `\end{name}` too: the environment snippet for `\begin` at the cursor. */
export const beginEnvironmentCompletionSource: CompletionSource = (context: CompletionContext): CompletionResult | null => {
  const word = context.matchBefore(/\\begin\{[A-Za-z*]*$/);
  if (!word) return null;
  const typed = word.text.slice('\\begin{'.length);
  const names = [...new Set([...ENV_NAMES, ...environmentsInDoc(context.state.doc.toString())])];
  return {
    from: word.from,
    options: names.map(name => ({
      label: `\\begin{${name}}`,
      type: 'type',
      apply: applySnippet(environments.get(name) ?? environmentSnippet(name)),
    })),
    validFor: /^\\begin\{[A-Za-z*]*$/,
    filter: typed.length > 0,
  };
};

/** Every `\label{…}` key of a text. */
export function labelsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\\label\s*\{([^{}\n]+)\}/g)) out.add(m[1]!.trim());
  return [...out];
}

/** Every entry key of a BibTeX text (`@article{key,`). */
export function bibKeysIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/@(?!(?:string|preamble|comment)\b)[A-Za-z]+\s*[{(]\s*([^,\s{}()]+)\s*,/gi)) out.add(m[1]!);
  return [...out];
}

/** Environment names used in a document (`\begin{…}`), for documents with their own environments. */
function environmentsInDoc(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\\(?:begin|newenvironment|renewenvironment)\s*\{([A-Za-z*]+)\}/g)) out.add(m[1]!);
  return [...out];
}

export const latexCompletionSources: readonly CompletionSource[] = [beginEnvironmentCompletionSource, argumentCompletionSource, commandCompletionSource];
