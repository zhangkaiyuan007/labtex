// "发到频道讨论" (DESIGN §2.5 提升到频道): a small dialog — pick the topic (the paper's own by default),
// optionally add a sentence — that turns the thread into an ordinary quote message in that topic (#69).
// Topics of the paper's channel come from #34 when the reader may list them; a guest invited to the paper
// only has its paper topic.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { Button, Dialog, Menu, toast } from '../../../app/ui/index.ts';
import { projectQuery, promoteThread, topicsQuery } from '../data.ts';

export interface PromoteDialogProps {
  projectId: number;
  threadId: number;
  onClose: () => void;
}

export function PromoteDialog({ projectId, threadId, onClose }: PromoteDialogProps) {
  const qc = useQueryClient();
  const project = useQuery(projectQuery(projectId)).data;
  // A guest invited to the paper cannot list the channel's topics (404): only the paper topic is offered.
  const topics = useQuery({ ...topicsQuery(project?.channelId ?? 0), enabled: project !== undefined }).data;
  const [topicId, setTopicId] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const paperTopicId = project?.topicId ?? null;
  const chosen = topicId ?? paperTopicId;
  const options: Array<{ id: number; title: string }> = [
    ...(paperTopicId !== null ? [{ id: paperTopicId, title: `${project!.name}（本论文的话题）` }] : []),
    ...(topics ?? []).filter(t => t.id !== paperTopicId && !t.closed).map(t => ({ id: t.id, title: t.title })),
  ];
  const chosenTitle = options.find(o => o.id === chosen)?.title ?? '本论文的话题';

  const submit = async () => {
    setBusy(true);
    try {
      await promoteThread(qc, projectId, threadId, {
        ...(topicId !== null && topicId !== paperTopicId ? { topicId } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      toast({ kind: 'success', message: '已发到频道' });
      onClose();
    } catch (err) {
      toast({ kind: 'error', message: `没有发出：${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title="发到频道讨论"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button variant="primary" loading={busy} disabled={chosen === null} onClick={() => void submit()}>发到频道</Button>
        </>
      }
    >
      <div className="lt-promote">
        <span className="lt-promote-label">话题</span>
        <Menu label="选择话题" items={options.map(o => ({ id: String(o.id), label: o.title, checked: o.id === chosen, onSelect: () => setTopicId(o.id) }))}>
          <Button variant="secondary" size="sm" className="lt-promote-topic">
            <span>{chosenTitle}</span>
            <ChevronDown size={14} aria-hidden />
          </Button>
        </Menu>
        <label className="lt-promote-label" htmlFor="lt-promote-note">附一句话（可选）</label>
        <textarea id="lt-promote-note" className="lt-reply-input" rows={2} value={note} onChange={e => setNote(e.target.value)} maxLength={16_384} />
      </div>
    </Dialog>
  );
}
