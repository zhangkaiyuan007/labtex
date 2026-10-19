// Hocuspocus document names (ARCH §5.2). Documents are named by id, not path, so renaming or moving a
// file keeps its document identity.
//
//   file:<fileId>          Y.Text 'content' + Y.Array 'recent'; persisted
//   presence:<projectId>   empty Y.Doc, awareness only; never persisted, always read-only

export const fileDoc = (fileId: number) => `file:${fileId}` as const;
export const presenceDoc = (projectId: number) => `presence:${projectId}` as const;
export type DocName = { kind: 'file'; id: number } | { kind: 'presence'; id: number };

const FILE_DOC_RE = /^file:[1-9]\d{0,15}$/;
const PRESENCE_DOC_RE = /^presence:[1-9]\d{0,15}$/;

/**
 * Parses a document name. Anything that is not exactly one of the two forms — leading zeros, signs,
 * whitespace, unknown prefixes, ids beyond Number.MAX_SAFE_INTEGER — yields null, and the caller must
 * refuse the connection.
 */
export function parseDocName(name: string): DocName | null {
  let kind: DocName['kind'];
  if (FILE_DOC_RE.test(name)) kind = 'file';
  else if (PRESENCE_DOC_RE.test(name)) kind = 'presence';
  else return null;
  const id = Number(name.slice(name.indexOf(':') + 1));
  // The regex admits 16 digits; ids past 2^53 - 1 would silently lose precision as numbers.
  return Number.isSafeInteger(id) ? { kind, id } : null;
}
