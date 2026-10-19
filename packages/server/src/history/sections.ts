// Which sections a snapshot touched (ARCH §7.4, DESIGN §2.7 "+38 · §2"): for each changed .tex file the
// headings of the old and the new version are extracted and numbered (shared/sections.ts, the same
// numbering WP7's outline uses), and every section a hunk's lines fall into is recorded as
// '<number> <title>'. Deleted lines are looked up in the old version, inserted lines in the new one.
// Given the two versions of the whole project (`docs`), the numbers are the document's — counted along the
// main file's \input / \include tree, as the outline shows them (final review "per-file numbering"); a file
// the main file does not reach is labelled by title only.

import { extractSections, formatSection, numberSections, sectionIndexAt, sectionsInDocument } from '@labtex/shared';
import type { DiffHunk } from '@labtex/shared';

/** CommitView.sections holds at most this many labels. */
export const MAX_SECTIONS = 8;

interface Numbered { line: number; label: string }

function numbered(text: string): Numbered[] {
  return numberSections(extractSections(text)).map(s => ({ line: s.line, label: formatSection(s) }));
}

/** Labels of the sections covering lines [from, to] (1-based, inclusive), in order. */
function labelsInRange(items: readonly Numbered[], from: number, to: number): string[] {
  if (items.length === 0 || to < from) return [];
  const out: string[] = [];
  const first = sectionIndexAt(items, from);
  if (first >= 0) out.push(items[first]!.label);
  for (let k = first + 1; k < items.length && items[k]!.line <= to; k++) out.push(items[k]!.label);
  return out;
}

export interface SectionInput {
  hunks: readonly DiffHunk[];
  /** The previous version, or null for a new file. */
  oldText: string | null;
  newText: string | null;
  /** The file's path in the old and the new version (for the document-wide numbers; see `docs`). */
  oldPath?: string | null;
  newPath?: string | null;
}

/** One version of the project: its main file and the text of each file (null: not a text file there). */
export interface ProjectVersion {
  mainPath: string | null;
  paths: ReadonlySet<string>;
  textOf(path: string): string | null;
}

function numberedInDocument(v: ProjectVersion, path: string): Numbered[] {
  return sectionsInDocument(v.mainPath, path, v.textOf, v.paths).map(s => ({ line: s.line, label: formatSection(s) }));
}

/**
 * Section labels touched by the given files' hunks (zero-context hunks are the most precise), in file
 * and hunk order, de-duplicated, at most MAX_SECTIONS. With `docs` (the project before and after) the
 * numbers are the document's; without, each file is numbered on its own.
 */
export function touchedSections(files: readonly SectionInput[], docs?: { old: ProjectVersion; new: ProjectVersion }): string[] {
  const seen = new Set<string>();
  for (const f of files) {
    const oldItems = f.oldText === null ? []
      : docs && f.oldPath ? numberedInDocument(docs.old, f.oldPath) : numbered(f.oldText);
    const newItems = f.newText === null ? []
      : docs && f.newPath ? numberedInDocument(docs.new, f.newPath) : numbered(f.newText);
    for (const h of f.hunks) {
      const labels = [
        ...(h.oldLines > 0 ? labelsInRange(oldItems, h.oldStart, h.oldStart + h.oldLines - 1) : []),
        ...(h.newLines > 0 ? labelsInRange(newItems, h.newStart, h.newStart + h.newLines - 1) : []),
      ];
      for (const l of labels) {
        seen.add(l);
        if (seen.size >= MAX_SECTIONS) return [...seen];
      }
    }
  }
  return [...seen];
}
