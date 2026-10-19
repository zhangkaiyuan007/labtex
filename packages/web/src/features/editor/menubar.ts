// The editor's items of the workspace menubar (DESIGN §2.4 菜单栏; WP3 renders it from the registry):
//   文件   字数统计 (group 2, next to 历史)
//   编辑   撤销 重做 │ 查找 全选
//   插入   行内公式 行间公式 figure 环境 table 环境 引用 链接 交叉引用 (批注 is WP8's, group 2)
//   格式   粗体 斜体 │ 无序列表 有序列表 增加缩进 减少缩进 │ 节标题 · 章 / 节 / 小节 / …
// MenubarItem has no submenus, so 格式 → 节标题 ▸ is flattened into its own group with "节标题 · " labels.
//
// An item runs on the view of ctx.fileId, which it asks the bus for (EditorBus.getView): the menubar knows
// only the EditorExtContext WP3 hands it.

import { can } from '@labtex/shared';
import type { EditorExtContext, MenubarItem, MenubarMenu } from '../../app/contracts.ts';
import { registerMenubarItem } from '../../app/registry.ts';
import { ACTIONS, runAction, SECTION_LEVELS, sectionAction, type EditorAction } from './actions.ts';
import { useEditorStore } from './store.ts';

const canWrite = (ctx: { role: Parameters<typeof can>[0] }) => can(ctx.role, 'file.write');

function item(action: EditorAction, group: number, label = action.label): MenubarItem {
  return {
    id: `editor.${action.id}`,
    label,
    group,
    ...(action.shortcut ? { shortcut: action.shortcut } : {}),
    ...(action.writes ? { when: canWrite } : {}),
    run(ctx: EditorExtContext) {
      const view = ctx.bus.getView(ctx.fileId);
      if (view) runAction(action, view);
    },
  };
}

/** Every editor menubar item, by menu (exported for tests). */
export function editorMenubarItems(): [MenubarMenu, MenubarItem][] {
  const out: [MenubarMenu, MenubarItem][] = [];
  const add = (menu: MenubarMenu, ...items: MenubarItem[]) => items.forEach(i => out.push([menu, i]));

  add('file', {
    id: 'editor.word-count',
    label: '字数统计',
    group: 2,
    run: ctx => useEditorStore.getState().openWordCount(ctx.fileId),
  });
  add('edit', item(ACTIONS.undo, 1), item(ACTIONS.redo, 1), item(ACTIONS.find, 2), item(ACTIONS.selectAll, 2));
  add(
    'insert',
    item(ACTIONS.inlineMath, 1),
    item(ACTIONS.displayMath, 1),
    item(ACTIONS.figure, 1),
    item(ACTIONS.table, 1),
    item(ACTIONS.cite, 1),
    item(ACTIONS.link, 1),
    item(ACTIONS.ref, 1),
  );
  add(
    'format',
    item(ACTIONS.bold, 1),
    item(ACTIONS.italic, 1),
    item(ACTIONS.bulletList, 2),
    item(ACTIONS.numberedList, 2),
    item(ACTIONS.indentMore, 2),
    item(ACTIONS.indentLess, 2),
    ...SECTION_LEVELS.map(level => item(sectionAction(level), 3, `节标题 · ${level.label}`)),
  );
  return out;
}

/** Registers the items (idempotent: the registry replaces entries by id). */
export function registerEditorMenubar(): void {
  for (const [menu, entry] of editorMenubarItems()) registerMenubarItem(menu, entry);
}
