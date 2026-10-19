// Runs the follow state machine against the live presence (ARCH §5.3 跟随模式): reacts to the followed
// person's presence and cursor, writes my `following` / `followPaused`, opens the file they are in and
// scrolls along.
//
// Starting and stopping from outside the editor: anything may set my presence `following` (the top bar's
// avatars and 👁 menu, the `?follow=` link handling of WP3); the controller sees the change and follows.
// Setting it to null stops; setting `followPaused: false` for the person already followed (clicking their
// avatar again while paused) resumes.
//
// Scrolling: when the person typed or moved the cursor within FOLLOW_TYPING_WINDOW_MS, their cursor is
// centred (at most 10 times a second); otherwise my viewport follows theirs. Their activity time is the
// latest of presence lastInputAt (sent at most every 15 s) and the moments their file-awareness cursor or
// presence cursor were seen to change — the 15 s granularity of lastInputAt alone could never tell "within
// 300 ms" (see docs/wp/WP7.md). lastInputAt is the server's receipt time (ARCH §5.3), so it is moved into the
// local clock with the offset taken at the SSE hello before it is compared with the local moments.

import { EditorView } from '@codemirror/view';
import type { ProjectPresenceState } from '@labtex/shared';
import type { CollabSession } from '../../../app/contracts.ts';
import { serverClockOffset } from '../../../app/server-clock.ts';
import type { RemoteCursor } from '../presence/remote-cursors.ts';
import { followedTab, followReducer, IDLE, presenceOf, scrollMode, type FollowEvent, type FollowState } from './machine.ts';

/** At most this often the followed cursor is scrolled to (10 per second, ARCH §5.3). */
export const FOLLOW_SCROLL_INTERVAL_MS = 100;
const TICK_MS = 250;

export interface FollowHost {
  presence: CollabSession['presence'];
  currentFileId(): number | null;
  /** Switches the editor to a file because the followed person is there (not a local input). */
  openFile(fileId: number): void;
  view(): EditorView | null;
  /** Remote cursors of the current file. */
  remoteCursors(): RemoteCursor[];
  /** Writes my following / followPaused to presence. */
  writeFollow(following: number | null, followPaused: boolean): void;
  /** Called with every new state (store, remote cursor tags). */
  onState(state: FollowState): void;
  /** Display name of a user who is not in presence (yet), for the banner. */
  nameOf?(userId: number): string | null;
  now?: () => number;
  /** serverTime − localTime (tests); default the offset of the last SSE hello. */
  serverOffset?: () => number;
}

export class FollowController {
  #host: FollowHost;
  #now: () => number;
  #state: FollowState = IDLE;
  #unsubscribe: () => void;
  #tick: ReturnType<typeof setInterval> | null = null;
  #lastScroll = -Infinity;
  #scrollTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the followed person's presence cursor last changed, as seen here. */
  #presenceCursorAt = -Infinity;
  #presenceCursorKey = '';

  constructor(host: FollowHost) {
    this.#host = host;
    this.#now = host.now ?? Date.now;
    this.#unsubscribe = host.presence.onChange(() => this.#onPresence());
    this.#onPresence();
  }

  get state(): FollowState {
    return this.#state;
  }

  follow(userId: number) {
    const state = followedTab(this.#host.presence.states(), userId);
    // Where their cursor is now is not a movement: only later changes count as "typing right now".
    this.#presenceCursorKey = JSON.stringify(state?.cursor ?? null);
    this.#presenceCursorAt = -Infinity;
    this.#dispatch({ type: 'follow', userId, state, name: this.#host.nameOf?.(userId) ?? null, now: this.#now() });
  }

  /** wheel / keydown / pointerdown in the editor. */
  localInput() {
    this.#dispatch({ type: 'localInput' });
  }

  /** Click on the banner: resume when paused, stop when following (DESIGN §2.4 table). */
  bannerClick() {
    if (this.#state.phase === 'paused') this.#dispatch({ type: 'resume' });
    else if (this.#state.phase === 'following') this.#dispatch({ type: 'escape', now: this.#now() });
  }

  /** Escape: ends following; returns whether there was anything to end. */
  escape(): boolean {
    if (this.#state.phase !== 'following' && this.#state.phase !== 'paused') return false;
    this.#dispatch({ type: 'escape', now: this.#now() });
    return true;
  }

  /** The current file's awareness changed (someone's cursor moved): keep up with the followed cursor. */
  remoteActivity() {
    if (this.#state.phase === 'following') this.#scheduleSync();
  }

  /** The editor finished switching to another file. */
  fileOpened() {
    if (this.#state.phase === 'following') this.#sync(true);
  }

  destroy() {
    this.#unsubscribe();
    if (this.#tick !== null) clearInterval(this.#tick);
    if (this.#scrollTimer !== null) clearTimeout(this.#scrollTimer);
  }

  #dispatch(event: FollowEvent) {
    const prev = this.#state;
    const next = followReducer(prev, event);
    if (next === prev) return;
    this.#state = next;
    const before = presenceOf(prev);
    const after = presenceOf(next);
    if (before.following !== after.following || before.followPaused !== after.followPaused) this.#host.writeFollow(after.following, after.followPaused);
    this.#host.onState(next);
    this.#armTick();
    // An Escape ends at once (no "已离开" banner).
    if (next.phase === 'ended' && next.ended?.reason === 'escape') this.#dispatch({ type: 'tick', now: this.#now() });
    if (next.phase === 'following' && prev.phase !== 'following') this.#sync(true);
  }

  #armTick() {
    const needed = this.#state.phase === 'ended' || this.#state.missingSince !== null;
    if (needed && this.#tick === null) this.#tick = setInterval(() => this.#dispatch({ type: 'tick', now: this.#now() }), TICK_MS);
    else if (!needed && this.#tick !== null) {
      clearInterval(this.#tick);
      this.#tick = null;
    }
  }

  #onPresence() {
    const states = this.#host.presence.states();
    // Started or stopped from outside (my own presence `following` changed under me)?
    const local = this.#host.presence.awareness.getLocalState() as Partial<ProjectPresenceState> | null;
    const mine = presenceOf(this.#state).following;
    const wanted = local?.following ?? null;
    if (wanted !== mine && this.#state.phase !== 'ended') {
      if (wanted !== null) this.follow(wanted);
      else this.#dispatch({ type: 'stop' });
      return;
    }
    // Same person, paused or resumed from outside (my own writes are synchronous, so they always agree here).
    if (wanted !== null && wanted === mine) {
      const paused = local?.followPaused === true;
      if (this.#state.phase === 'paused' && !paused) this.#dispatch({ type: 'resume' });
      else if (this.#state.phase === 'following' && paused) this.#dispatch({ type: 'localInput' });
    }
    if (this.#state.phase !== 'following' && this.#state.phase !== 'paused') return;
    const target = followedTab(states, this.#state.target!.userId);
    if (target) {
      const key = JSON.stringify(target.cursor);
      if (key !== this.#presenceCursorKey) {
        this.#presenceCursorKey = key;
        this.#presenceCursorAt = this.#now();
      }
    }
    this.#dispatch({ type: 'presence', state: target, now: this.#now() });
    if (this.#state.phase === 'following') this.#sync(false);
  }

  #scheduleSync() {
    if (this.#scrollTimer !== null) return;
    const wait = Math.max(0, this.#lastScroll + FOLLOW_SCROLL_INTERVAL_MS - this.#now());
    this.#scrollTimer = setTimeout(() => {
      this.#scrollTimer = null;
      this.#sync(false);
    }, wait);
  }

  /** Opens the person's file, then scrolls to their cursor or viewport. */
  #sync(force: boolean) {
    const userId = this.#state.target?.userId;
    if (userId === undefined || this.#state.phase !== 'following') return;
    const st = followedTab(this.#host.presence.states(), userId);
    if (!st || st.fileId === null) return;
    if (st.fileId !== this.#host.currentFileId()) {
      this.#host.openFile(st.fileId);   // fileOpened() continues from there
      return;
    }
    const view = this.#host.view();
    if (!view) return;
    const now = this.#now();
    if (!force && now - this.#lastScroll < FOLLOW_SCROLL_INTERVAL_MS) {
      this.#scheduleSync();
      return;
    }
    const cursor = this.#host.remoteCursors().find(c => c.tabId === st.tabId) ?? this.#host.remoteCursors().find(c => c.user.id === userId);
    const inputAt = st.lastInputAt - (this.#host.serverOffset ?? serverClockOffset)();
    const activity = Math.max(inputAt, this.#presenceCursorAt, cursor?.movedAt ?? -Infinity);
    const mode = scrollMode(activity, now);
    if (mode === 'cursor' && cursor) {
      this.#lastScroll = now;
      view.dispatch({ effects: EditorView.scrollIntoView(cursor.head, { y: 'center' }) });
    } else if (st.viewport) {
      const line = Math.min(Math.max(st.viewport.fromLine, 1), view.state.doc.lines);
      const top = view.lineBlockAt(view.state.doc.line(line).from).top;
      if (Math.abs(view.scrollDOM.scrollTop - top) > 1) {
        this.#lastScroll = now;
        view.scrollDOM.scrollTop = top;
      }
    }
  }
}
