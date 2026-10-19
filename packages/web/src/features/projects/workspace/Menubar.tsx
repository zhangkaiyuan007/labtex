// The workspace menubar (DESIGN §2.4 菜单栏): 文件 编辑 插入 视图 格式, each a Menu of the items features
// registered (app/registry.ts), grouped with separators, filtered by `when`. Triggers 28 high, 13/20,
// padding 0 8, radius 6. Items run with the EditorExtContext of the current file; before any file is open
// only the workspace's own items (no editor needed) are enabled. `compact` (600–899) folds the five menus
// into one ⋯ menu with a title per menu.

import type { ProjectRole } from '@labtex/shared';
import { MoreHorizontal } from 'lucide-react';
import type { EditorExtContext, MenubarMenu } from '../../../app/contracts.ts';
import { groupMenubarItems, useMenubarItems, type RegisteredMenubarItem } from '../../../app/registry.ts';
import { IconButton, Menu, type MenuEntry } from '../../../app/ui/index.ts';
import { projectCommandOf, runProjectCommand } from './commands.ts';

export const MENUS: ReadonlyArray<{ menu: MenubarMenu; label: string }> = [
  { menu: 'file', label: '文件' },
  { menu: 'edit', label: '编辑' },
  { menu: 'insert', label: '插入' },
  { menu: 'view', label: '视图' },
  { menu: 'format', label: '格式' },
];

export interface MenubarProps {
  projectId: number;
  role: ProjectRole | null;
  /** The context of the current file; null while none is open. */
  ctx: EditorExtContext | null;
  hasSelection(): boolean;
  compact?: boolean;
}

function entriesOf(items: readonly RegisteredMenubarItem[], p: MenubarProps): MenuEntry[] {
  const role = p.role ?? 'viewer';
  const visible = items.filter(i => !i.when || i.when({ role, hasSelection: p.hasSelection() }));
  const out: MenuEntry[] = [];
  for (const group of groupMenubarItems(visible)) {
    if (out.length > 0) out.push({ type: 'separator' });
    for (const i of group) {
      const own = projectCommandOf(i.id);
      out.push({
        id: i.id,
        label: i.label,
        ...(i.shortcut ? { shortcut: i.shortcut } : {}),
        disabled: p.ctx === null && own === null,
        onSelect: () => {
          if (p.ctx) i.run(p.ctx);
          else if (own) runProjectCommand(p.projectId, own);
        },
      });
    }
  }
  return out;
}

export function Menubar(p: MenubarProps) {
  const items = {
    file: useMenubarItems('file'),
    edit: useMenubarItems('edit'),
    insert: useMenubarItems('insert'),
    view: useMenubarItems('view'),
    format: useMenubarItems('format'),
  } satisfies Record<MenubarMenu, readonly RegisteredMenubarItem[]>;

  if (p.compact) {
    const all: MenuEntry[] = [];
    for (const { menu, label } of MENUS) {
      const entries = entriesOf(items[menu], p);
      if (entries.length === 0) continue;
      all.push({ type: 'label', label }, ...entries);
    }
    return (
      <Menu items={all} label="菜单">
        <IconButton size="sm" label="菜单" icon={<MoreHorizontal size={18} />} />
      </Menu>
    );
  }

  return (
    <nav className="lt-menubar" aria-label="菜单栏">
      {MENUS.map(({ menu, label }) => {
        const entries = entriesOf(items[menu], p);
        return (
          <Menu key={menu} items={entries} label={label}>
            <button type="button" className="lt-menubar-trigger" disabled={entries.length === 0} data-testid={`menubar-${menu}`}>
              {label}
            </button>
          </Menu>
        );
      })}
    </nav>
  );
}
