// The EditorBus (ARCH §8.4): how the other panels talk to the editor without importing it. ProjectPage
// (WP3) creates one per workspace with createEditorBus() and provides it through EditorBusContext;
// EditorPane attaches itself to it. Calls that arrive while no pane is attached (openFile from a log entry
// before the editor chunk loaded, say) are kept and replayed when the pane attaches.
//
// requestCompile and showInPdf are WP9's: the bus forwards them to the implementation registered with
// registerBusImpl, and logs (instead of throwing) while none is registered.

import type { CompileMode } from '@labtex/shared';
import type { EditorView } from '@codemirror/view';
import type { EditorBus, OutlineItem } from '../../app/contracts.ts';
import { getBusImpl } from '../../app/registry.ts';

export type OpenTarget = Parameters<EditorBus['openFile']>[1];
export type CursorInfo = { fileId: number; line: number; column: number; section: OutlineItem | null };

/** What EditorPane provides to the bus. */
export interface EditorPaneHandle {
  openFile(fileId: number, target?: OpenTarget): void;
  getCursor(): { fileId: number; line: number; column: number } | null;
  getView(fileId: number): EditorView | null;
  getSelection(): { fileId: number; from: number; to: number; text: string } | null;
  sectionAt(fileId: number, line: number): OutlineItem | null;
}

export class EditorBusImpl implements EditorBus {
  #pane: EditorPaneHandle | null = null;
  #pendingOpen: { fileId: number; target?: OpenTarget } | null = null;
  #cursorListeners = new Set<(c: CursorInfo) => void>();
  #lastCursor: CursorInfo | null = null;

  openFile(fileId: number, target?: OpenTarget): void {
    if (this.#pane) this.#pane.openFile(fileId, target);
    else this.#pendingOpen = { fileId, target };
  }

  getCursor(): { fileId: number; line: number; column: number } | null {
    return this.#pane?.getCursor() ?? null;
  }

  onCursor(cb: (c: CursorInfo) => void): () => void {
    this.#cursorListeners.add(cb);
    return () => {
      this.#cursorListeners.delete(cb);
    };
  }

  getView(fileId: number): EditorView | null {
    return this.#pane?.getView(fileId) ?? null;
  }

  getSelection(): { fileId: number; from: number; to: number; text: string } | null {
    return this.#pane?.getSelection() ?? null;
  }

  sectionAt(fileId: number, line: number): OutlineItem | null {
    return this.#pane?.sectionAt(fileId, line) ?? null;
  }

  requestCompile(mode?: CompileMode): void {
    const impl = getBusImpl('requestCompile');
    if (impl) impl(mode);
    else console.warn('[editor] requestCompile: no implementation registered (WP9)');
  }

  showInPdf(fileId: number, line: number, column: number): void {
    const impl = getBusImpl('showInPdf');
    if (impl) impl(fileId, line, column);
    else console.warn('[editor] showInPdf: no implementation registered (WP9)');
  }

  // ----- WP7-internal ------------------------------------------------------------------------------

  /** EditorPane attaches on mount; a pending openFile is replayed. Returns the detach function. */
  attach(pane: EditorPaneHandle): () => void {
    this.#pane = pane;
    const pending = this.#pendingOpen;
    this.#pendingOpen = null;
    if (pending) pane.openFile(pending.fileId, pending.target);
    return () => {
      if (this.#pane === pane) this.#pane = null;
    };
  }

  /**
   * EditorPane reports cursor moves, file switches and outline changes; listeners hear only real changes. The
   * section is compared by what it says, not by identity (the outline is rebuilt while others type) nor by
   * `from` (text typed above the heading moves it without moving the cursor out of it).
   */
  emitCursor(c: CursorInfo): void {
    const prev = this.#lastCursor;
    if (prev && prev.fileId === c.fileId && prev.line === c.line && prev.column === c.column && sameSection(prev.section, c.section)) return;
    this.#lastCursor = c;
    for (const cb of [...this.#cursorListeners]) cb(c);
  }
}

function sameSection(a: OutlineItem | null, b: OutlineItem | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.line === b.line && a.level === b.level && a.number === b.number && a.title === b.title && a.includePath === b.includePath;
}

export function createEditorBus(): EditorBus {
  return new EditorBusImpl();
}
