// SSE handlers of the projects feature (ARCH §5.6, §8.3), installed once when the feature module loads:
// they patch the cached project data and clean up local file copies the user may no longer keep.
//
// A `project.removed` this tab never handled (the feature was not loaded when it came, or no tab was open)
// is caught up with by reconcileLocalCopies, which the module runs once, a little after it loaded.

import type { ProjectDetail } from '@labtex/shared';
import type { QueryClient } from '@tanstack/react-query';
import type { KeyValueStore } from '../../app/kv.ts';
import { queryClient, qk } from '../../app/query.ts';
import { onServerEvent } from '../../app/sse.ts';
import { useSession } from '../../app/stores/session.ts';
import { forgetLocalFiles, forgetLocalProject, pruneLocalFiles, recordedProjects } from './collab/local.ts';
import { sessionsOf } from './collab/session.ts';
import { patchFiles, patchSummary, projectListQuery } from './data.ts';

let installed = false;

export function installProjectEvents(): void {
  if (installed) return;
  installed = true;

  onServerEvent('project.upsert', (ev, qc) => {
    patchSummary(qc, ev.project);
    // Archiving or restoring moves it between the list tabs.
    void qc.invalidateQueries({ queryKey: qk.projects() });
  });

  onServerEvent('project.settings', (ev, qc) => {
    qc.setQueryData<ProjectDetail>(qk.project(ev.projectId), d => (d ? { ...d, settings: ev.settings } : d));
  });

  onServerEvent('project.member', (ev, qc) => {
    // My own role, or the member list of the share dialog: both live in the detail.
    void qc.invalidateQueries({ queryKey: qk.project(ev.projectId) });
    if (ev.userId === useSession.getState().me?.id) void qc.invalidateQueries({ queryKey: qk.projects() });
  });

  onServerEvent('filetree.changed', (ev, qc) => {
    const before = qc.getQueryData<ProjectDetail>(qk.project(ev.projectId));
    patchFiles(qc, ev.projectId, ev.changes);
    const removed = ev.changes.flatMap(c => (c.op === 'remove' ? [c.fileId] : []));
    const me = useSession.getState().me?.id;
    if (me !== undefined && removed.length > 0) {
      const text = new Set(before?.files.filter(f => f.kind === 'text').map(f => f.id) ?? removed);
      void forgetLocalFiles(me, ev.projectId, removed.filter(id => text.has(id)));
    }
  });

  onServerEvent('project.removed', (ev, qc) => {
    const me = useSession.getState().me?.id;
    if (me !== undefined) void dropLocalProject(qc, me, ev.projectId);
    // Gone from the cache (and so from the persisted snapshot); the workspace itself leaves (ProjectPage).
    qc.removeQueries({ queryKey: qk.project(ev.projectId), exact: true });
    void qc.invalidateQueries({ queryKey: qk.projects() });
  });
}

/** Deletes `userId`'s local copies of a project's files: recorded ones, the cached detail's, the open ones. */
function dropLocalProject(qc: QueryClient, userId: number, projectId: number, store?: KeyValueStore): Promise<number[]> {
  const detail = qc.getQueryData<ProjectDetail>(qk.project(projectId));
  // Open sessions close their local copies first: IndexedDB does not delete a database that is open.
  for (const s of sessionsOf(projectId)) s.closeLocalCopies();
  const known = detail?.files.filter(f => f.kind === 'text').map(f => f.id) ?? [];
  const open = sessionsOf(projectId).flatMap(s => s.openFileIds());
  return forgetLocalProject(userId, projectId, [...known, ...open], store);
}

/**
 * Deletes the local copies of papers `userId` can no longer open — neither in the live nor in the archived
 * list (ARCH §5.5: deleted, or access revoked). The lists are fetched fresh, after the record was read, so
 * a paper created and opened meanwhile is in them; papers with a session in this tab are left alone. Throws
 * when the server cannot be asked (offline): then nothing is deleted. Returns the projects cleaned up.
 */
export async function reconcileLocalCopies(qc: QueryClient, userId: number, store?: KeyValueStore): Promise<number[]> {
  const recorded = await recordedProjects(userId, store);
  if (recorded.length === 0) return [];
  const [live, archived] = await Promise.all([
    qc.fetchQuery({ ...projectListQuery('all'), staleTime: 0 }),
    qc.fetchQuery({ ...projectListQuery('archived'), staleTime: 0 }),
  ]);
  const reachable = new Set([...live, ...archived].map(p => p.id));
  const gone = recorded.filter(id => !reachable.has(id) && sessionsOf(id).length === 0);
  for (const id of gone) await dropLocalProject(qc, userId, id, store);
  return gone;
}

/**
 * Deletes `userId`'s local copies of files that are gone from a paper's tree (`detail`, fresh from the
 * server): `filetree.changed` only cleans up in tabs that were open when the file was deleted. Files open in
 * a session of this tab are kept. Returns the file ids deleted.
 */
export function pruneLocalCopies(userId: number, detail: Pick<ProjectDetail, 'id' | 'files'>, store?: KeyValueStore): Promise<number[]> {
  const open = sessionsOf(detail.id).flatMap(s => s.openFileIds());
  return pruneLocalFiles(userId, detail.id, detail.files.map(f => f.id), open, store);
}

/** How long after the feature loaded the local copies are reconciled: off the path of the first page. */
export const RECONCILE_DELAY_MS = 5000;
let reconcileScheduled = false;

/** Runs reconcileLocalCopies once per tab, RECONCILE_DELAY_MS after the call, for the signed-in user. */
export function scheduleLocalReconcile(delayMs = RECONCILE_DELAY_MS): void {
  if (reconcileScheduled || typeof window === 'undefined') return;
  reconcileScheduled = true;
  setTimeout(() => {
    const me = useSession.getState().me?.id;
    if (me === undefined || !navigator.onLine) return;
    reconcileLocalCopies(queryClient, me).catch(() => {
      // Offline or the server busy: the next load tries again.
    });
  }, delayMs);
}
