// Types of the editor feature that are not (yet) in app/contracts.ts (ARCH §2.2 rule 3).

/**
 * The file on screen was deleted by someone (DESIGN §2.4: the editor never jumps to another file with the
 * focus kept, which would send the next keystrokes into it). The pane shows this instead of a file.
 */
export interface GoneNotice {
  fileId: number;
  path: string;
  /** Who deleted it (filetree.changed `by`), null when not known. */
  byName: string | null;
  /** The file's text when it held changes the server had not acknowledged; null otherwise. */
  unsavedText: string | null;
  /** The file to offer instead (the next tab, or the main file), or null. */
  nextFileId: number | null;
}
