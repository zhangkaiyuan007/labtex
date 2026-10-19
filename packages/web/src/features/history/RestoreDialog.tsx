// RestoreDialog (DESIGN §2.7 [恢复到此版本], ARCH §11 WP6): restore the whole paper to a snapshot, or
// only the files ticked in the list of what differs between that snapshot and now. Restoring never
// loses anything: the server saves the current state first ('pre-restore') and the result is a new
// snapshot ('restore'), both in the history.
//
// The diff endpoint only compares snapshots, and edits that are not in one yet — typically the file the
// user just broke and wants back — would be missing from the list. So the first time the file list is
// wanted the dialog takes a snapshot, and "now" is that snapshot (or the newest one, when the snapshot
// finds nothing new: the server then creates nothing). This does not trust the list's cached
// dirtySince, which is not refreshed while someone edits in another tab. The server's 'pre-restore'
// snapshot then finds nothing new, so the history gets no extra entry.

import type { CommitView, FileDiff } from '@labtex/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Button, Dialog, Skeleton, toast } from '../../app/ui/index.ts';
import { errorText, restoreVersion, takeSnapshot, useDiff } from './data.ts';
import { formatMoment, shortSha } from './format.ts';

export interface RestoreDialogProps {
  projectId: number;
  commit: CommitView;
  /** The newest snapshot: "now" when taking a snapshot finds nothing new. */
  head: string;
  onClose(): void;
  /** Called with the new 'restore' snapshot. */
  onRestored(commit: CommitView): void;
}

/** The paths a partial restore sends for one differing file (a rename involves both names). */
export function restorePaths(f: FileDiff): string[] {
  return f.status === 'R' && f.oldPath ? [f.oldPath, f.path] : [f.path];
}

/** What restoring does to one file, seen from the snapshot (`diff(snapshot → now)`). */
function effect(f: FileDiff): string {
  switch (f.status) {
    case 'A': return `${f.path}（这个版本里没有，恢复后删除）`;
    case 'D': return `${f.path}（恢复后重新出现）`;
    case 'R': return `${f.path} → ${f.oldPath}（改回原来的名字）`;
    default: return f.path;
  }
}

export function RestoreDialog({ projectId, commit, head, onClose, onRestored }: RestoreDialogProps) {
  const qc = useQueryClient();
  const [scope, setScope] = useState<'all' | 'some'>('all');
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  // Unsnapshotted edits are captured once, the first time the file list is wanted; `now` is then the
  // snapshot holding them. Diffs are only ever asked between two shas, which never change.
  const [captured, setCaptured] = useState<'no' | 'running' | 'done' | 'failed'>('no');
  const [snapshot, setSnapshot] = useState<string | null>(null);
  const now = snapshot ?? head;
  const listReady = scope === 'some' && captured === 'done';
  const diff = useDiff(projectId, listReady ? commit.sha : null, listReady ? now : null);
  const name = useId();
  const when = formatMoment(commit.createdAt);

  useEffect(() => {
    if (scope !== 'some' || captured !== 'no') return;
    setCaptured('running');
    takeSnapshot(qc, projectId).then(c => {
      if (c) setSnapshot(c.sha);   // null: nothing new since the newest snapshot, which is "now"
      setCaptured('done');
    }, () => setCaptured('failed'));
  }, [scope, captured, qc, projectId]);

  const toggle = (key: string) => setChecked(prev => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const submit = async () => {
    const paths = scope === 'all' ? null
      : (diff.data ?? []).filter(f => checked.has(f.path)).flatMap(restorePaths);
    setBusy(true);
    try {
      const res = await restoreVersion(qc, projectId, commit.sha, paths);
      toast({ kind: 'success', message: paths === null ? `已把论文恢复到 ${when} 的版本` : `已把 ${checked.size} 个文件恢复到 ${when} 的版本` });
      onRestored(res.commit);
      onClose();
    } catch (err) {
      toast({ kind: 'error', message: errorText(err, '恢复失败，请稍后再试') });
    } finally {
      setBusy(false);
    }
  };

  const files = diff.data ?? [];
  return (
    <Dialog
      open
      onClose={onClose}
      title="恢复到此版本"
      size="md"
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" loading={busy} disabled={scope === 'some' && checked.size === 0} onClick={() => void submit()}>
            恢复
          </Button>
        </>
      }
    >
      <p className="lt-history-dialog-text">
        会新建一个快照，把内容恢复成 {when} 的样子；现在的内容不会丢，仍然在历史里。
        <span className="lt-history-dialog-sha"> {shortSha(commit.sha)}</span>
      </p>
      <fieldset className="lt-history-restore-scope">
        <legend className="lt-visually-hidden">恢复范围</legend>
        <label>
          <input type="radio" name={name} checked={scope === 'all'} onChange={() => setScope('all')} />
          整篇论文
        </label>
        <label>
          <input type="radio" name={name} checked={scope === 'some'} onChange={() => setScope('some')} />
          只恢复勾选的文件
        </label>
      </fieldset>
      {scope === 'some' && (
        <div className="lt-history-restore-files">
          {captured === 'failed' && <p className="lt-history-dialog-note">没能先保存最近的改动，暂时不能按文件恢复；可以恢复整篇论文。</p>}
          {captured !== 'failed' && (!listReady || diff.isPending) && <Skeleton lines={3} label="正在比较这个版本和现在" />}
          {diff.isError && <p className="lt-history-dialog-note">{errorText(diff.error, '读取改动失败')}</p>}
          {diff.isSuccess && files.length === 0 && <p className="lt-history-dialog-note">这个版本和现在的内容相同，没有可恢复的文件。</p>}
          {files.length > 0 && (
            <ul aria-label="和现在不同的文件">
              {files.map(f => (
                <li key={f.path}>
                  <label className="lt-history-restore-file">
                    <input type="checkbox" checked={checked.has(f.path)} onChange={() => toggle(f.path)} />
                    <span className="lt-history-file-status" data-status={f.status} aria-hidden="true">{f.status}</span>
                    <span className="lt-history-restore-path">{effect(f)}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Dialog>
  );
}
