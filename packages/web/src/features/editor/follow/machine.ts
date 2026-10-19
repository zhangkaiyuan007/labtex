// The follow state machine (ARCH §5.3 "跟随模式", DESIGN §2.4 跟随提示条). Pure: the controller feeds it
// events and applies the outcome (presence fields, banner, scrolling).
//
//   idle ──follow(user)──► following ──localInput (wheel / keydown / pointerdown)──► paused
//                              ▲                                                      │
//                              └──────────────── resume (click the banner) ───────────┘
//   following / paused ──escape, or the person absent from presence for 3 s──► ended ──► idle
//
// While paused, `following` stays and `followPaused` is true, so the followed person still counts me as a
// follower. ended by Escape is left at once (the banner just disappears); ended because the person left
// shows "张三 已离开" for ENDED_VISIBLE_MS, then idle.

import type { ProjectPresenceState } from '@labtex/shared';

/** The followed person must be missing from presence this long before following ends. */
export const ABSENT_GRACE_MS = 3000;
/** How long "张三 已离开" stays before the banner goes. */
export const ENDED_VISIBLE_MS = 3000;
/** The person counts as typing / moving the cursor when their last activity is this recent: scroll to their cursor. */
export const FOLLOW_TYPING_WINDOW_MS = 300;

export type FollowPhase = 'idle' | 'following' | 'paused' | 'ended';

/** What the banner says about the person (name and section), captured from their presence. */
export interface FollowTarget {
  userId: number;
  name: string;
  colorIndex: number;
  fileId: number | null;
  section: { number: string | null; title: string } | null;
}

export interface FollowState {
  phase: FollowPhase;
  target: FollowTarget | null;
  /** Paused, and the person moved to another file or section since: "张三 已移到 §4 · 点此跟上". */
  moved: boolean;
  /** Where the person was when I paused (file and section), to tell whether they moved. */
  pausedPlace: string | null;
  /** When the person was first seen missing (following / paused), else null. */
  missingSince: number | null;
  /** ended: why, and since when. */
  ended: { reason: 'left' | 'escape'; at: number } | null;
}

export type FollowEvent =
  /** `name`: the person's display name for the banner while they are not in presence. */
  | { type: 'follow'; userId: number; state: ProjectPresenceState | null; name?: string | null; now: number }
  | { type: 'localInput' }
  | { type: 'resume' }
  | { type: 'escape'; now: number }
  /** The followed person's latest presence (null = not in presence). */
  | { type: 'presence'; state: ProjectPresenceState | null; now: number }
  | { type: 'tick'; now: number }
  /** Someone set my presence `following` to null (another control, e.g. the top bar). */
  | { type: 'stop' };

export const IDLE: FollowState = { phase: 'idle', target: null, moved: false, pausedPlace: null, missingSince: null, ended: null };

function targetOf(userId: number, st: ProjectPresenceState | null, prev: FollowTarget | null, name?: string | null): FollowTarget {
  if (!st) return prev ?? { userId, name: name ?? String(userId), colorIndex: 0, fileId: null, section: null };
  return {
    userId,
    name: st.user.name,
    colorIndex: st.user.colorIndex,
    fileId: st.fileId,
    section: st.section ? { number: st.section.number, title: st.section.title } : null,
  };
}

const placeKey = (t: FollowTarget | null) => (t ? `${t.fileId}|${t.section?.number ?? ''}|${t.section?.title ?? ''}` : '');

export function followReducer(state: FollowState, event: FollowEvent): FollowState {
  const active = state.phase === 'following' || state.phase === 'paused';
  switch (event.type) {
    case 'follow':
      // Someone not in presence (a `?follow=` link after they left, a stale avatar): the grace starts now, so
      // following ends after ABSENT_GRACE_MS even if presence stays quiet meanwhile.
      return { ...IDLE, phase: 'following', target: targetOf(event.userId, event.state, null, event.name), missingSince: event.state ? null : event.now };
    case 'localInput':
      return state.phase === 'following' ? { ...state, phase: 'paused', moved: false, pausedPlace: placeKey(state.target) } : state;
    case 'resume':
      return state.phase === 'paused' ? { ...state, phase: 'following', moved: false, pausedPlace: null } : state;
    case 'escape':
      return active ? { ...state, phase: 'ended', missingSince: null, ended: { reason: 'escape', at: event.now } } : state;
    case 'stop':
      return state.phase === 'idle' ? state : IDLE;
    case 'presence': {
      if (!active || !state.target) return state;
      if (!event.state) return absent(state, event.now);
      const target = targetOf(state.target.userId, event.state, state.target);
      let pausedPlace = state.pausedPlace;
      // Paused while the person's section in this file was not known yet (they had just opened it, and their
      // outline is published a moment later): the section that arrives is where they were, not a move.
      if (state.phase === 'paused' && !state.moved && pausedPlace === placeKey({ ...target, section: null })) pausedPlace = placeKey(target);
      const moved = state.phase === 'paused' && placeKey(target) !== pausedPlace;
      return { ...state, target, moved, pausedPlace, missingSince: null };
    }
    case 'tick': {
      if (state.phase === 'ended' && state.ended && event.now - state.ended.at >= (state.ended.reason === 'escape' ? 0 : ENDED_VISIBLE_MS)) return IDLE;
      if (active && state.missingSince !== null) return absent(state, event.now);
      return state;
    }
  }
}

function absent(state: FollowState, now: number): FollowState {
  const since = state.missingSince ?? now;
  if (now - since >= ABSENT_GRACE_MS) return { ...state, phase: 'ended', missingSince: null, ended: { reason: 'left', at: now } };
  return state.missingSince === null ? { ...state, missingSince: since } : state;
}

/** The presence fields that express a follow state (ARCH §5.3). */
export function presenceOf(state: FollowState): { following: number | null; followPaused: boolean } {
  if (state.phase === 'following') return { following: state.target!.userId, followPaused: false };
  if (state.phase === 'paused') return { following: state.target!.userId, followPaused: true };
  return { following: null, followPaused: false };
}

/** Section text for the banner: "§3.2", or the title of an unnumbered section. */
export function sectionLabel(section: FollowTarget['section']): string | null {
  if (!section) return null;
  return section.number !== null ? `§${section.number}` : section.title || null;
}

/** The banner text of each state (DESIGN §2.4), or null when no banner shows. */
export function bannerText(state: FollowState): string | null {
  const t = state.target;
  if (!t) return null;
  const where = sectionLabel(t.section);
  switch (state.phase) {
    case 'following':
      return where ? `正在跟随 ${t.name} · ${where}` : `正在跟随 ${t.name}`;
    case 'paused':
      return state.moved ? `${t.name} 已移到 ${where ?? '别处'} · 点此跟上` : `跟随已暂停 · 点此回到 ${t.name}`;
    case 'ended':
      return state.ended?.reason === 'left' ? `${t.name} 已离开` : null;
    default:
      return null;
  }
}

/**
 * How to scroll to the followed person: to their cursor (centred) while they type or move the cursor
 * (activity within FOLLOW_TYPING_WINDOW_MS), otherwise to their viewport. Never both.
 */
export function scrollMode(lastActivity: number, now: number): 'cursor' | 'viewport' {
  return now - lastActivity <= FOLLOW_TYPING_WINDOW_MS ? 'cursor' : 'viewport';
}

/** Of several tabs of the same person, the one with the latest input (ARCH §5.3). */
export function followedTab(states: ReadonlyMap<number, ProjectPresenceState>, userId: number): ProjectPresenceState | null {
  let best: ProjectPresenceState | null = null;
  for (const st of states.values()) {
    if (st.user.id === userId && (!best || st.lastInputAt > best.lastInputAt)) best = st;
  }
  return best;
}
