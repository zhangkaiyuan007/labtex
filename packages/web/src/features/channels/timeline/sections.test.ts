// Sticky rows need parents that span what they head (sections.ts): a segment header must be a child of its
// whole segment, a date chip of its whole day. Regression for the final review's "sticky headers never stick"
// (each row used to be wrapped in its own 52 px box).

import { describe, expect, test } from 'vitest';
import { toSections, type BlockLike, type Segment } from './sections.ts';

const b = (key: string, sep: BlockLike['sep'] = null): BlockLike => ({ key, sep });
const date = (d: string) => b(`date-${d}`, 'date');
const seg = (k: string) => b(`seg-${k}`, 'segment');
const unread = () => b('unread', 'unread');

/** seg[lead|header] { day(date): blocks } … */
const shape = (segments: Segment<BlockLike>[]) =>
  segments.map(s => ({
    key: s.key,
    lead: s.lead.map(x => x.key),
    header: s.header?.key ?? null,
    days: s.days.map(d => [d.date?.key ?? null, ...d.blocks.map(x => x.key)]),
  }));

describe('toSections', () => {
  test('topic view: one segment, a day per date chip, the unread line inside its day', () => {
    const { segments } = toSections([date('1'), b('g1'), b('g2'), date('2'), unread(), b('g3')], { segments: false });
    expect(shape(segments)).toEqual([
      { key: 'seg-0', lead: [], header: null, days: [['date-1', 'g1', 'g2'], ['date-2', 'unread', 'g3']] },
    ]);
  });

  test('"全部" view: every header heads its whole segment, across days', () => {
    const blocks = [date('1'), seg('a'), b('a1'), b('a2'), date('2'), b('a3'), seg('b'), b('b1')];
    expect(shape(toSections(blocks, { segments: true }).segments)).toEqual([
      // The date that opens a segment moves below the header, into the segment's first day.
      { key: 'seg-a', lead: [], header: 'seg-a', days: [['date-1', 'a1', 'a2'], ['date-2', 'a3']] },
      { key: 'seg-b', lead: [], header: 'seg-b', days: [[null, 'b1']] },
    ]);
  });

  test('an unread line at a segment boundary stays above the header; one inside a segment stays in its day', () => {
    const boundary = [date('1'), seg('a'), b('a1'), date('2'), unread(), seg('b'), b('b1')];
    expect(shape(toSections(boundary, { segments: true }).segments)).toEqual([
      { key: 'seg-a', lead: [], header: 'seg-a', days: [['date-1', 'a1']] },
      { key: 'seg-b', lead: ['unread'], header: 'seg-b', days: [['date-2', 'b1']] },
    ]);
    const inside = [date('1'), seg('a'), b('a1'), unread(), b('a2')];
    expect(shape(toSections(inside, { segments: true }).segments)).toEqual([
      { key: 'seg-a', lead: [], header: 'seg-a', days: [['date-1', 'a1', 'unread', 'a2']] },
    ]);
  });

  test('loading older messages keeps the key of the segment that grew at the front', () => {
    const first = toSections([date('2'), seg('x-m5'), b('g-m5'), b('g-m6'), seg('y-m7'), b('g-m7')], { segments: true });
    // Older messages of the same topic: the header now opens at m3, and the date chip moved with it.
    const older = toSections([date('1'), seg('x-m3'), b('g-m3'), date('2'), b('g-m5'), b('g-m6'), seg('y-m7'), b('g-m7')], {
      segments: true, previous: first.keys,
    });
    expect(older.segments.map(s => s.key)).toEqual(['seg-x-m5', 'seg-y-m7']);
    expect(older.segments[0]!.header?.key).toBe('seg-x-m3');
    // Older messages of another topic come before as a segment of their own.
    const other = toSections([date('1'), seg('z-m1'), b('g-m1'), seg('x-m3'), b('g-m3'), date('2'), b('g-m5')], {
      segments: true, previous: older.keys,
    });
    expect(other.segments.map(s => s.key)).toEqual(['seg-z-m1', 'seg-x-m5']);
  });
});
