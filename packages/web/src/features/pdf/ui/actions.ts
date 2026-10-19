// Settings the compile menu changes (DESIGN §2.6): the paper's own (PATCH /api/projects/:id — auto compile,
// the quick-preview range) and the reader's (PATCH /api/me — "我不触发自动编译"). Both update the caches at
// once from the response; other people get the change through `project.settings` (data.ts).

import type { PatchProject } from '@labtex/shared';
import { api } from '../../../app/api.ts';
import { qk, queryClient } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { toast } from '../../../app/ui/index.ts';

export async function patchProject(projectId: number, patch: PatchProject): Promise<boolean> {
  try {
    const { project } = await api('PATCH /api/projects/:projectId', { projectId }, patch);
    queryClient.setQueryData(qk.project(projectId), project);
    return true;
  } catch (err) {
    toast({ id: 'pdf-settings', kind: 'error', message: err instanceof Error && err.message ? `没有保存：${err.message}` : '没有保存' });
    return false;
  }
}

/** "我不触发自动编译" = EditorPrefs.autoCompileTrigger false: my open PDF does not count as a viewer. */
export async function setAutoCompileTrigger(on: boolean): Promise<boolean> {
  try {
    const { user } = await api('PATCH /api/me', {}, { editorPrefs: { autoCompileTrigger: on } });
    useSession.getState().setMe(user);
    return true;
  } catch (err) {
    toast({ id: 'pdf-settings', kind: 'error', message: err instanceof Error && err.message ? `没有保存：${err.message}` : '没有保存' });
    return false;
  }
}
