// PATCH /api/me from the settings page (ARCH §4.4 #5). Preferences apply at once: the session store's `me`
// is updated before the request (the theme and motion follow through RequireAuth), replaced by the
// server's answer, and put back if the request fails. Only the latest of several overlapping requests
// writes its answer, so a slow early response cannot undo a later choice.

import type { Api, Me } from '@labtex/shared';
import { useMutation } from '@tanstack/react-query';
import { api } from '../../../app/api.ts';
import { useSession } from '../../../app/stores/session.ts';
import { toast } from '../../../app/ui/index.ts';
import { messageOf } from '../shared/errors.ts';

export type MePatch = Api['PATCH /api/me']['req'];

/** `me` with `patch` applied the way the server applies it (editor preferences are merged). */
export function applyMePatch(me: Me, patch: MePatch): Me {
  return {
    ...me,
    ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
    ...(patch.email !== undefined ? { email: patch.email } : {}),
    ...(patch.colorIndex !== undefined ? { colorIndex: patch.colorIndex } : {}),
    ...(patch.editorPrefs ? { editorPrefs: { ...me.editorPrefs, ...patch.editorPrefs } } : {}),
  };
}

let latest = 0;

export function useUpdateMe(opts: { successMessage?: string } = {}) {
  return useMutation({
    mutationFn: (patch: MePatch) => api('PATCH /api/me', {}, patch),
    onMutate: patch => {
      const seq = ++latest;
      const prev = useSession.getState().me;
      if (prev) useSession.getState().setMe(applyMePatch(prev, patch));
      return { seq, prev };
    },
    onSuccess: (res, _patch, ctx) => {
      if (ctx.seq === latest) useSession.getState().setMe(res.user);
      if (opts.successMessage) toast({ message: opts.successMessage, kind: 'success' });
    },
    onError: (err, _patch, ctx) => {
      if (ctx && ctx.seq === latest && ctx.prev) useSession.getState().setMe(ctx.prev);
      toast({ message: messageOf(err), kind: 'error' });
    },
  });
}
