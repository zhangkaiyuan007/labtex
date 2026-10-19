// Shapes of things (DESIGN §1.4): people are round (WP0 Avatar); channels are squircles with a white first
// glyph; papers are "document tiles" with a folded corner and a two-character abbreviation (one character up
// to 24 px, DESIGN §4.2 "20px 文档图块 + 首字", two would collide with the fold); topics are a
// speech bubble with a glyph, "#" for 一般. All filled with linear-gradient(var(--o-top), var(--o)).

import type { Topic } from '@labtex/shared';
import { DocTile } from '../../../app/ui/DocTile.tsx';
import { channelColor, firstGlyph, topicColor } from '../format.ts';
import './icons.css';

export function ChannelAvatar({ id, name, size = 40 }: { id: number; name: string; size?: 20 | 24 | 28 | 32 | 40 | 64 }) {
  return (
    <span className="lt-ch-avatar" data-size={size} data-ocolor={channelColor(id)} aria-hidden="true">
      {firstGlyph(name)}
    </span>
  );
}

export { DocTile } from '../../../app/ui/DocTile.tsx';

/** 20px by default (topic rows); 16 in segment headers, 32 in the channel header. */
export function TopicIcon({ topic, size = 20, live = false }: { topic: Pick<Topic, 'id' | 'kind' | 'projectId' | 'title'>; size?: 16 | 20 | 32; live?: boolean }) {
  if (topic.kind === 'general') return <span className="lt-topic-icon" data-kind="general" data-size={size} aria-hidden="true">#</span>;
  if (topic.kind === 'paper' && topic.projectId !== null) return <DocTile projectId={topic.projectId} title={topic.title} size={size} live={live} />;
  return (
    <span className="lt-topic-icon" data-kind="discussion" data-size={size} data-ocolor={topicColor(topic)} aria-hidden="true">
      <svg viewBox="0 0 20 20" width={size} height={size} aria-hidden="true">
        <defs>
          <linearGradient id={`lt-tg-${topic.id}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--o-top)" />
            <stop offset="1" stopColor="var(--o)" />
          </linearGradient>
        </defs>
        {/* A rounded speech bubble with a tail at the bottom left (drawn for labtex, not Telegram's path). */}
        <path d="M10 1.5c4.7 0 8.5 3.2 8.5 7.3s-3.8 7.3-8.5 7.3c-.9 0-1.8-.1-2.6-.3L3 18.2l.9-3.6C2.4 13.3 1.5 11.2 1.5 8.8 1.5 4.7 5.3 1.5 10 1.5z"
              fill={`url(#lt-tg-${topic.id})`} />
      </svg>
      <span className="lt-topic-glyph">{firstGlyph(topic.title)}</span>
    </span>
  );
}
