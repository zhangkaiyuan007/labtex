// The home page's recent-conversations table logic (DESIGN §2.2 首页).

import type { ProjectPresence, PresenceUser } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import type { RecentTopic } from '../local-types.ts';
import { appendPage, filterRecent, moveCell, NO_FILTERS, paperCell, sortRecent } from './table.ts';

function row(id: number, over: Partial<RecentTopic> = {}): RecentTopic {
  return {
    id, channelId: 1, kind: 'discussion', title: `话题 ${id}`, projectId: null, pinned: false, closed: false, resolved: false,
    pinnedMessageId: null, participantCount: 1, createdBy: 1, createdAt: 1, lastMessageAt: 100 + id, lastMessage: null, messageCount: 1,
    unread: 0, compileStatus: null, participantIds: [], participated: false, ...over,
  };
}

describe('filterRecent / sortRecent', () => {
  const rows = [
    row(1, { channelId: 1, unread: 2, participated: true }),
    row(2, { channelId: 2, kind: 'paper', projectId: 7 }),
    row(3, { channelId: 1, unread: 5, kind: 'paper', projectId: 8, participated: true }),
  ];

  test('each filter narrows, together they combine', () => {
    expect(filterRecent(rows, NO_FILTERS).map(r => r.id)).toEqual([1, 2, 3]);
    expect(filterRecent(rows, { ...NO_FILTERS, channelId: 1 }).map(r => r.id)).toEqual([1, 3]);
    expect(filterRecent(rows, { ...NO_FILTERS, unreadOnly: true }).map(r => r.id)).toEqual([1, 3]);
    expect(filterRecent(rows, { ...NO_FILTERS, mine: true }).map(r => r.id)).toEqual([1, 3]);
    expect(filterRecent(rows, { ...NO_FILTERS, papersOnly: true }).map(r => r.id)).toEqual([2, 3]);
    expect(filterRecent(rows, { channelId: 1, unreadOnly: true, mine: true, papersOnly: true }).map(r => r.id)).toEqual([3]);
  });

  test('newest first by default; by unread with time breaking ties', () => {
    expect(sortRecent(rows, 'time').map(r => r.id)).toEqual([3, 2, 1]);
    expect(sortRecent(rows, 'unread').map(r => r.id)).toEqual([3, 1, 2]);
    expect(sortRecent([row(1, { lastMessageAt: null, createdAt: 500 }), row(2)], 'time').map(r => r.id)).toEqual([1, 2]);
  });

  test('appendPage adds a further page without duplicates', () => {
    expect(appendPage([row(1), row(2)], [row(2), row(3)]).map(r => r.id)).toEqual([1, 2, 3]);
  });
});

describe('paperCell', () => {
  const user = (userId: number, mode: PresenceUser['mode']): PresenceUser => ({
    userId, name: `u${userId}`, colorIndex: 0, fileId: null, filePath: null, section: null, line: null, mode, pdfOpen: false, following: null,
    tabs: 1, lastInputAt: 0,
  });

  test('editors from presence (the bare count without project.read), the build from compileStatus', () => {
    const live: ProjectPresence[] = [
      { projectId: 7, channelId: 1, topicId: 2, projectName: 'p', userCount: 3, users: [user(1, 'editing'), user(2, 'viewing'), user(3, 'editing')] },
      { projectId: 8, channelId: 1, topicId: 3, projectName: 'q', userCount: 2, users: null },
    ];
    expect(paperCell(row(2, { kind: 'paper', projectId: 7, compileStatus: 'ok' }), live)).toEqual({ editing: 2, status: 'ok' });
    expect(paperCell(row(3, { kind: 'paper', projectId: 8 }), live)).toEqual({ editing: 2, status: null });
    expect(paperCell(row(4, { kind: 'paper', projectId: 9, compileStatus: 'failed' }), live)).toEqual({ editing: 0, status: 'failed' });
    expect(paperCell(row(1), live)).toBeNull();
  });
});

describe('moveCell', () => {
  // Row 0: topic + unread + paper; row 1: topic only; row 2: topic + paper.
  const cols = [[0, 1, 2], [0], [0, 2]];

  test('↑↓ keep the column when the row has it, else the nearest one before it', () => {
    expect(moveCell(cols, { row: 0, col: 0 }, 'ArrowDown')).toEqual({ row: 1, col: 0 });
    expect(moveCell(cols, { row: 0, col: 2 }, 'ArrowDown')).toEqual({ row: 1, col: 0 });
    expect(moveCell(cols, { row: 1, col: 0 }, 'ArrowDown')).toEqual({ row: 2, col: 0 });
    expect(moveCell(cols, { row: 0, col: 1 }, 'ArrowUp')).toEqual({ row: 0, col: 1 });
    expect(moveCell(cols, { row: 2, col: 0 }, 'ArrowDown')).toEqual({ row: 2, col: 0 });
  });

  test('←→ walk the actionable cells of the row and stop at its ends', () => {
    expect(moveCell(cols, { row: 0, col: 0 }, 'ArrowRight')).toEqual({ row: 0, col: 1 });
    expect(moveCell(cols, { row: 0, col: 2 }, 'ArrowRight')).toEqual({ row: 0, col: 2 });
    expect(moveCell(cols, { row: 2, col: 2 }, 'ArrowLeft')).toEqual({ row: 2, col: 0 });
    expect(moveCell(cols, { row: 0, col: 0 }, 'Enter')).toBeNull();
  });
});
