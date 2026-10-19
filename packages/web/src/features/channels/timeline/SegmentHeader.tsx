// Topic segment header of the "全部消息" view (DESIGN §4.8.3): 28 high, sticky, tinted with the topic's
// object colour; title, who is editing (paper topics), the last full build, the time of the segment's
// first message, and [打开] / [进入话题] that fade in on hover. Clicking the title enters the topic.

import type { ProjectPresence, Topic } from '@labtex/shared';
import { ArrowRight, ExternalLink } from 'lucide-react';
import { links, navigate } from '../../../app/links.ts';
import { AvatarStack } from '../../../app/ui/Avatar.tsx';
import { Button } from '../../../app/ui/Button.tsx';
import { useLive } from '../data/queries.ts';
import { useHoverPrefetch } from '../data/prefetch.ts';
import { clock, topicColor } from '../format.ts';
import { TopicIcon } from '../ui/icons.tsx';

const COMPILE_TEXT = { ok: '编译通过', errors: '有编译错误', failed: '编译失败' } as const;

export function editingUsers(p: ProjectPresence | undefined) {
  return (p?.users ?? []).filter(u => u.mode === 'editing').sort((a, b) => b.lastInputAt - a.lastInputAt);
}

/** `fallbackTitle`: the title to show while `topic` is not known yet (my unsent message to it, topics not loaded). */
export function SegmentHeader({ topic, channelId, at, fallbackTitle }: { topic: Topic | undefined; channelId: number; at: number; fallbackTitle?: string }) {
  const { data: live } = useLive();
  const hover = useHoverPrefetch(topic?.kind === 'paper' ? topic.projectId : null);
  if (!topic) {
    return <div className="lt-topic-segment" data-ocolor="grey"><span className="lt-topic-segment-title">{fallbackTitle ?? '（已移走的话题）'}</span></div>;
  }
  const presence = topic.projectId !== null ? live?.find(p => p.projectId === topic.projectId) : undefined;
  const editors = editingUsers(presence);
  const enter = () => navigate(links.topic(channelId, topic.id));
  return (
    <div className="lt-topic-segment" data-ocolor={topicColor(topic)}>
      <button type="button" className="lt-topic-segment-title" onClick={enter}>
        <TopicIcon topic={topic} size={16} />
        <span className="lt-topic-segment-name">{topic.title}</span>
      </button>
      {editors.length > 0 && (
        <span className="lt-topic-segment-live">
          <span className="lt-live-dot" data-size="6" aria-hidden="true" />
          <AvatarStack size={16} max={3} label={`${editors.map(u => u.name).join('、')} 正在编辑`}
                       users={editors.map(u => ({ id: u.userId, name: u.name, colorIndex: u.colorIndex }))} />
          <span>编辑中</span>
        </span>
      )}
      {topic.kind === 'paper' && topic.compileStatus !== null && (
        <span className="lt-topic-segment-build" data-status={topic.compileStatus}>
          <span className="lt-topic-segment-build-dot" aria-hidden="true" />
          {COMPILE_TEXT[topic.compileStatus]}
        </span>
      )}
      <span className="lt-topic-segment-spacer" />
      <time className="lt-topic-segment-time">{clock(at)}</time>
      <span className="lt-topic-segment-actions">
        {topic.kind === 'paper' && topic.projectId !== null && (
          <Button size="sm" variant="ghost" icon={<ExternalLink />} {...hover}
                  onClick={() => navigate(links.project(topic.projectId!))}>打开</Button>
        )}
        <Button size="sm" variant="ghost" icon={<ArrowRight />} onClick={enter}>进入话题</Button>
      </span>
    </div>
  );
}
