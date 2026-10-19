// LabelDialog (DESIGN §2.7 [打标签]): name a snapshot, e.g. "投稿版"; the server announces a new label
// in the paper topic (version_labeled). An existing label can be changed or removed.

import type { CommitView } from '@labtex/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { Button, Dialog, Input, toast } from '../../app/ui/index.ts';
import { errorText, setLabel } from './data.ts';
import { formatMoment } from './format.ts';

/** Same bound as the request schema (shared/schemas.ts). */
export const LABEL_MAX = 100;

export interface LabelDialogProps {
  projectId: number;
  commit: CommitView;
  onClose(): void;
}

export function LabelDialog({ projectId, commit, onClose }: LabelDialogProps) {
  const qc = useQueryClient();
  const [value, setValue] = useState(commit.label ?? '');
  const [busy, setBusy] = useState<'save' | 'clear' | null>(null);
  const id = useId();
  const trimmed = value.trim();

  const save = async (label: string | null) => {
    setBusy(label === null ? 'clear' : 'save');
    try {
      await setLabel(qc, projectId, commit.sha, label);
      toast({ kind: 'success', message: label === null ? '已删除标签' : `已标记为「${label}」` });
      onClose();
    } catch (err) {
      toast({ kind: 'error', message: errorText(err, '保存标签失败') });
    } finally {
      setBusy(null);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (trimmed && busy === null) void save(trimmed);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="打标签"
      size="sm"
      confirmClose={() => trimmed === (commit.label ?? '') || window.confirm('放弃这次修改？')}
      footer={
        <>
          {commit.label !== null && (
            <Button variant="danger" loading={busy === 'clear'} disabled={busy === 'save'} onClick={() => void save(null)} className="lt-history-label-clear">
              删除标签
            </Button>
          )}
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" loading={busy === 'save'} disabled={!trimmed || trimmed === commit.label || busy === 'clear'}
                  onClick={() => void save(trimmed)}>
            保存
          </Button>
        </>
      }
    >
      <form onSubmit={onSubmit} className="lt-history-label-form">
        <label htmlFor={id} className="lt-history-dialog-text">给 {formatMoment(commit.createdAt)} 的版本起个名字</label>
        <Input id={id} value={value} maxLength={LABEL_MAX} placeholder="例如：投稿版" onChange={e => setValue(e.target.value)} />
      </form>
    </Dialog>
  );
}
