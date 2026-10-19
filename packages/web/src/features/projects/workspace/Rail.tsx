// Workspace rail, 40 (DESIGN §2.4 工作区 rail): 文件 / 搜索 / 批注 on top, 论文设置 ⚙ and 快捷键 ? at the
// bottom; 32×32 tabs, 20px icons, 4 apart. The selected tab with its panel open: --lt-bg-selected, accent
// icon and a 3×20 accent bar on the left edge. Clicking the selected tab folds the panel (ProjectPage decides:
// inline panel from 1200 up, an overlay below).

import type { CommentThread } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { FolderTree, HelpCircle, MessageSquareText, Search, Settings } from 'lucide-react';
import { qk } from '../../../app/query.ts';
import { Badge, IconButton } from '../../../app/ui/index.ts';
import type { RailTab } from '../store.ts';

const TABS: ReadonlyArray<{ tab: RailTab; label: string; icon: typeof FolderTree; shortcut?: string }> = [
  { tab: 'files', label: '文件', icon: FolderTree },
  { tab: 'search', label: '搜索', icon: Search, shortcut: 'Mod+Shift+F' },
  { tab: 'comments', label: '批注', icon: MessageSquareText },
];

export function Rail({ projectId, currentFileId, selected, onSelect, onSettings, onShortcuts }: {
  projectId: number;
  currentFileId: number | null;
  /** The tab whose panel is showing (null: folded). */
  selected: RailTab | null;
  onSelect(tab: RailTab): void;
  onSettings(): void;
  onShortcuts(): void;
}) {
  // Unresolved comments of the current file (WP8 keeps qk.threads current; read from the cache only).
  const threads = useQuery({ queryKey: qk.threads(projectId), enabled: false });
  const open = (threads.data as CommentThread[] | undefined)?.filter(t => t.resolvedAt === null && t.fileId === currentFileId).length ?? 0;

  return (
    <nav className="lt-ws-rail" aria-label="工作区">
      <div className="lt-ws-rail-group" role="tablist" aria-orientation="vertical">
        {TABS.map(({ tab, label, icon: Icon, shortcut }) => {
          const isSelected = selected === tab;
          return (
            <IconButton
              key={tab}
              role="tab"
              aria-selected={isSelected}
              data-selected={isSelected || undefined}
              className="lt-ws-rail-tab"
              size="md"
              label={label}
              shortcut={shortcut}
              icon={<Icon size={20} />}
              tooltipPlacement="right"
              badge={tab === 'comments' && open > 0 ? <Badge count={open} label={`${open} 条未解决的批注`} /> : undefined}
              onClick={() => onSelect(tab)}
            />
          );
        })}
      </div>
      <div className="lt-ws-rail-group">
        <IconButton className="lt-ws-rail-tab" size="md" label="论文设置" icon={<Settings size={20} />} tooltipPlacement="right" onClick={onSettings} />
        <IconButton className="lt-ws-rail-tab" size="md" label="快捷键" shortcut="?" icon={<HelpCircle size={20} />} tooltipPlacement="right" onClick={onShortcuts} />
      </div>
    </nav>
  );
}
