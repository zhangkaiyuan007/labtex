// Where `\appendix` takes effect in the open file, kept current through edits for the outline field
// (field.ts). The scan itself is shared/sections.ts findAppendix — the rule extractSections numbers by — so
// the outline, `presence.section.number` and the follow banner number sections exactly like the history
// snapshots do (ARCH §8.5 "同一套算法"); `outline.test.ts` checks the outline against extractSections +
// numberSections on the corpus and on look-alikes.
//
// The scan reads the whole file, so this module decides when a change could matter and rescans only then.
// The scan reacts to `\` `%` `{` `}` `[` `]` alone, and reads across a line break only through whitespace
// (between `\section` and its argument): a change whose lines, before and after, contain none of those
// characters and are not blank leaves the result where it was. (The one exception is an environment name
// broken across lines, `\begin{` / `verbatim` / `}`, which nobody writes.) A change past the line of the
// `\appendix` found leaves it too, once a `\begin{document}` before it fixed where scanning starts. A file
// without the text `\appendix` is not scanned at all.

import type { Text, Transaction } from '@codemirror/state';
import { findAppendix, type AppendixScan } from '@labtex/shared';

/** What the lines of a change must contain to alter the result: one of these characters, or a blank line. */
const SIGNIFICANT_RE = /[\\%{}[\]]|^\s*$/m;

/** The outline field's record of the scan, kept up to date through changes. */
export interface AppendixState extends AppendixScan {
  /** The text may contain `\appendix` (false only when the last scan found none and no change wrote one). */
  mentioned: boolean;
  /** A change since the last scan could have moved the result. */
  stale: boolean;
}

/** Before the first scan. */
export const UNSCANNED: AppendixState = { at: null, documentAt: null, mentioned: true, stale: true };

/** Maps the positions through a transaction and notes whether it could have changed the result. */
export function mapAppendix(value: AppendixState, tr: Transaction): AppendixState {
  if (!tr.docChanged) return value;
  let { stale, mentioned } = value;
  if (!stale || !mentioned) {
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      const before = linesAround(tr.startState.doc, fromA, toA);
      const after = linesAround(tr.state.doc, fromB, toB);
      stale ||= SIGNIFICANT_RE.test(before) || SIGNIFICANT_RE.test(after);
      mentioned ||= after.includes('\\appendix');
    });
  }
  return {
    at: value.at === null ? null : tr.changes.mapPos(value.at),
    documentAt: value.documentAt === null ? null : tr.changes.mapPos(value.documentAt),
    mentioned,
    stale,
  };
}

/**
 * Brings the record up to date for `doc`. `changedFrom`: where the changes since the last refresh start
 * (null when unknown: everything is rescanned when stale).
 */
export function refreshAppendix(value: AppendixState, doc: Text, changedFrom: number | null): AppendixState {
  if (!value.stale) return value;
  if (!value.mentioned) return { at: null, documentAt: null, mentioned: false, stale: false };
  // Everything changed lies past the line of the `\appendix` found, and scanning starts at a `\begin{document}`
  // before it: the scan up to it reads the same text.
  if (value.at !== null && value.documentAt !== null && changedFrom !== null && changedFrom > doc.lineAt(value.at).to) {
    return { ...value, stale: false };
  }
  const text = doc.toString();
  if (!text.includes('\\appendix')) return { at: null, documentAt: null, mentioned: false, stale: false };
  return { ...findAppendix(text), mentioned: true, stale: false };
}

function linesAround(doc: Text, from: number, to: number): string {
  return doc.sliceString(doc.lineAt(from).from, doc.lineAt(to).to);
}
