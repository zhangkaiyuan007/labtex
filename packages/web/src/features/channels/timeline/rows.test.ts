// Timeline rows (DESIGN §4.6.2 grouping, §2.3 date chips / unread line / segment headers, §4.8 system rows).

import type { Message, SystemEvent } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import type { OutboxItem } from '../local-types.ts';
import { buildRows, firstUnreadOf, GROUP_GAP_MS, isCard, type Row } from './rows.ts';

const DAY = 86_400_000;
const T0 = new Date(2026, 9, 14, 10, 0).getTime();

function msg(id: number, over: Partial<Message> & { topicId?: number; at?: number } = {}): Message {
  const { topicId = 1, at = T0 + id * 1000, ...rest } = over;
  return {
    id, container: { kind: 'topic', topicId }, authorId: 2, kind: 'text', body: `m${id}`, anchor: null, anchorState: null, system: null,
    replyToId: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null, promotedThread: null, createdAt: at,
    editedAt: null, deleted: false, clientNonce: null, ...rest,
  };
}

function sys(id: number, ev: SystemEvent, over: { topicId?: number; at?: number } = {}): Message {
  return msg(id, { ...over, kind: 'system', authorId: null, body: '', system: ev });
}

const opts = { me: 1, firstUnreadId: null, segments: false };
const shape = (rows: Row[]) => rows.map(r => (r.kind === 'message' ? `${r.message.id}:${r.pos}` : r.kind === 'pending' ? `p:${r.pos}` : r.kind));

describe('buildRows', () => {
  test('one sender within 600 s is one group: first / middle / last; a date chip opens the day', () => {
    expect(shape(buildRows([msg(1), msg(2), msg(3)], opts))).toEqual(['date', '1:first', '2:middle', '3:last']);
    expect(shape(buildRows([msg(1)], opts))).toEqual(['date', '1:single']);
  });

  test('a new group when the sender changes or more than 600 s pass', () => {
    const rows = buildRows([msg(1), msg(2, { authorId: 3 }), msg(3, { authorId: 3, at: T0 + 2000 + GROUP_GAP_MS + 1 })], opts);
    expect(shape(rows)).toEqual(['date', '1:single', '2:single', '3:single']);
    const within = buildRows([msg(1), msg(2, { at: T0 + 1000 + GROUP_GAP_MS })], opts);
    expect(shape(within)).toEqual(['date', '1:first', '2:last']);
  });

  test('a new day breaks the group and adds a date chip', () => {
    expect(shape(buildRows([msg(1), msg(2, { at: T0 + DAY })], opts))).toEqual(['date', '1:single', 'date', '2:single']);
  });

  test('the unread line goes before the first unread message and breaks the group', () => {
    expect(shape(buildRows([msg(1), msg(2), msg(3)], { ...opts, firstUnreadId: 2 }))).toEqual(['date', '1:single', 'unread', '2:first', '3:last']);
  });

  test('system lines stand alone and break groups; consecutive member_joined of one kind merge into one chip', () => {
    const joined = (userId: number): SystemEvent => ({ type: 'member_joined', userId, projectId: 7, role: 'editor', via: 'invite' });
    const rows = buildRows([msg(1), sys(2, joined(5)), sys(3, joined(6)), msg(4)], opts);
    expect(shape(rows)).toEqual(['date', '1:single', 'system', '4:single']);
    const chip = rows[2] as Extract<Row, { kind: 'system' }>;
    expect(chip.merged.map(m => m.id)).toEqual([2, 3]);
    const other = buildRows([sys(2, joined(5)), sys(3, { ...joined(6), role: 'viewer' } as SystemEvent)], opts);
    expect(shape(other)).toEqual(['date', 'system', 'system']);
  });

  test('"全部" view: a segment header whenever the topic changes, and groups never cross topics', () => {
    const rows = buildRows([msg(1, { topicId: 1 }), msg(2, { topicId: 2 }), msg(3, { topicId: 2 }), msg(4, { topicId: 1 })], { ...opts, segments: true });
    expect(shape(rows)).toEqual(['date', 'segment', '1:single', 'segment', '2:first', '3:last', 'segment', '4:single']);
  });

  test('a message promoted from a comment thread starts its own group', () => {
    const rows = buildRows([msg(1), msg(2, { promotedThreadId: 9, kind: 'quote' })], opts);
    expect(shape(rows)).toEqual(['date', '1:single', '2:single']);
  });

  test('my unsent messages follow, grouped with my last ones; one the server already has is not repeated', () => {
    const item = (nonce: string, at: number): OutboxItem => ({
      nonce, topicId: 1, body: nonce, replyToId: null, quote: null, files: [], createdAt: at, attempts: 0, nextAt: 0, failed: null,
    });
    const mine = msg(5, { authorId: 1, clientNonce: 'sent' });
    const rows = buildRows([mine], { ...opts, pending: [item('sent', T0 + 5000), item('new', T0 + 6000)] });
    expect(shape(rows)).toEqual(['date', '5:first', 'p:last']);
    expect(rows[1]!.kind === 'message' && rows[1].own).toBe(true);
  });
});

describe('firstUnreadOf', () => {
  test('counts back over messages that count as unread', () => {
    const list = [msg(1), msg(2), msg(3, { authorId: 1 }), sys(4, { type: 'topic_renamed', from: 'a', to: 'b', by: 2 }), msg(5)];
    expect(firstUnreadOf(list, 2, 1)).toBe(2);
    expect(firstUnreadOf(list, 1, 1)).toBe(5);
    expect(firstUnreadOf(list, 0, 1)).toBeNull();
    expect(firstUnreadOf(list, 9, 1)).toBeNull();     // not all of them are loaded
  });
});

describe('isCard', () => {
  test('failing compiles, new papers and labelled versions are cards; a recovered compile is a chip', () => {
    const failing = { type: 'compile_failed', state: 'failing' } as SystemEvent;
    expect(isCard(failing)).toBe(true);
    expect(isCard({ ...failing, state: 'recovered' } as SystemEvent)).toBe(false);
    expect(isCard({ type: 'project_created', projectId: 1, by: 1, template: 'blank' })).toBe(true);
    expect(isCard({ type: 'topic_renamed', from: 'a', to: 'b', by: 1 })).toBe(false);
    expect(isCard(null)).toBe(false);
  });
});
