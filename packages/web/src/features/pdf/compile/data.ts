// Compile state on the client (ARCH §6.2, §8.3, §8.6). The server is the only source of truth:
//
//   GET /api/projects/:id/compile  → { build, job, state, worker }, cached under qk.compile(projectId)
//   compile.job / compile.build / compile.state / worker.status (SSE) → patch that entry in place
//   project.settings (SSE)        → patch qk.project(projectId).settings (includeOnly banner, menu)
//
// Three details make this robust:
// - An event that arrives while the GET is in flight would be overwritten by the older response. Every
//   handled event is recorded with a sequence number, and the fetch re-applies the ones newer than its
//   start (applyEventsSince).
// - The handlers live in this lazily loaded module. An entry fetched before they were installed (a
//   hover prefetch on a channel page, §8.13) may have missed events, so it counts as stale once; entries
//   fetched afterwards are kept current by the events (a resync invalidates everything anyway).
// - The PDF on screen follows the events too (store.pdfBuild). When events were lost (`resync`: the laptop
//   slept past the server's replay buffer), this module's own refetch brings the newest PDF build, and
//   panes not on screen forget theirs, so they resolve it again from the server when they mount.

import {
  BINARY,
  type BuildView,
  type CompileAccepted,
  type CompileJobView,
  type CompileStateView,
  type ProjectDetail,
  type ProjectSettings,
} from '@labtex/shared';
import type { QueryClient } from '@tanstack/react-query';
import { api, apiWith } from '../../../app/api.ts';
import { qk } from '../../../app/query.ts';
import { onResync, onServerEvent } from '../../../app/sse.ts';
import type { CompileSnapshot } from '../local-types.ts';
import { usePdfStore } from '../store.ts';

// ---------------------------------------------------------------------------------------------------
// Event bookkeeping
// ---------------------------------------------------------------------------------------------------

interface Stamped<T> { seq: number; value: T }
interface RecentEvents {
  job?: Stamped<CompileJobView | null>;
  build?: Stamped<BuildView>;
  state?: Stamped<CompileStateView>;
}

let seq = 0;
let workerEvent: Stamped<'up' | 'down'> | null = null;
const recent = new Map<number, RecentEvents>();
/** When the handlers were installed (Date.now()); entries older than that may have missed events. */
let installedAt = Number.POSITIVE_INFINITY;

function record<K extends keyof RecentEvents>(projectId: number, key: K, value: NonNullable<RecentEvents[K]>['value']): void {
  const r = recent.get(projectId) ?? {};
  (r as Record<string, Stamped<unknown>>)[key] = { seq: ++seq, value };
  recent.set(projectId, r);
}

/** The current event sequence number (a fetch remembers it before it starts). */
export function eventSeq(): number {
  return seq;
}

/** Overlays the events newer than `since` on a fetched snapshot. */
export function applyEventsSince(projectId: number, snap: CompileSnapshot, since: number): CompileSnapshot {
  const r = recent.get(projectId);
  let out = snap;
  if (r?.job && r.job.seq > since) out = { ...out, job: r.job.value };
  if (r?.build && r.build.seq > since) out = { ...out, build: r.build.value };
  if (r?.state && r.state.seq > since) out = { ...out, state: r.state.value };
  if (workerEvent && workerEvent.seq > since) out = { ...out, worker: workerEvent.value };
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------------------------------

/**
 * GET …/compile with the events that arrived meanwhile applied. The result is never older than anything an
 * event or a POST answer delivered, so its latest build, when it has a PDF, is the one to show — this is
 * how a newer PDF reaches the viewer after events were lost.
 */
export async function fetchCompile(projectId: number, signal?: AbortSignal): Promise<CompileSnapshot> {
  const since = seq;
  const snap = applyEventsSince(projectId, await apiWith('GET /api/projects/:projectId/compile', { projectId }, { signal }), since);
  if (snap.build && hasPdfFile(snap.build)) usePdfStore.getState().setPdfBuild(projectId, snap.build);
  return snap;
}

/** useQuery options for qk.compile(projectId); the same queryFn WP2's prefetch may have used. */
export function compileQuery(projectId: number) {
  return {
    queryKey: qk.compile(projectId),
    queryFn: ({ signal }: { signal: AbortSignal }) => fetchCompile(projectId, signal),
    // Kept current by SSE; only an entry from before the handlers existed is refetched on mount.
    staleTime: (q: { state: { dataUpdatedAt: number } }) => (q.state.dataUpdatedAt < installedAt ? 0 : Number.POSITIVE_INFINITY),
  } as const;
}

/** useQuery options for qk.project(projectId): ProjectDetail, the shape WP3 stores there. */
export function projectQuery(projectId: number) {
  return {
    queryKey: qk.project(projectId),
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<ProjectDetail> =>
      (await apiWith('GET /api/projects/:projectId', { projectId }, { signal })).project,
  } as const;
}

/** Whether a build produced a PDF the viewer can load. */
export function hasPdfFile(build: BuildView): boolean {
  return build.hasPdf && build.artifacts.includes('output.pdf');
}

/**
 * The newest build that has a PDF, when the latest result has none (a failed build is the latest one,
 * and the viewer keeps showing the last good PDF): from GET …/builds, newest first.
 */
export async function findLatestPdfBuild(projectId: number): Promise<BuildView | null> {
  const { builds } = await api('GET /api/projects/:projectId/builds', { projectId }, { limit: 20 });
  return builds.find(hasPdfFile) ?? null;
}

export function pdfUrl(build: BuildView): string {
  return BINARY.artifact(build.projectId, build.buildId, 'output.pdf');
}

// ---------------------------------------------------------------------------------------------------
// Patching (shared by the SSE handlers and the POST …/compile response)
// ---------------------------------------------------------------------------------------------------

export function patchCompile(qc: QueryClient, projectId: number, patch: Partial<CompileSnapshot>): void {
  qc.setQueryData<CompileSnapshot>(qk.compile(projectId), old => (old ? { ...old, ...patch } : old));
}

/** A new build: the latest result everywhere, and the PDF to show when it has one. */
export function applyBuild(qc: QueryClient, build: BuildView): void {
  patchCompile(qc, build.projectId, { build });
  qc.setQueryData<BuildView[]>(qk.builds(build.projectId), old =>
    old ? [build, ...old.filter(b => b.buildId !== build.buildId)] : old,
  );
  if (hasPdfFile(build)) usePdfStore.getState().setPdfBuild(build.projectId, build);
}

/** Applies the answer to POST …/compile at once (the matching SSE event follows and changes nothing). */
export function applyAccepted(qc: QueryClient, projectId: number, res: CompileAccepted): void {
  if (res.status === 'cached') {
    record(projectId, 'build', res.build);
    applyBuild(qc, res.build);
  } else {
    record(projectId, 'job', res.job);
    patchCompile(qc, projectId, { job: res.job });
  }
}

/**
 * After a resync (events were lost), a PDF the store remembers for a pane that is not on screen may be
 * stale, and nothing would correct it: the next mount may find a cache entry another feature already
 * refetched. Such panes forget it and resolve the PDF afresh when they mount (ui/hooks.ts). The pane on
 * screen keeps its PDF; its query observer refetches through fetchCompile, which brings the newest.
 */
export function forgetUnshownPdfs(): void {
  const store = usePdfStore.getState();
  for (const [id, p] of Object.entries(store.projects)) {
    if (p.pdfBuild && p.shownBuildId === null) store.patch(Number(id), { pdfBuild: null, loadError: null });
  }
}

function patchSettings(qc: QueryClient, projectId: number, settings: ProjectSettings): void {
  qc.setQueryData<ProjectDetail>(qk.project(projectId), old => (old ? { ...old, settings } : old));
}

// ---------------------------------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------------------------------

let uninstall: (() => void) | null = null;

/** Registers the compile event handlers once (index.ts calls it when the module loads). */
export function installCompileEvents(now: () => number = Date.now): () => void {
  if (uninstall) return uninstall;
  installedAt = now();
  const offs = [
    onServerEvent('compile.job', (ev, qc) => {
      record(ev.projectId, 'job', ev.job);
      patchCompile(qc, ev.projectId, { job: ev.job });
    }),
    onServerEvent('compile.build', (ev, qc) => {
      record(ev.projectId, 'build', ev.build);
      applyBuild(qc, ev.build);
    }),
    onServerEvent('compile.state', (ev, qc) => {
      record(ev.projectId, 'state', ev.state);
      patchCompile(qc, ev.projectId, { state: ev.state });
    }),
    onServerEvent('worker.status', (ev, qc) => {
      workerEvent = { seq: ++seq, value: ev.status };
      qc.setQueriesData<CompileSnapshot>({ queryKey: ['compile'] }, old => (old ? { ...old, worker: ev.status } : old));
    }),
    onServerEvent('project.settings', (ev, qc) => patchSettings(qc, ev.projectId, ev.settings)),
    onResync(forgetUnshownPdfs),
  ];
  uninstall = () => {
    for (const off of offs) off();
    uninstall = null;
    installedAt = Number.POSITIVE_INFINITY;
  };
  return uninstall;
}

/** Test hook: forgets the recorded events. */
export function resetCompileEventsForTests(): void {
  uninstall?.();
  recent.clear();
  workerEvent = null;
  seq = 0;
}
