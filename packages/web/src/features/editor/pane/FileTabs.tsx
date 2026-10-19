// The file tab row of the editor pane (DESIGN §2.4 编辑器窗格): 36 high; tabs up to 200 wide with the file
// name, the 6px colour dots of the people in that file (PresenceBadge "dots", up to 3), the "syncing" icon
// of a file shown from its local copy before the server state merged (DESIGN §2.4 离线横幅, last item), and
// a × that shows on hover and on the selected tab. Middle click closes a tab too.
//
// The row subscribes to the project presence itself: presence changes several times a second while people
// work, and only the dots depend on it, so the rest of the pane does not re-render for them.

import type { FileEntry } from '@labtex/shared';
import { RefreshCw, X } from 'lucide-react';
import type { KeyboardEvent } from 'react';
import { usePresenceStates } from '../../../app/contexts.ts';
import type { CollabSession } from '../../../app/contracts.ts';
import { PresenceBadge, Tooltip } from '../../../app/ui/index.ts';
import { peopleInFile } from '../presence/people.ts';

export interface FileTabsProps {
  collab: CollabSession;
  files: readonly FileEntry[];
  openFiles: readonly number[];
  currentFileId: number | null;
  syncing: ReadonlySet<number>;
  selfId: number | null;
  followingId: number | null;
  onSelect(fileId: number): void;
  onClose(fileId: number): void;
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export function FileTabs({ collab, files, openFiles, currentFileId, syncing, selfId, followingId, onSelect, onClose }: FileTabsProps) {
  const presence = usePresenceStates(collab);
  const pathOf = (id: number) => files.find(f => f.id === id)?.path ?? null;

  // Roving focus: ← → move between tabs, Delete closes (WAI-ARIA tabs pattern).
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
    const at = tabs.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    let next = -1;
    if (event.key === 'ArrowRight') next = (at + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (at - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else if (event.key === 'Delete') {
      event.preventDefault();
      onClose(openFiles[at]!);
      return;
    }
    if (next < 0) return;
    event.preventDefault();
    tabs[next]!.focus();
    onSelect(openFiles[next]!);
  };

  return (
    <div className="lt-editor-tabs" role="tablist" aria-label="打开的文件" onKeyDown={onKeyDown}>
      {openFiles.map(id => {
        const path = pathOf(id);
        const name = path ? baseName(path) : '…';
        const selected = id === currentFileId;
        const people = peopleInFile(presence, id, selfId);
        return (
          <div
            key={id}
            className="lt-editor-tab"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            title={path ?? undefined}
            data-selected={selected || undefined}
            data-file-id={id}
            onClick={() => onSelect(id)}
            onAuxClick={event => {
              if (event.button === 1) {
                event.preventDefault();
                onClose(id);
              }
            }}
          >
            <span className="lt-editor-tab-name">{name}</span>
            {people.length > 0 && <PresenceBadge people={people} selfId={selfId} followingId={followingId} variant="dots" />}
            {syncing.has(id) && (
              <Tooltip content="正在与服务器同步…">
                <span className="lt-editor-tab-sync" role="img" aria-label="正在与服务器同步…">
                  <RefreshCw size={12} aria-hidden="true" />
                </span>
              </Tooltip>
            )}
            <button
              type="button"
              className="lt-editor-tab-close"
              aria-label={`关闭 ${name}`}
              tabIndex={-1}
              onClick={event => {
                event.stopPropagation();
                onClose(id);
              }}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
