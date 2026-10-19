// The comments extension of one editor (ARCH §8.7; registered by registerCommentsIntegrations through
// registerEditorExtension, so WP7 adds it to every file it shows):
//   - editor state: where each open thread sits, the draft range, the focused card, and their highlight;
//   - the resolver that places this file's threads (and completes ?thread= links);
//   - the review column in the scrollDOM (230 open, a 24 px strip closed);
//   - the floating "批注 / 发到频道" bar for selections;
//   - keys: Ctrl/⌘+Shift+C adds a comment, Mod+J opens or closes the panel (DESIGN §6.3).
// The factory builds a fresh set per call: each call is one file in one view.

import { can } from '@labtex/shared';
import type { Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import type { EditorExtContext } from '../../../app/contracts.ts';
import { ViewBridge } from './bridge.ts';
import { reviewColumn } from './column.tsx';
import { addCommentCommand, togglePanelCommand } from './commands.ts';
import { resolverPlugin } from './resolver.ts';
import { commentsState } from './state.ts';
import { addCommentTooltip } from './tooltip.tsx';
import { useComments } from '../store.ts';

/** Shortcuts of DESIGN §6.3 (加批注, 打开 / 关闭批注面板). */
export const ADD_COMMENT_KEY = 'Mod-Shift-c';
export const TOGGLE_PANEL_KEY = 'Mod-j';

/** Viewers get no add-comment binding at all, so the browser keeps the key (Chrome: inspect element). */
export function commentsKeymap(role: EditorExtContext['role'], fileId?: number): Extension {
  return keymap.of([
    ...(can(role, 'comment.write') ? [{ key: ADD_COMMENT_KEY, run: addCommentCommand(role), preventDefault: true }] : []),
    { key: TOGGLE_PANEL_KEY, run: togglePanelCommand(fileId), preventDefault: true },
  ]);
}

export function commentsExtension(ctx: EditorExtContext): Extension {
  // The panel's remembered open state is per paper.
  useComments.getState().enterProject(ctx.projectId);
  const bridge = new ViewBridge(ctx);
  return [
    commentsState,
    resolverPlugin(bridge),
    reviewColumn(bridge),
    addCommentTooltip(bridge),
    commentsKeymap(ctx.role, ctx.fileId),
  ];
}
