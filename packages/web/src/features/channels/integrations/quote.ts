// Turning an editor selection into the quote of a channel message (ARCH §8.8 "发到频道"; DESIGN §2.5):
// app/anchors.ts makeAnchor() gives the Yjs anchor and the quoted text; this file adds the two pieces of
// context the card shows — the file's path (from the cached ProjectDetail) and the section the quote starts
// in. The section comes from the editor (EditorBus.sectionAt: its outline, numbered across the main file's
// \input / \include tree), which always shows the file being quoted; the file's own scan (@labtex/shared
// sections.ts) is only the fallback for a file not on screen or an outline not ready yet.
//
// Loaded on demand (it pulls in Yjs through anchors.ts): only the workspace, where Yjs is loaded already,
// ever quotes, and the channel pages' resident chunk stays free of it.

import { extractSections, numberSections, sectionIndexAt, type ProjectDetail, type SectionRef } from '@labtex/shared';
import { makeAnchor } from '../../../app/anchors.ts';
import type { CollabSession, EditorBus, FileHandle } from '../../../app/contracts.ts';
import { qk, queryClient } from '../../../app/query.ts';
import type { QuoteInput } from '../local-types.ts';

/** 1-based line of a UTF-16 offset. */
function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/** The numbered section the line belongs to ("3.2 Setup"), or null before the first heading. */
export function sectionAt(text: string, line: number): SectionRef | null {
  const sections = numberSections(extractSections(text));
  const i = sectionIndexAt(sections, line);
  const s = i >= 0 ? sections[i] : undefined;
  return s ? { number: s.number, title: s.title } : null;
}

/** The project path of a file, from the ProjectDetail the workspace keeps in the query cache. */
export function pathOf(projectId: number, fileId: number): string {
  return queryClient.getQueryData<ProjectDetail>(qk.project(projectId))?.files.find(f => f.id === fileId)?.path ?? '';
}

/** The section of a line: the editor's (document-wide numbers) when it shows the file, else the file's own scan. */
export function quoteSection(bus: Pick<EditorBus, 'sectionAt'> | null, fileId: number, text: string, line: number): SectionRef | null {
  const item = bus?.sectionAt(fileId, line);
  return item ? { number: item.number, title: item.title } : sectionAt(text, line);
}

/** The quote of [from, to) in an open file. Throws RangeError for an empty selection (makeAnchor). */
export function quoteFromHandle(projectId: number, file: FileHandle, from: number, to: number, bus: Pick<EditorBus, 'sectionAt'> | null = null): QuoteInput {
  const text = file.text.toString();
  const section = quoteSection(bus, file.fileId, text, lineOf(text, from));
  const anchor = makeAnchor(file, from, to, { pathHint: pathOf(projectId, file.fileId), section });
  return { ...anchor, projectId };
}

/** The same for the editor's current selection as the EditorBus reports it (the discussion column's ⚓). */
export async function quoteFromSelection(collab: CollabSession, sel: { fileId: number; from: number; to: number }, bus: Pick<EditorBus, 'sectionAt'> | null = null): Promise<QuoteInput> {
  const file = await collab.openFile(sel.fileId);    // the current file: already open, resolves at once
  try {
    return quoteFromHandle(collab.projectId, file, sel.from, sel.to, bus);
  } finally {
    file.release();
  }
}
