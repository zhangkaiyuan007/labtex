import { describe, expect, test } from 'vitest';
import {
  comparisonOf, EMPTY_TREE_SHA, extendTo, fromChoices, initialComparison, selectedShas, toChoices,
} from './selection.ts';
import { commit, sha } from './test-fixtures.ts';

// Newest first, as the API lists them: 5, 4, 3, 2, 1.
const list = [5, 4, 3, 2, 1].map(n => commit(n));

describe('comparisons', () => {
  test('one snapshot compares with its parent; the first with the empty tree', () => {
    expect(comparisonOf(list[1]!)).toEqual({ from: sha(3), to: sha(4) });
    expect(comparisonOf(list[4]!)).toEqual({ from: EMPTY_TREE_SHA, to: sha(1) });
  });

  test('shift-click spans from the older end’s parent to the newer end, in either direction', () => {
    expect(extendTo(list, sha(4), sha(2))).toEqual({ from: sha(1), to: sha(4) });
    expect(extendTo(list, sha(2), sha(4))).toEqual({ from: sha(1), to: sha(4) });
    expect(extendTo(list, sha(1), sha(3))).toEqual({ from: EMPTY_TREE_SHA, to: sha(3) });
    expect(extendTo(list, sha(9), sha(3))).toBeNull();
  });

  test('selected snapshots are those whose changes the comparison contains', () => {
    expect([...selectedShas(list, { from: sha(1), to: sha(4) })]).toEqual([sha(4), sha(3), sha(2)]);
    expect([...selectedShas(list, comparisonOf(list[0]!))]).toEqual([sha(5)]);
    expect([...selectedShas(list, { from: EMPTY_TREE_SHA, to: sha(2) })]).toEqual([sha(2), sha(1)]);
    expect([...selectedShas(list, { from: 'f'.repeat(40), to: sha(3) })]).toEqual([sha(3), sha(2), sha(1)]);   // base not loaded
    expect(selectedShas(list, null).size).toBe(0);
  });

  test('pickers only offer a valid other end', () => {
    const cmp = { from: sha(2), to: sha(4) };
    expect(fromChoices(list, cmp).map(c => c.sha)).toEqual([sha(3), sha(2), sha(1)]);
    expect(toChoices(list, cmp).map(c => c.sha)).toEqual([sha(5), sha(4), sha(3)]);
    expect(toChoices(list, { from: EMPTY_TREE_SHA, to: sha(1) })).toHaveLength(5);
  });

  test('the page opens on the URL’s snapshot, else the newest', () => {
    expect(initialComparison(list, null)).toEqual({ from: sha(4), to: sha(5) });
    expect(initialComparison(list, sha(2))).toEqual({ from: sha(1), to: sha(2) });
    expect(initialComparison(list, 'e'.repeat(40))).toBeNull();
    expect(initialComparison([], null)).toBeNull();
  });
});
