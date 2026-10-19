// "↗ 已发到 # acl-2027 · 主稿 v3" at the bottom of a promoted card (DESIGN §2.5, §4.10): where the quote
// message made by "发到频道讨论" lives. The thread only knows the message id, so its topic comes from
// GET /api/messages/:id (#93, which follows moves), the names from the channel list and the topic list.

import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight } from 'lucide-react';
import { links } from '../../../app/links.ts';
import { channelsQuery, messageLocationQuery, projectQuery, topicsQuery } from '../data.ts';
import { AppLink } from './AppLink.tsx';

export function PromotedLink({ projectId, messageId }: { projectId: number; messageId: number }) {
  const where = useQuery(messageLocationQuery(messageId)).data;
  const channel = useQuery({ ...channelsQuery(), enabled: where != null }).data?.find(c => c.id === where?.channelId);
  const project = useQuery(projectQuery(projectId)).data;
  const isPaperTopic = where != null && project?.topicId === where.topicId;
  const topic = useQuery({ ...topicsQuery(where?.channelId ?? 0), enabled: where != null && !isPaperTopic }).data?.find(t => t.id === where?.topicId);

  if (!where) return null;   // loading, deleted, or out of reach
  const topicTitle = isPaperTopic ? project!.name : (topic?.title ?? null);
  const label = [channel ? `# ${channel.name}` : null, topicTitle].filter(Boolean).join(' · ') || '频道';
  return (
    <AppLink className="lt-comment-promoted" href={links.message(where.channelId, where.topicId, messageId, channel?.slug)}>
      <ArrowUpRight size={12} aria-hidden />
      已发到 {label}
    </AppLink>
  );
}
