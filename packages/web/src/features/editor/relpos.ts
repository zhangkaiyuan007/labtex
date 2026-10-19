// Relative positions written by other clients: file-awareness cursors (`cursor: { anchor, head }`) and the
// entries of Y.Array('recent'). The server rewrites only `user` in a file awareness state and validates
// presence states alone (ARCH §5.4), so any member who can open a file, viewers included, can put anything
// there. Y.createRelativePositionFromJSON / createAbsolutePositionFromRelativePosition throw on malformed
// input (`null`, `{}`), and an exception inside an awareness 'change' or Y.Array observer stops every
// listener after it. So these are checked against the shared schema and resolved without throwing; a
// position that does not pass counts as no position.

import { RelPosJSONSchema, type RelPosJSON } from '@labtex/shared';
import * as Y from 'yjs';

export function isRelPosJSON(value: unknown): value is RelPosJSON {
  return RelPosJSONSchema.safeParse(value).success;
}

/** Index of `rel` in `text`, or null: malformed, in another type, or pointing at content not received yet. */
export function resolveRelPos(rel: unknown, text: Y.Text): number | null {
  const doc = text.doc;
  if (!doc || !isRelPosJSON(rel)) return null;
  // A position at the end of a root type names it; Y.Doc.get would create a type under any other name.
  if (rel.item == null && rel.tname != null) {
    const named: unknown = doc.share.get(rel.tname);
    if (named !== text) return null;
  }
  try {
    const abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(rel), doc);
    return abs && abs.type === text ? abs.index : null;
  } catch {
    // Well-formed but unresolvable (no item, type or name: yjs throws "unexpected case").
    return null;
  }
}

/** A file-awareness `cursor` when both ends are well-formed, else null. */
export function cursorRelPos(cursor: unknown): { anchor: RelPosJSON; head: RelPosJSON } | null {
  if (typeof cursor !== 'object' || cursor === null) return null;
  const { anchor, head } = cursor as { anchor?: unknown; head?: unknown };
  return isRelPosJSON(anchor) && isRelPosJSON(head) ? { anchor, head } : null;
}
