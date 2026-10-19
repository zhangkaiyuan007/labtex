// What every operation of the channel module shares: the late-bound Deps of main.ts, the clock, the event
// publisher and the in-memory rate limits. One context per createChannels() call (one per core).

import type { Deps } from '../contracts.ts';
import { ChannelEvents } from './events.ts';
import { MESSAGE_WINDOW_MS, SlidingWindow, TypingThrottle } from './limits.ts';

export interface ChannelCtx {
  /** Read lazily: modules constructed after channels (projects, collab, comments, history) are bound later. */
  readonly deps: Deps;
  now(): number;
  readonly events: ChannelEvents;
  readonly messageLimit: SlidingWindow;
  readonly typing: TypingThrottle;
}

export interface ChannelOptions {
  now?: () => number;
}

export function createChannelCtx(deps: Deps, opts: ChannelOptions = {}): ChannelCtx {
  return {
    deps,
    now: opts.now ?? Date.now,
    events: new ChannelEvents(deps),
    messageLimit: new SlidingWindow(MESSAGE_WINDOW_MS),
    typing: new TypingThrottle(),
  };
}
