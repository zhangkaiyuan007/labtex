// Which paper workspace the EditorBus methods WP9 implements act on (ARCH §8.4: requestCompile and
// showInPdf take no project). The tab has at most one workspace; its PdfPane, CompileButton and every
// editor view (through the compile keymap extension, which receives the project and the CollabSession in
// its EditorExtContext) register it while mounted. The latest registration that is still alive wins.

import type { CollabSession, EditorBus } from '../../../app/contracts.ts';

export interface Workspace {
  projectId: number;
  /** Null on the mobile read-only page, which has no collaboration connection (DESIGN §2.10). */
  collab: CollabSession | null;
  bus: EditorBus | null;
}

const live: Workspace[] = [];

/** Registers `ws` until the returned function is called. */
export function registerWorkspace(ws: Workspace): () => void {
  live.push(ws);
  return () => {
    const i = live.lastIndexOf(ws);
    if (i >= 0) live.splice(i, 1);
  };
}

/** The workspace the bus acts on; registrations with a session or bus are preferred over bare ones. */
export function activeWorkspace(): Workspace | null {
  const last = live.at(-1);
  if (!last) return null;
  // Merge what the registrations of the same project know: the editor knows the session, the pane the bus.
  const same = live.filter(w => w.projectId === last.projectId);
  return {
    projectId: last.projectId,
    collab: same.findLast(w => w.collab)?.collab ?? null,
    bus: same.findLast(w => w.bus)?.bus ?? null,
  };
}

/** Test hook. */
export function resetWorkspacesForTests(): void {
  live.length = 0;
}
