import { describe, expect, it } from 'vitest';
import { ProjectPresenceStateSchema, RecentEditSchema, type ProjectPresenceState } from './awareness.ts';
import { awarenessColors } from './colors.ts';

const state = (): ProjectPresenceState => ({
  v: 1,
  user: { id: 3, name: '张三', colorIndex: 2, ...awarenessColors(2) },
  tabId: 'k3j2h1',
  fileId: 12,
  cursor: { fileId: 12, head: { type: { client: 99, clock: 4 }, tname: null, item: { client: 99, clock: 17 }, assoc: 0 }, line: 40 },
  section: { number: '3.2', title: 'Setup', level: 5, line: 31 },
  viewport: { fromLine: 20, toLine: 70 },
  mode: 'editing',
  pdfOpen: true,
  following: null,
  followPaused: false,
  lastInputAt: 1_760_430_000_000,
});

describe('ProjectPresenceStateSchema', () => {
  it('accepts a full state and the minimal idle state of §5.4', () => {
    expect(ProjectPresenceStateSchema.safeParse(state()).success).toBe(true);
    const minimal = { v: 1, user: state().user, tabId: 'x', fileId: null, cursor: null, section: null, viewport: null,
      mode: 'idle', pdfOpen: false, following: null, followPaused: false, lastInputAt: 0 };
    expect(ProjectPresenceStateSchema.safeParse(minimal).success).toBe(true);
  });

  it.each([
    ['an extra field', (s: Record<string, unknown>) => { s.extra = 1; }],
    ['a missing field', (s: Record<string, unknown>) => { delete s.pdfOpen; }],
    ['another version', (s: Record<string, unknown>) => { s.v = 2; }],
    ['a long section title', (s: Record<string, unknown>) => { (s.section as { title: string }).title = 'x'.repeat(201); }],
    ['an unknown mode', (s: Record<string, unknown>) => { s.mode = 'typing'; }],
    ['a bad colour index', (s: Record<string, unknown>) => { (s.user as { colorIndex: number }).colorIndex = 9; }],
    ['a fractional file id', (s: Record<string, unknown>) => { s.fileId = 1.5; }],
    ['junk in a relative position', (s: Record<string, unknown>) => { (s.cursor as { head: Record<string, unknown> }).head.x = 1; }],
  ])('rejects %s', (_, mutate) => {
    const s = state() as unknown as Record<string, unknown>;
    mutate(s);
    expect(ProjectPresenceStateSchema.safeParse(s).success).toBe(false);
  });
});

describe('RecentEditSchema', () => {
  it('accepts relative positions as Y.relativePositionToJSON emits them', () => {
    expect(RecentEditSchema.safeParse({ u: 3, from: { item: { client: 1, clock: 2 }, assoc: 0 }, to: { type: { client: 1, clock: 0 }, assoc: -1 }, at: 5 }).success).toBe(true);
    expect(RecentEditSchema.safeParse({ u: 3, from: {}, to: { tname: 'content' }, at: 5 }).success).toBe(true);
  });
});
