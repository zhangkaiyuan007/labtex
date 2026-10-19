// The changed-files column (DESIGN §2.7, 240 wide): "3 个文件 · +1,318 −257", then one row per file with
// its status letter, path and line counts. A listbox: ↑ ↓ move, the selected file is shown in the diff.

import type { FileDiff } from '@labtex/shared';
import { useRef, type KeyboardEvent } from 'react';
import { fileChurn, formatChurn } from './format.ts';

export interface ChangedFilesProps {
  files: readonly FileDiff[];
  selected: string | null;
  onSelect(path: string): void;
}

const STATUS_LABELS: Readonly<Record<FileDiff['status'], string>> = { A: '新增', M: '修改', D: '删除', R: '改名' };

/** Header line of the column. */
export function filesSummary(files: readonly FileDiff[]): string {
  let additions = 0;
  let deletions = 0;
  for (const f of files) {
    const c = fileChurn(f);
    additions += c.additions;
    deletions += c.deletions;
  }
  const churn = formatChurn(additions, deletions);
  return churn ? `${files.length} 个文件 · ${churn}` : `${files.length} 个文件`;
}

export function ChangedFiles({ files, selected, onSelect }: ChangedFilesProps) {
  const list = useRef<HTMLUListElement>(null);
  const current = Math.max(0, files.findIndex(f => f.path === selected));

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (step === 0 || files.length === 0) return;
    e.preventDefault();
    const next = files[Math.min(files.length - 1, Math.max(0, current + step))]!;
    onSelect(next.path);
    list.current?.querySelector<HTMLElement>(`[data-index="${files.indexOf(next)}"]`)?.scrollIntoView({ block: 'nearest' });
  };

  return (
    <nav className="lt-history-files" aria-label="改动的文件">
      <div className="lt-history-files-head">{filesSummary(files)}</div>
      <ul ref={list} role="listbox" aria-label="改动的文件" tabIndex={0} className="lt-history-files-list" onKeyDown={onKeyDown}
          aria-activedescendant={files.length > 0 ? `lt-history-file-${current}` : undefined}>
        {files.map((f, i) => {
          const churn = fileChurn(f);
          const text = f.binary || f.tooLarge ? '' : formatChurn(churn.additions, churn.deletions);
          return (
            <li key={`${f.oldPath ?? ''}\u0000${f.path}`} id={`lt-history-file-${i}`} role="option" aria-selected={i === current}
                data-index={i} className="lt-history-file" onClick={() => onSelect(f.path)} title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
              <span className="lt-history-file-status" data-status={f.status} aria-label={STATUS_LABELS[f.status]}>{f.status}</span>
              <span className="lt-history-file-path">{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}</span>
              {text && <span className="lt-history-churn">{text}</span>}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
