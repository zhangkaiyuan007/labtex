import type { ProjectPresenceState } from '@labtex/shared';
import { describe, expect, it } from 'vitest';
import type { OutlineItem } from '../../../app/contracts.ts';
import { presenceState } from '../../../app/testing/FakeCollabSession.ts';
import { latestStateByUser, peopleByOutlineRow, peopleInFile } from './people.ts';

const ALICE = { id: 1, name: 'Alice', colorIndex: 0 as const };
const BOB = { id: 2, name: 'Bob', colorIndex: 1 as const };
const CAROL = { id: 3, name: 'Carol', colorIndex: 2 as const };

const heading = (line: number, title: string): OutlineItem => ({ title, number: null, level: 4, line, from: 0, includePath: null });
const include = (line: number, path: string): OutlineItem => ({ title: path, number: null, level: 99, line, from: 0, includePath: path });
const section = (line: number) => ({ number: null, title: 's', level: 4, line });

function states(...list: ProjectPresenceState[]): Map<number, ProjectPresenceState> {
  return new Map(list.map((s, i) => [i + 10, s]));
}

describe('outline presence (ARCH §5.3 layer 3)', () => {
  // main.tex (file 1): \section A at line 3, \input{ch2} at 8, \section B at 12. ch2.tex is file 2.
  const items = [heading(3, 'A'), include(8, 'ch2.tex'), heading(12, 'B')];
  const fileOfPath = (p: string) => (p === 'ch2.tex' ? 2 : null);

  it('matches by file first: same line numbers in another file never land on this outline', () => {
    const map = peopleByOutlineRow(items, 1, states(
      presenceState(BOB, 'b', { fileId: 1, section: section(3) }),
      // Carol is at "line 3" too, but in ch2.tex: she belongs to the \input row, not to section A.
      presenceState(CAROL, 'c', { fileId: 2, section: section(3) }),
    ), fileOfPath, ALICE.id);
    expect(map.get(0)?.map(p => p.name)).toEqual(['Bob']);
    expect(map.get(1)?.map(p => p.name)).toEqual(['Carol']);
    expect(map.has(2)).toBe(false);
  });

  it('puts a person on the section whose [line, next line) contains theirs; include lines do not split sections', () => {
    const map = peopleByOutlineRow(items, 1, states(
      presenceState(BOB, 'b', { fileId: 1, section: section(9) }),     // after the \input line, still section A
      presenceState(CAROL, 'c', { fileId: 1, section: section(12) }),  // exactly on B
    ), fileOfPath, null);
    expect(map.get(0)?.map(p => p.name)).toEqual(['Bob']);
    expect(map.get(2)?.map(p => p.name)).toEqual(['Carol']);
  });

  it('leaves out myself, people without a section, and people before the first heading', () => {
    const map = peopleByOutlineRow(items, 1, states(
      presenceState(ALICE, 'a', { fileId: 1, section: section(3) }),
      presenceState(BOB, 'b', { fileId: 1, section: null }),
      presenceState(CAROL, 'c', { fileId: 1, section: section(1) }),
    ), fileOfPath, ALICE.id);
    expect(map.size).toBe(0);
  });

  it('uses the tab with the latest input when a person has several', () => {
    const latest = latestStateByUser(states(
      presenceState(BOB, 'old', { fileId: 1, lastInputAt: 100 }),
      presenceState(BOB, 'new', { fileId: 2, lastInputAt: 200 }),
    ));
    expect(latest.get(BOB.id)?.tabId).toBe('new');
    expect(peopleInFile(states(
      presenceState(BOB, 'old', { fileId: 1, lastInputAt: 100 }),
      presenceState(BOB, 'new', { fileId: 2, lastInputAt: 200 }),
    ), 1, null)).toEqual([]);
  });

  it('lists the people in a file, most recently active first', () => {
    const list = peopleInFile(states(
      presenceState(BOB, 'b', { fileId: 5, lastInputAt: 100, mode: 'idle' }),
      presenceState(CAROL, 'c', { fileId: 5, lastInputAt: 300, mode: 'editing' }),
      presenceState(ALICE, 'a', { fileId: 5, lastInputAt: 400 }),
    ), 5, ALICE.id);
    expect(list.map(p => [p.name, p.mode])).toEqual([['Carol', 'editing'], ['Bob', 'idle']]);
  });
});
