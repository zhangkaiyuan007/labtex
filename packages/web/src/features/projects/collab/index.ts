// createCollabSession (ARCH §5.5, §8.4): the real session for the signed-in user — Hocuspocus over
// ws(s)://<origin>/collab with the session cookie, local copies in IndexedDB, the role from the cached
// ProjectDetail until the server has answered.

import { awarenessColors, type ProjectDetail } from '@labtex/shared';
import type { CollabSession } from '../../../app/contracts.ts';
import { queryClient, qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { toast } from '../../../app/ui/index.ts';
import { claimLocalFile, indexedDbLocalStore } from './local.ts';
import { CollabSessionImpl, readOnlyFromDetail } from './session.ts';
import { collabUrl, hocuspocusTransport } from './transport.ts';

export { CollabSessionImpl, readOnlyFromDetail, sessionsOf } from './session.ts';

export function createCollabSession(projectId: number): CollabSession {
  const me = useSession.getState().me;
  if (!me) throw new Error('createCollabSession needs a signed-in user');
  const reloadProject = () => void queryClient.invalidateQueries({ queryKey: qk.project(projectId) });
  return new CollabSessionImpl(projectId, {
    userId: me.id,
    user: { id: me.id, name: me.displayName, colorIndex: me.colorIndex, ...awarenessColors(me.colorIndex) },
    transport: hocuspocusTransport({ url: collabUrl() }),
    local: indexedDbLocalStore(),
    claimLocalCopy: fileId => claimLocalFile(me.id, projectId, fileId),
    readOnlyHint: () => readOnlyFromDetail(queryClient.getQueryData(qk.project(projectId))),
    // A role change shows up as a new scope after the server reconnected the socket: reload the project so
    // the editor re-reads FileHandle.readOnly. A refused document (access gone) makes the page find out too.
    onScopeChange: reloadProject,
    onDenied: reloadProject,
    onDiscarded: (fileId, text) => discardedNotice(projectId, fileId, text),
  });
}

/**
 * The server refused local changes of a file that is read-only for me now (they were typed offline, or just
 * before my role changed or the paper was archived): the file shows the server's text again, and the text I
 * had is offered once, so nothing disappears without a word.
 */
export function discardedNotice(projectId: number, fileId: number, text: string): void {
  const detail = queryClient.getQueryData<ProjectDetail>(qk.project(projectId));
  const path = detail?.files.find(f => f.id === fileId)?.path ?? '这个文件';
  const why = detail?.archived ? '这篇论文已归档' : '你现在对这篇论文只有查看权限';
  toast({
    kind: 'error',
    id: `lt-discarded-${fileId}`,
    message: `${why}，${path} 里没保存到服务器的修改已撤回`,
    action: {
      label: '复制我的版本',
      onClick: () => {
        void navigator.clipboard?.writeText(text).then(
          () => toast({ kind: 'success', message: '已复制，可以发给有编辑权限的人' }),
          () => toast({ kind: 'error', message: '复制失败' }),
        );
      },
    },
  });
}
