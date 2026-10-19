// Alt+↑ / Alt+↓ while the topic panel shows walk "全部消息" and the open topics in the panel's order (DESIGN §6.3).

import type { Topic } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import { stepCycle, topicCycle } from './ChannelLayout.tsx';

function topic(id: number, over: Partial<Topic> = {}): Topic {
  return {
    id, channelId: 1, kind: 'discussion', title: `t${id}`, projectId: null, createdBy: 1, createdAt: id, closed: false, resolved: false,
    pinned: false, pinnedMessageId: null, lastMessageAt: id * 10, lastMessage: null, messageCount: 0, participantCount: 0, unread: 0,
    compileStatus: null, ...over,
  };
}

describe('topic cycling', () => {
  const list = [
    topic(1, { kind: 'general' }), topic(2, { lastMessageAt: 50 }), topic(3, { lastMessageAt: 90 }),
    topic(4, { kind: 'paper', projectId: 8, lastMessageAt: 10 }), topic(5, { resolved: true }), topic(6, { closed: true }),
  ];

  test('"全部消息" first, then 一般, papers being edited, the rest by activity; resolved and closed are skipped', () => {
    expect(topicCycle(list, new Set())).toEqual([null, 1, 3, 2, 4]);
    expect(topicCycle(list, new Set([8]))).toEqual([null, 1, 4, 3, 2]);
  });

  test('steps wrap at both ends; an unknown current starts at the first entry', () => {
    const cycle = topicCycle(list, new Set());
    expect(stepCycle(cycle, null, true)).toBe(1);
    expect(stepCycle(cycle, null, false)).toBe(4);
    expect(stepCycle(cycle, 4, true)).toBeNull();
    expect(stepCycle(cycle, 99, true)).toBeNull();
    expect(stepCycle([], 1, true)).toBeUndefined();
  });
});
