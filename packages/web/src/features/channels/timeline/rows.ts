// The rows a timeline draws (DESIGN §2.3, §4.6.2, §4.8): messages grouped into runs, with date chips, the
// unread line, topic segment headers ("全部" view only), system chips and lifecycle cards, and the
// optimistic rows of my unsent messages. Pure: the components only map rows to elements.
//
// A new group starts when (DESIGN §4.6.2): the sender changes; more than 600 s passed; the day changed (a
// date chip goes in between); the unread line falls in between; either side is a system line or card; the
// topic changed ("全部" view); or the message was promoted from a comment thread.

import type { Message, SystemEvent } from '@labtex/shared';
import type { OutboxItem } from '../local-types.ts';
import { dayKey } from '../format.ts';

export const GROUP_GAP_MS = 600_000;

export type GroupPos = 'single' | 'first' | 'middle' | 'last';

export type Row =
  | { kind: 'date'; key: string; at: number }
  | { kind: 'unread'; key: string }
  | { kind: 'segment'; key: string; topicId: number; at: number }
  | { kind: 'system'; key: string; message: Message; /** consecutive member_joined lines merged into one chip */ merged: Message[]; card: boolean }
  | { kind: 'message'; key: string; message: Message; pos: GroupPos; own: boolean }
  | { kind: 'pending'; key: string; item: OutboxItem; pos: GroupPos };

/** System events drawn as lifecycle cards (DESIGN §4.8.2); everything else is a centred chip. */
export function isCard(ev: SystemEvent | null): boolean {
  if (!ev) return false;
  if (ev.type === 'compile_failed') return ev.state === 'failing';
  return ev.type === 'project_created' || ev.type === 'version_labeled';
}

/** Whether two member_joined lines say the same thing about different people ("赵六、钱七 加入了论文"). */
function mergeable(a: Message, b: Message): boolean {
  const x = a.system;
  const y = b.system;
  return x?.type === 'member_joined' && y?.type === 'member_joined' && x.projectId === y.projectId && x.role === y.role
    && dayKey(a.createdAt) === dayKey(b.createdAt);
}

const topicOf = (m: Message) => (m.container.kind === 'topic' ? m.container.topicId : -1);

export interface RowOptions {
  me: number | null;
  /** The first message after the read mark when the timeline opened; the unread line goes before it. */
  firstUnreadId: number | null;
  /** "全部" view: topic segment headers. */
  segments: boolean;
  /** My unsent messages, drawn after the loaded ones (only when the newest page reaches the live end). */
  pending?: readonly OutboxItem[];
}

interface Slot {
  author: number | null;
  at: number;
  topicId: number;
  breakAfter: boolean;
  breakBefore: boolean;
}

export function buildRows(messages: readonly Message[], opts: RowOptions): Row[] {
  const rows: Row[] = [];
  // Per bubble row: whether it joins the previous one (group positions are computed afterwards).
  const joins = new Map<Row, boolean>();
  let prev: Slot | null = null;
  let prevDay: string | null = null;
  let prevTopic: number | null = null;

  const nonces = new Set(messages.map(m => m.clientNonce).filter((n): n is string => n !== null));

  const place = (slot: Slot, row: Row, opensSegment: boolean, unreadBefore: boolean) => {
    const day = dayKey(slot.at);
    const newDay = day !== prevDay;
    if (newDay) rows.push({ kind: 'date', key: `date-${day}`, at: slot.at });
    if (unreadBefore) rows.push({ kind: 'unread', key: 'unread' });
    if (opensSegment) rows.push({ kind: 'segment', key: `seg-${slot.topicId}-${row.key}`, topicId: slot.topicId, at: slot.at });
    const join = prev !== null && !newDay && !unreadBefore && !opensSegment && !prev.breakAfter && !slot.breakBefore
      && prev.author === slot.author && slot.at - prev.at <= GROUP_GAP_MS && prev.topicId === slot.topicId;
    rows.push(row);
    joins.set(row, join);
    prev = slot;
    prevDay = day;
  };

  for (const m of messages) {
    const topicId = topicOf(m);
    const opensSegment = opts.segments && topicId !== prevTopic;
    prevTopic = topicId;
    const unreadBefore = opts.firstUnreadId !== null && m.id === opts.firstUnreadId;
    if (m.kind === 'system') {
      const last = rows.at(-1);
      if (!opensSegment && !unreadBefore && last?.kind === 'system' && mergeable(last.message, m)) {
        last.merged.push(m);
        continue;
      }
      place({ author: null, at: m.createdAt, topicId, breakAfter: true, breakBefore: true },
        { kind: 'system', key: `m-${m.id}`, message: m, merged: [m], card: isCard(m.system) }, opensSegment, unreadBefore);
      continue;
    }
    place({ author: m.authorId, at: m.createdAt, topicId, breakAfter: false, breakBefore: m.promotedThreadId !== null },
      { kind: 'message', key: `m-${m.id}`, message: m, pos: 'single', own: opts.me !== null && m.authorId === opts.me }, opensSegment, unreadBefore);
  }

  for (const item of opts.pending ?? []) {
    if (nonces.has(item.nonce)) continue;          // the server's copy is already in the list
    const opensSegment = opts.segments && item.topicId !== prevTopic;
    prevTopic = item.topicId;
    place({ author: opts.me, at: item.createdAt, topicId: item.topicId, breakAfter: false, breakBefore: false },
      { kind: 'pending', key: `p-${item.nonce}`, item, pos: 'single' }, opensSegment, false);
  }

  // Group positions: a row joins its predecessor when joins says so; the ends of a run are first / last.
  // A system row between two bubbles breaks the run: it never joins, and nothing joins it.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.kind !== 'message' && r.kind !== 'pending') continue;
    const joinsPrev = joins.get(r) === true;
    const next = rows[i + 1];
    const nextJoins = next !== undefined && (next.kind === 'message' || next.kind === 'pending') && joins.get(next) === true;
    r.pos = joinsPrev ? (nextJoins ? 'middle' : 'last') : (nextJoins ? 'first' : 'single');
  }
  return rows;
}

/**
 * The first unread message of a topic, from its unread count when the timeline opened: walking back from
 * the newest message, the count-th message that counts as unread (not mine, not a system line, not
 * deleted; ARCH §3.4). Null when the count is 0 or the unread messages are not all loaded.
 */
export function firstUnreadOf(messages: readonly Message[], unread: number, me: number | null): number | null {
  if (unread <= 0) return null;
  // (Not written as a pre-decrement: the §8.11 custom-property grep would read it as a CSS variable.)
  let left = unread;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'system' || m.deleted || (me !== null && m.authorId === me)) continue;
    left -= 1;
    if (left === 0) return m.id;
  }
  return null;
}
