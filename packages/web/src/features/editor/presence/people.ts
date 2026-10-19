// Who is where, from the project presence (ARCH §5.3 layer 3, DESIGN §4.5): one entry per person (the tab
// with the latest input wins), and the matching rules of the outline badges.

import type { ProjectPresenceState } from '@labtex/shared';
import type { OutlineItem } from '../../../app/contracts.ts';
import type { PresencePerson } from '../../../app/ui/index.ts';

/** The presence state per user: of several tabs, the one with the largest lastInputAt (ARCH §5.3 follow). */
export function latestStateByUser(states: ReadonlyMap<number, ProjectPresenceState>): Map<number, ProjectPresenceState> {
  const out = new Map<number, ProjectPresenceState>();
  for (const st of states.values()) {
    const prev = out.get(st.user.id);
    if (!prev || st.lastInputAt > prev.lastInputAt) out.set(st.user.id, st);
  }
  return out;
}

export function toPerson(st: ProjectPresenceState): PresencePerson {
  return { userId: st.user.id, name: st.user.name, colorIndex: st.user.colorIndex, mode: st.mode, lastInputAt: st.lastInputAt };
}

/**
 * People to show next to each outline row, keyed by the row's index in `items`:
 * - a heading gets the people whose presence is in this file (`fileId` equal — never just the same line
 *   number in another file) and whose `section.line` falls in [heading line, next heading line);
 * - an `\input` / `\include` row gets the people whose file is the included one (`fileOfPath`).
 * Most recently active first. `selfId` is left out.
 */
export function peopleByOutlineRow(
  items: readonly OutlineItem[],
  fileId: number,
  states: ReadonlyMap<number, ProjectPresenceState>,
  fileOfPath: (path: string) => number | null,
  selfId: number | null,
): Map<number, PresencePerson[]> {
  const out = new Map<number, PresencePerson[]>();
  const add = (index: number, st: ProjectPresenceState) => {
    const list = out.get(index) ?? [];
    list.push(toPerson(st));
    out.set(index, list);
  };
  const headings = items.map((item, index) => ({ item, index })).filter(h => h.item.includePath === null);
  const includes = items.map((item, index) => ({ item, index })).filter(h => h.item.includePath !== null);

  for (const st of latestStateByUser(states).values()) {
    if (st.user.id === selfId || st.fileId === null) continue;
    if (st.fileId === fileId && st.section) {
      const line = st.section.line;
      for (let k = 0; k < headings.length; k++) {
        const next = headings[k + 1]?.item.line ?? Infinity;
        if (line >= headings[k]!.item.line && line < next) {
          add(headings[k]!.index, st);
          break;
        }
      }
    }
    for (const { item, index } of includes) {
      if (fileOfPath(item.includePath!) === st.fileId) add(index, st);
    }
  }
  for (const list of out.values()) list.sort((a, b) => b.lastInputAt - a.lastInputAt);
  return out;
}

/** People whose presence is in `fileId` (the file tab dots), self excluded, most recently active first. */
export function peopleInFile(states: ReadonlyMap<number, ProjectPresenceState>, fileId: number, selfId: number | null): PresencePerson[] {
  return [...latestStateByUser(states).values()]
    .filter(st => st.fileId === fileId && st.user.id !== selfId)
    .map(toPerson)
    .sort((a, b) => b.lastInputAt - a.lastInputAt);
}
