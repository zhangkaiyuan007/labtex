import type { ProjectPresenceState, RelPosJSON } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CollabSession } from '../../../app/contracts.ts';
import { LAST_INPUT_INTERVAL_MS, PRESENCE_THROTTLE_MS, PresenceWriter } from './writer.ts';

function fakePresence() {
  const writes: Partial<ProjectPresenceState>[] = [];
  const presence = { setLocal: (p: Partial<ProjectPresenceState>) => writes.push(p) } as unknown as CollabSession['presence'];
  return { presence, writes };
}

const head = (clock: number): RelPosJSON => ({ type: null, tname: null, item: { client: 1, clock }, assoc: 0 });

describe('PresenceWriter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('writes fileId and section at once, and only when the section changes', () => {
    const { presence, writes } = fakePresence();
    const w = new PresenceWriter(presence, { canWrite: true, activeThresholdMs: 60_000, now: () => Date.now() });
    w.setFile(4);
    expect(writes.at(-1)).toEqual({ fileId: 4, cursor: null, section: null, viewport: null });
    w.setSection({ number: '2', title: 'Method', level: 4, line: 10 });
    w.setSection({ number: '2', title: 'Method', level: 4, line: 10 });
    expect(writes.filter(p => 'section' in p && p.section)).toHaveLength(1);
  });

  it('throttles cursor and viewport to one write per 250 ms (leading and trailing), building the cursor lazily', () => {
    const { presence, writes } = fakePresence();
    const w = new PresenceWriter(presence, { canWrite: true, activeThresholdMs: 60_000, now: () => Date.now() });
    const build = vi.fn((c: number) => head(c));
    w.setCursor(1, () => build(1), 1);
    expect(writes).toHaveLength(1);   // leading edge
    for (let i = 2; i <= 20; i++) w.setCursor(1, () => build(i), i);
    w.setViewport(3, 40);
    expect(writes).toHaveLength(1);
    expect(build).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(PRESENCE_THROTTLE_MS);
    expect(writes).toHaveLength(2);   // trailing edge: the latest cursor and the viewport together
    expect(writes[1]).toEqual({ cursor: { fileId: 1, head: head(20), line: 20 }, viewport: { fromLine: 3, toLine: 40 } });
    expect(build).toHaveBeenCalledTimes(2);   // only the values that were written were built
  });

  it('does not write a cursor or viewport equal to the last one written (remote typing moves neither)', () => {
    const { presence, writes } = fakePresence();
    const w = new PresenceWriter(presence, { canWrite: true, activeThresholdMs: 60_000, now: () => Date.now() });
    w.setFile(1);
    const before = writes.length;
    w.setCursor(1, () => head(5), 3);   // leading edge
    w.setViewport(1, 30);                // trailing edge
    vi.advanceTimersByTime(PRESENCE_THROTTLE_MS);
    expect(writes).toHaveLength(before + 2);
    // Someone types elsewhere: the editor reports the same cursor and viewport again, many times.
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(PRESENCE_THROTTLE_MS);
      w.setCursor(1, () => head(5), 3);
      w.setViewport(1, 30);
    }
    vi.advanceTimersByTime(PRESENCE_THROTTLE_MS);
    expect(writes).toHaveLength(before + 2);
    // A real move goes out at once (leading edge), and only the field that changed.
    w.setCursor(1, () => head(6), 3);
    expect(writes.at(-1)).toEqual({ cursor: { fileId: 1, head: head(6), line: 3 } });
    vi.advanceTimersByTime(PRESENCE_THROTTLE_MS);
    w.setViewport(2, 31);
    expect(writes.at(-1)).toEqual({ viewport: { fromLine: 2, toLine: 31 } });
    // After a file switch (which writes cursor: null) the same cursor is news again.
    w.setFile(1);
    vi.advanceTimersByTime(PRESENCE_THROTTLE_MS);
    w.setCursor(1, () => head(6), 3);
    expect(writes.at(-1)).toEqual({ cursor: { fileId: 1, head: head(6), line: 3 } });
  });

  it('sets the mode from input and goes idle after the threshold', () => {
    const { presence, writes } = fakePresence();
    const w = new PresenceWriter(presence, { canWrite: false, activeThresholdMs: 5000, now: () => Date.now() });
    w.input();
    expect(writes.find(p => p.mode)?.mode).toBe('viewing');
    w.setCanWrite(true);
    expect(writes.at(-1)?.mode).toBe('editing');
    vi.advanceTimersByTime(4999);
    expect(writes.filter(p => p.mode === 'idle')).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(writes.at(-1)?.mode).toBe('idle');
    w.input();
    expect(writes.at(-1)?.mode).toBe('editing');
  });

  it('sends lastInputAt at most every 15 s', () => {
    const { presence, writes } = fakePresence();
    const w = new PresenceWriter(presence, { canWrite: true, activeThresholdMs: 60_000, now: () => Date.now() });
    w.input();
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(1000);
      w.input();
    }
    expect(writes.filter(p => 'lastInputAt' in p)).toHaveLength(1);
    vi.advanceTimersByTime(LAST_INPUT_INTERVAL_MS);
    w.input();
    expect(writes.filter(p => 'lastInputAt' in p)).toHaveLength(2);
  });

  it('writes following / followPaused at once; a file switch drops a pending cursor', () => {
    const { presence, writes } = fakePresence();
    const w = new PresenceWriter(presence, { canWrite: true, activeThresholdMs: 60_000, now: () => Date.now() });
    w.setCursor(1, () => head(1), 1);
    w.setCursor(1, () => head(2), 2);   // pending (inside the throttle window)
    w.setFile(2);
    vi.advanceTimersByTime(PRESENCE_THROTTLE_MS);
    expect(writes.some(p => p.cursor && p.cursor.line === 2)).toBe(false);
    w.setFollow(7, true);
    expect(writes.at(-1)).toEqual({ following: 7, followPaused: true });
    w.destroy();
    w.setFollow(null, false);
    expect(writes.at(-1)).toEqual({ following: 7, followPaused: true });
  });
});
