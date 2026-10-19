// React glue shared by the PDF pane's components.

import { can, type ProjectAction, type ProjectDetail } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { useSession } from '../../../app/stores/session.ts';
import { compileQuery, findLatestPdfBuild, hasPdfFile, projectQuery } from '../compile/data.ts';
import type { CompileSnapshot } from '../local-types.ts';
import { projectPdf, usePdfStore } from '../store.ts';

/** The current time, refreshed every `intervalMs` while `active` (countdowns, elapsed times). */
export function useNow(intervalMs: number, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, active]);
  return now;
}

export function useCompileSnapshot(projectId: number): CompileSnapshot | undefined {
  return useQuery(compileQuery(projectId)).data;
}

export function useProjectDetail(projectId: number): ProjectDetail | undefined {
  return useQuery(projectQuery(projectId)).data;
}

/** Whether the current user may do `action` in the project (hides or disables controls; §4.3). */
export function useCan(project: ProjectDetail | undefined, action: ProjectAction): boolean {
  const allowFull = useSession(s => s.publicSettings?.compile.allowFullShellEscape);
  const editorsCanInvite = useSession(s => s.publicSettings?.limits.editorsCanInvite);
  if (!project) return false;
  return can(project.myRole, action, { archived: project.archived, allowFullShellEscape: allowFull, editorsCanInvite });
}

/** Display names for "张三 触发": the current user is "我", unknown ids "用户 #id". */
export function useNameOf(): (userId: number) => string {
  const users = useSession(s => s.users);
  const meId = useSession(s => s.me?.id ?? null);
  return useCallback((id: number) => (id === meId ? '我' : (users.get(id)?.displayName ?? `用户 #${id}`)), [users, meId]);
}

/**
 * Makes sure the store knows a build with a PDF when it knows none yet: the latest result when it has one,
 * otherwise the newest such build from the build list (the viewer keeps showing the last good PDF after a
 * failure). Once the store has one, events, POST answers and this feature's own fetches keep it current
 * (compile/data.ts); a snapshot another feature fetched may be older than an event and is not trusted
 * to replace it.
 */
export function useResolvePdfBuild(projectId: number, snapshot: CompileSnapshot | undefined): void {
  const known = usePdfStore(s => s.projects[projectId]?.pdfBuild ?? null);
  const latest = snapshot?.build ?? null;
  useEffect(() => {
    if (!snapshot || known) return;
    if (latest && hasPdfFile(latest)) {
      usePdfStore.getState().setPdfBuild(projectId, latest);
      return;
    }
    if (!latest) return;   // never compiled: nothing to look for
    let cancelled = false;
    findLatestPdfBuild(projectId).then(
      b => {
        // An event may have delivered a newer PDF meanwhile; it wins.
        if (!cancelled && b && !projectPdf(projectId).pdfBuild) usePdfStore.getState().setPdfBuild(projectId, b);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [projectId, snapshot, known, latest]);
}
