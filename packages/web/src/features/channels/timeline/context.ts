// What every row of a timeline needs from the page around it: who is reading, what they may do, and the
// callbacks into the composer and the scroll position. Provided once by Timeline, read by the rows.

import type { Message, Topic } from '@labtex/shared';
import { createContext, useContext } from 'react';

export interface TimelinePerms {
  /** React, reply and post in this topic (topicAccess.canPost, topic not closed). */
  canPost: boolean;
  /** Delete other people's messages (channel admin or site admin, C:message.moderate). */
  canModerate: boolean;
  /** Pin messages of a topic (C:topic.manage: admins, or the member who created the topic). */
  canPin(topicId: number): boolean;
}

export interface TimelineEnv {
  variant: 'bubble' | 'compact';
  me: number | null;
  /** For message links; null in the discussion column of a paper whose channel the reader cannot see. */
  channelId: number | null;
  perms: TimelinePerms;
  /** The paper of this topic and whether the reader may add files to it ("加入论文", editor and up). */
  paper: { projectId: number; canAddFiles: boolean } | null;
  topics: ReadonlyMap<number, Topic>;
  /** Phones: quote cards expand instead of jumping (DESIGN §2.10). */
  mobile: boolean;
  reply(m: Message): void;
  edit(m: Message): void;
  /** Scrolls to a loaded message and highlights it, or opens it by URL. */
  jumpTo(messageId: number, topicId: number): void;
  /** A loaded message by id (reply previews); undefined when it is not in the loaded pages. */
  lookup(messageId: number): Message | undefined;
}

export const TimelineContext = createContext<TimelineEnv | null>(null);

export function useTimelineEnv(): TimelineEnv {
  const env = useContext(TimelineContext);
  if (!env) throw new Error('timeline rows need a TimelineContext');
  return env;
}
