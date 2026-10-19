// What registerCommentsIntegrations() puts into the shared registries (ARCH §8.4), kept out of index.ts so
// the feature entry exports exactly the fixed names of §8.4 (app/feature-exports.test.ts checks the export list).
//
// The router calls registerCommentsIntegrations() before every workspace page; registering is idempotent
// (the registry replaces entries by id), but replacing the editor extension would make WP7 rebuild its
// extension stack, so entries already present are left alone.
//
// It also marks the paper's thread lists (qk.threads) for the Query cache snapshot (ARCH §8.3): after a
// reload the highlights and cards come from IndexedDB together with the locally stored text (WP0.5's
// local-first files), and the list is refetched in the background.

import { can } from '@labtex/shared';
import type { EditorMenuItem, MenubarItem } from '../../app/contracts.ts';
import { getEditorExtensions, getEditorMenuItems, getMenubarItems, registerEditorExtension, registerEditorMenuItem, registerMenubarItem } from '../../app/registry.ts';
import { registerPersistedQueryKeys } from '../../app/query.ts';
import { T } from '../../app/testids.ts';
import { installCommentEvents } from './events.ts';
import { addCommentCommand, startDraft } from './extension/commands.ts';
import { commentsExtension } from './extension/index.ts';

export const COMMENTS_EXTENSION_ID = 'comments';
/** Query keys kept in the cache snapshot: every paper's thread list (qk.threads(projectId)). */
export const PERSISTED_THREADS_PREFIX = ['threads'] as const;

/** "批注" for a selection (DESIGN §2.5 加批注的浮层: commenter and above). Its id is the §8.10 selector. */
export const addCommentMenuItem: EditorMenuItem = {
  id: T.addComment,
  label: '批注',
  when: ({ hasSelection, role }) => hasSelection && can(role, 'comment.write'),
  run: ({ view, from, to }) => startDraft(view, from, to),
};

/** 插入 → 批注 (DESIGN §2.4 menubar: after a separator, at the end of the menu). */
export const insertCommentMenubarItem: MenubarItem = {
  id: 'comments.add',
  label: '批注',
  group: 100,
  shortcut: 'Mod+Shift+C',
  when: ({ role }) => can(role, 'comment.write'),
  run: ctx => {
    const view = ctx.bus.getView(ctx.fileId);
    if (view) addCommentCommand(ctx.role)(view);
  },
};

let uninstallEvents: (() => void) | null = null;
let unpersist: (() => void) | null = null;

export function registerCommentsIntegrations(): void {
  if (!getEditorExtensions().some(e => e.id === COMMENTS_EXTENSION_ID)) registerEditorExtension(COMMENTS_EXTENSION_ID, commentsExtension);
  if (!getEditorMenuItems().some(i => i.id === addCommentMenuItem.id)) registerEditorMenuItem(addCommentMenuItem);
  if (!getMenubarItems('insert').some(i => i.id === insertCommentMenubarItem.id)) registerMenubarItem('insert', insertCommentMenubarItem);
  uninstallEvents ??= installCommentEvents();
  unpersist ??= registerPersistedQueryKeys([PERSISTED_THREADS_PREFIX]);
}

/** Test helper: removes the SSE handlers and the persisted key so the next registration installs them again. */
export function resetCommentsIntegrationsForTests(): void {
  uninstallEvents?.();
  uninstallEvents = null;
  unpersist?.();
  unpersist = null;
}
