import type { Message } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import { ANNOUNCE_INTERVAL_MS, Announcer } from './announce.ts';

function msg(id: number, over: Partial<Message> & { topicId?: number } = {}): Message {
  const { topicId = 1, ...rest } = over;
  return {
    id, container: { kind: 'topic', topicId }, authorId: 2, kind: 'text', body: `m${id}`, anchor: null, anchorState: null, system: null,
    replyToId: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null, promotedThread: null, createdAt: 0,
    editedAt: null, deleted: false, clientNonce: null, ...rest,
  };
}

const names: Record<number, string> = { 1: '我', 2: '张三', 3: '李四' };
const ctx = (now: number, atBottom = true) => ({ me: 1, atBottom, now, nameOf: (id: number) => names[id] ?? '某人' });

describe('Announcer (DESIGN §6.4)', () => {
  test('"张三：<first 60 characters>" for the newest message of someone else, Markdown removed', () => {
    const a = new Announcer();
    const long = `**加粗** ${'字'.repeat(80)}`;
    expect(a.next([msg(1, { body: '早' }), msg(2, { authorId: 3, body: long })], ctx(0))).toBe(`李四：加粗 ${'字'.repeat(57)}…`);
  });

  test('nothing while the reader scrolled away, for own messages, or for system lines', () => {
    const a = new Announcer();
    expect(a.next([msg(1)], ctx(0, false))).toBeNull();
    expect(a.next([msg(2, { authorId: 1 })], ctx(0))).toBeNull();
    expect(a.next([msg(3, { kind: 'system', authorId: null, body: '' })], ctx(0))).toBeNull();
  });

  test('once per topic every 5 seconds; another topic is announced meanwhile', () => {
    const a = new Announcer();
    expect(a.next([msg(1)], ctx(1000))).toBe('张三：m1');
    expect(a.next([msg(2)], ctx(1000 + ANNOUNCE_INTERVAL_MS - 1))).toBeNull();
    expect(a.next([msg(3, { topicId: 2 })], ctx(2000))).toBe('张三：m3');
    expect(a.next([msg(4)], ctx(1000 + ANNOUNCE_INTERVAL_MS))).toBe('张三：m4');
  });

  test('a quote or a file without text still says something', () => {
    const a = new Announcer();
    const file = { id: 1, filename: 'a.png', mime: 'image/png', size: 1, width: 1, height: 1, url: '/x' };
    expect(a.next([msg(1, { body: '', attachments: [file] })], ctx(0))).toBe('张三：发送了附件');
  });
});
