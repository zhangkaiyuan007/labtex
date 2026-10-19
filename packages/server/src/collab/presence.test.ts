// The presence summary's throttle (ARCH §5.7, §11 WP3: `presence.project` at most once per second per
// project), on fake timers: the idle scan and markDirty share one throttle, and it counts publishes.

import { DEFAULT_RUNTIME_SETTINGS, type ProjectPresenceState } from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Deps } from '../contracts.ts';
import { CollabPresence } from './presence.ts';

const P = 7;
const THROTTLE = 1000;
const SCAN = 15_000;
const ACTIVE = 10_000;

function state(p: Partial<ProjectPresenceState> = {}): ProjectPresenceState {
  return {
    v: 1, user: { id: 1, name: 'A', colorIndex: 0, color: '', colorLight: '' }, tabId: 't', fileId: null, cursor: null, section: null,
    viewport: null, mode: 'editing', pdfOpen: false, following: null, followPaused: false, lastInputAt: Date.now(), ...p,
  };
}

function setup() {
  const published: Array<{ at: number; mode: string | undefined; section: string | undefined }> = [];
  const states = new Map<number, unknown>();
  const settings = { ...DEFAULT_RUNTIME_SETTINGS, editor: { ...DEFAULT_RUNTIME_SETTINGS.editor, activeThresholdMs: ACTIVE } };
  const deps = {
    db: { get: () => ({ name: 'Paper', channel_id: 1, topic_id: 2 }) },
    settings: { get: () => settings },
    access: { projectRole: () => 'owner', channelAccess: () => ({ canRead: true }) },
    events: {
      publish: (ev: { users: Array<{ mode: string; section: { title: string } | null }> }) => {
        published.push({ at: Date.now(), mode: ev.users[0]?.mode, section: ev.users[0]?.section?.title });
      },
    },
  } as unknown as Deps;
  const presence = new CollabPresence(deps, { states: () => states, projectIds: () => [P] }, { throttleMs: THROTTLE, idleScanMs: SCAN });
  presence.start();
  return { presence, states, published };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('presence.project throttle', () => {
  test('an idle transition found by the scan holds back the next change for the rest of the second', () => {
    const { presence, states, published } = setup();
    states.set(1, state());
    presence.markDirty(P);
    expect(published.map(e => e.mode)).toEqual(['editing']);

    // The scan at 15 s finds the user idle (no input for > 10 s) and publishes that.
    vi.advanceTimersByTime(SCAN);
    expect(published.map(e => e.mode)).toEqual(['editing', 'idle']);
    const idleAt = published[1]!.at;

    // A change 100 ms later waits until a second after the scan's publish.
    vi.advanceTimersByTime(100);
    states.set(1, state({ section: { number: '2', title: 'Method', level: 1, line: 9 } }));
    presence.markDirty(P);
    expect(published).toHaveLength(2);
    vi.advanceTimersByTime(THROTTLE);
    expect(published).toHaveLength(3);
    expect(published[2]).toMatchObject({ mode: 'editing', section: 'Method' });
    expect(published[2]!.at - idleAt).toBeGreaterThanOrEqual(THROTTLE);
    presence.stop();
  });

  test('runs that publish nothing do not delay the next change', () => {
    const { presence, states, published } = setup();
    states.set(1, state());
    presence.markDirty(P);
    vi.advanceTimersByTime(5 * THROTTLE);
    presence.markDirty(P);   // nothing changed: no publish
    expect(published).toHaveLength(1);
    vi.advanceTimersByTime(100);
    states.set(1, state({ mode: 'viewing' }));
    presence.markDirty(P);   // published at once: the last publish was 5 s ago
    expect(published.map(e => e.mode)).toEqual(['editing', 'viewing']);
    presence.stop();
  });

  test('a burst of changes: first and last both published, never two within a second', () => {
    const { presence, states, published } = setup();
    for (let i = 0; i < 30; i++) {
      states.set(1, state({ section: { number: String(i), title: `S${i}`, level: 1, line: i } }));
      presence.markDirty(P);
      vi.advanceTimersByTime(100);
    }
    vi.advanceTimersByTime(2 * THROTTLE);
    expect(published[0]!.section).toBe('S0');
    expect(published.at(-1)!.section).toBe('S29');
    for (let i = 1; i < published.length; i++) expect(published[i]!.at - published[i - 1]!.at).toBeGreaterThanOrEqual(THROTTLE);
    presence.stop();
  });
});

describe('forViewer and the event share one rule (§5.7, access/redact.ts)', () => {
  function withPaper(paper: { name: string; channel_id: number; topic_id: number } | undefined, roles: { project: boolean; channel: boolean }) {
    const published: unknown[] = [];
    const states = new Map<number, unknown>([[1, state()]]);
    const deps = {
      db: { get: () => paper },
      settings: { get: () => DEFAULT_RUNTIME_SETTINGS },
      access: {
        projectRole: () => (roles.project ? 'viewer' : null),
        channelAccess: () => ({ canRead: roles.channel, isMember: roles.channel, role: null }),
      },
      events: { publish: (ev: unknown) => published.push(ev) },
    } as unknown as Deps;
    return { presence: new CollabPresence(deps, { states: () => states, projectIds: () => [P] }), published };
  }

  test('a role sees the people, a channel reader the head count, anyone else nothing', () => {
    const paper = { name: 'Paper', channel_id: 3, topic_id: 9 };
    const summary = { projectId: P, channelId: 3, topicId: 9, projectName: 'Paper', userCount: 1 };
    expect(withPaper(paper, { project: true, channel: false }).presence.forViewer(1, P))
      .toEqual({ ...summary, users: [expect.objectContaining({ userId: 1, mode: 'editing' })] });
    expect(withPaper(paper, { project: false, channel: true }).presence.forViewer(1, P)).toEqual({ ...summary, users: null });
    expect(withPaper(paper, { project: false, channel: false }).presence.forViewer(1, P)).toBeNull();
  });

  test('a deleted paper or one without its topic has no summary and publishes nothing', () => {
    const { presence, published } = withPaper(undefined, { project: true, channel: true });
    expect(presence.forViewer(1, P)).toBeNull();
    presence.markDirty(P);
    expect(published).toEqual([]);
    presence.stop();
  });
});
