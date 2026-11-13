// The workspace's own menubar items (DESIGN §2.4 菜单栏; ARCH §8.4 registerMenubarItem) and the commands
// behind them. Other features add theirs to the same menus (WP7: 字数统计, edit / insert / format; WP8:
// 插入 → 批注). An item only gets an EditorExtContext, so these run through the projects store.

import { BINARY, can, type ProjectDetail } from '@labtex/shared';
import type { MenubarItem, MenubarMenu } from '../../../app/contracts.ts';
import { links, navigate } from '../../../app/links.ts';
import { queryClient, qk } from '../../../app/query.ts';
import { registerMenubarItem } from '../../../app/registry.ts';
import { useWorkspace, type WorkspaceCommand, type WorkspaceLayout } from '../store.ts';

export type ProjectCommandId =
  | 'new-file' | 'new-folder' | 'upload' | 'history' | 'download-zip' | 'download-pdf' | 'settings' | 'git'
  | 'layout-split' | 'layout-editor' | 'layout-pdf' | 'toggle-chat';

/** Runs a workspace command for `projectId` (menubar items, the title menu, tests). */
export function runProjectCommand(projectId: number, id: ProjectCommandId): void {
  const ws = useWorkspace.getState();
  const send = (c: WorkspaceCommand) => {
    if (c === 'new-file' || c === 'new-folder' || c === 'upload') ws.setPrefs({ railTab: 'files', railOpen: true });
    ws.send(c);
  };
  const layout = (l: WorkspaceLayout) => ws.setPrefs({ layout: l });
  switch (id) {
    case 'new-file': return send('new-file');
    case 'new-folder': return send('new-folder');
    case 'upload': return send('upload');
    case 'settings': return send('settings');
    case 'git': return send('git');
    case 'history': return navigate(links.history(projectId));
    case 'download-zip': return void window.open(BINARY.projectZip(projectId), '_blank', 'noopener');
    case 'download-pdf': {
      const url = latestPdfUrl(projectId);
      if (url) window.open(url, '_blank', 'noopener');
      return;
    }
    case 'layout-split': return layout('split');
    case 'layout-editor': return layout('editor');
    case 'layout-pdf': return layout('pdf');
    case 'toggle-chat': return ws.setPrefs({ chatOpen: !(ws.prefs.chatOpen ?? true) });
  }
}

/** The PDF of the latest build in the cache (WP9 keeps qk.compile current), if it has one. */
export function latestPdfUrl(projectId: number): string | null {
  const c = queryClient.getQueryData<{ build: { buildId: string; hasPdf: boolean } | null }>(qk.compile(projectId));
  return c?.build?.hasPdf ? BINARY.artifact(projectId, c.build.buildId, 'output.pdf') : null;
}

const writes = (ctx: { role: Parameters<typeof can>[0] }) => {
  const d = queryClient.getQueryData<ProjectDetail>(qk.project(useWorkspace.getState().projectId ?? -1));
  return can(ctx.role, 'file.write', { archived: d?.archived ?? false });
};

function item(id: ProjectCommandId, label: string, group: number, extra: Partial<MenubarItem> = {}): MenubarItem {
  return { id: `projects.${id}`, label, group, run: ctx => runProjectCommand(ctx.projectId, id), ...extra };
}

export const PROJECT_MENUBAR: ReadonlyArray<[MenubarMenu, MenubarItem]> = [
  ['file', item('new-file', '新建文件', 1, { when: writes })],
  ['file', item('new-folder', '新建文件夹', 1, { when: writes })],
  ['file', item('upload', '上传', 1, { when: writes })],
  ['file', item('history', '历史', 2)],
  ['file', item('download-pdf', '下载 PDF', 3)],
  ['file', item('download-zip', '下载源码 zip', 3)],
  ['file', item('git', 'Git 克隆与推送…', 3)],
  ['file', item('settings', '论文设置', 4)],
  ['view', item('layout-split', '分屏', 1)],
  ['view', item('layout-editor', '仅编辑器', 1)],
  ['view', item('layout-pdf', '仅 PDF', 1)],
  ['view', item('toggle-chat', '显示 / 隐藏讨论栏', 2)],
];

/** `projects.<command>` → the command, for items run without an editor context (no file open yet). */
export function projectCommandOf(itemId: string): ProjectCommandId | null {
  return itemId.startsWith('projects.') ? (itemId.slice('projects.'.length) as ProjectCommandId) : null;
}

let registered = false;
export function registerProjectMenubar(): void {
  if (registered) return;
  registered = true;
  for (const [menu, entry] of PROJECT_MENUBAR) registerMenubarItem(menu, entry);
}
