// WP7 entry (ARCH §8.4): the editor feature's fixed exports. ProjectPage (WP3) imports this module, creates
// the bus with createEditorBus() and provides it through EditorBusContext, then renders EditorPane and
// OutlinePanel inside its layout.
//
// Loading the module registers the editor's menubar items (文件 → 字数统计; 编辑, 插入, 格式), so they are in
// the registry before the workspace's menubar renders. Registration is idempotent.

import type { EditorModule } from '../../app/contracts.ts';
import { createEditorBus } from './bus.ts';
import { EditorPane } from './EditorPane.tsx';
import { registerEditorMenubar } from './menubar.ts';
import { OutlinePanel } from './OutlinePanel.tsx';

registerEditorMenubar();

export { createEditorBus, EditorPane, OutlinePanel };

// Checked against the module interface the router uses (a renamed export fails here as well).
const _module: EditorModule = { EditorPane, OutlinePanel, createEditorBus };
void _module;
