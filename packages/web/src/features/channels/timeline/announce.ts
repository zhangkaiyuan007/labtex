// Screen-reader announcements of new messages (DESIGN §6.4 读屏): the timeline has no aria-live (too noisy);
// only while the reader sits at the bottom, a hidden role="status" reads "张三：<first 60 characters>",
// at most once per topic every 5 seconds. Own messages and system lines are never announced.

import type { Message } from '@labtex/shared';
import { stripMarkdown } from '../../../app/notify.ts';

export const ANNOUNCE_CHARS = 60;
export const ANNOUNCE_INTERVAL_MS = 5000;

export interface AnnounceContext {
  me: number | null;
  /** The view follows the newest message (stick-to-bottom state `stuck`). */
  atBottom: boolean;
  now: number;
  nameOf(userId: number): string;
}

export class Announcer {
  /** topicId (or -1 for thread messages) → when it was last announced. */
  readonly #last = new Map<number, number>();

  /** The text to announce for messages that just arrived (oldest first), or null. */
  next(added: readonly Message[], ctx: AnnounceContext): string | null {
    if (!ctx.atBottom) return null;
    const m = [...added].reverse().find(x => x.kind !== 'system' && !x.deleted && x.authorId !== null && x.authorId !== ctx.me);
    if (!m || m.authorId === null) return null;
    const topic = m.container.kind === 'topic' ? m.container.topicId : -1;
    const last = this.#last.get(topic);
    if (last !== undefined && ctx.now - last < ANNOUNCE_INTERVAL_MS) return null;
    this.#last.set(topic, ctx.now);
    const text = stripMarkdown(m.body).replace(/\s+/g, ' ').trim()
      || (m.anchor?.quotedText ? '引用了论文' : m.attachments.length > 0 ? '发送了附件' : '');
    const chars = Array.from(text);
    return `${ctx.nameOf(m.authorId)}：${chars.slice(0, ANNOUNCE_CHARS).join('')}${chars.length > ANNOUNCE_CHARS ? '…' : ''}`;
  }
}
