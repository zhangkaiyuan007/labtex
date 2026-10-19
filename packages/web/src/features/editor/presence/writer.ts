// Writes this tab's part of the project presence (ARCH §5.3 ProjectPresenceState): the open file, the
// cursor, the outline section it is in, the viewport, the mode and the last input time. The update rates
// are ARCH §5.3's: fileId / section / mode / following / followPaused at once, cursor and viewport at most
// every 250 ms (leading and trailing edge), lastInputAt at most every 15 s.
//
// A cursor or viewport equal to the one last written is not written again. Other people's typing moves the
// text around my cursor all the time (its line shifts, the editor's geometry changes) without moving the
// cursor itself, and every presence write is broadcast to the whole project: y-protocols sends an awareness
// update even when the state is deep-equal to the previous one.
//
// mode: no input for `activeThresholdMs` → 'idle'; otherwise 'editing' for someone who can write the file
// and 'viewing' for a read-only role.

import type { ProjectPresenceState, RelPosJSON } from '@labtex/shared';
import type { CollabSession } from '../../../app/contracts.ts';

export const PRESENCE_THROTTLE_MS = 250;
export const LAST_INPUT_INTERVAL_MS = 15_000;

type Presence = CollabSession['presence'];
type Section = ProjectPresenceState['section'];

export interface PresenceWriterOptions {
  canWrite: boolean;
  /** PublicSettings.editor.activeThresholdMs (default 60 000). */
  activeThresholdMs: number;
  now?: () => number;
}

export class PresenceWriter {
  #presence: Presence;
  #canWrite: boolean;
  #threshold: number;
  #now: () => number;

  #pending: Partial<ProjectPresenceState> = {};
  /** A cursor waiting for the next throttled write (its relative position is built then). */
  #cursor: { fileId: number; head: () => RelPosJSON; line: number } | null = null;
  #throttleTimer: ReturnType<typeof setTimeout> | null = null;
  #lastThrottledWrite = -Infinity;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #lastInputWritten = -Infinity;
  #mode: ProjectPresenceState['mode'] | null = null;
  #sectionKey = '';
  /** The cursor and viewport last written (JSON), to skip writing them again unchanged. */
  #cursorKey = '';
  #viewportKey = '';
  #destroyed = false;

  constructor(presence: Presence, opts: PresenceWriterOptions) {
    this.#presence = presence;
    this.#canWrite = opts.canWrite;
    this.#threshold = opts.activeThresholdMs;
    this.#now = opts.now ?? Date.now;
  }

  /** Role changes (collab reconnects with another role): the mode follows at the next input. */
  setCanWrite(canWrite: boolean) {
    this.#canWrite = canWrite;
    if (this.#mode !== null && this.#mode !== 'idle') this.#setMode(canWrite ? 'editing' : 'viewing');
  }

  /** The file this tab shows (null when none); resets the per-file fields. */
  setFile(fileId: number | null) {
    // A cursor or viewport still waiting for the throttle belongs to the previous file: drop it.
    this.#cursor = null;
    delete this.#pending.cursor;
    delete this.#pending.viewport;
    this.#sectionKey = '';
    this.#write({ fileId, cursor: null, section: null, viewport: null });
    this.#cursorKey = this.#viewportKey = 'null';
  }

  setSection(section: Section) {
    const key = JSON.stringify(section);
    if (key === this.#sectionKey) return;
    this.#sectionKey = key;
    this.#write({ section });
  }

  /**
   * The cursor moved (or the text around it changed). `head` is called only when the throttled write goes
   * out: building a relative position walks the Y.Text, which is wasted work on every remote keystroke.
   */
  setCursor(fileId: number, head: () => RelPosJSON, line: number) {
    this.#cursor = { fileId, head, line };
    this.#throttled({});
  }

  setViewport(fromLine: number, toLine: number) {
    this.#throttled({ viewport: { fromLine, toLine } });
  }

  setFollow(following: number | null, followPaused: boolean) {
    this.#write({ following, followPaused });
  }

  /** A keystroke, cursor move or scroll by the user. */
  input() {
    const now = this.#now();
    this.#setMode(this.#canWrite ? 'editing' : 'viewing');
    if (now - this.#lastInputWritten >= LAST_INPUT_INTERVAL_MS) {
      this.#lastInputWritten = now;
      this.#write({ lastInputAt: now });
    }
    if (this.#idleTimer !== null) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      this.#setMode('idle');
    }, this.#threshold);
  }

  destroy() {
    this.#flushThrottled();
    this.#destroyed = true;
    if (this.#throttleTimer !== null) clearTimeout(this.#throttleTimer);
    if (this.#idleTimer !== null) clearTimeout(this.#idleTimer);
  }

  #setMode(mode: ProjectPresenceState['mode']) {
    if (mode === this.#mode) return;
    this.#mode = mode;
    this.#write({ mode });
  }

  #write(p: Partial<ProjectPresenceState>) {
    if (this.#destroyed) return;
    // Anything pending for the same keys is superseded by this immediate write.
    for (const k of Object.keys(p) as (keyof ProjectPresenceState)[]) delete this.#pending[k];
    if ('cursor' in p) this.#cursor = null;
    this.#presence.setLocal(p);
  }

  #throttled(p: Partial<ProjectPresenceState>) {
    if (this.#destroyed) return;
    Object.assign(this.#pending, p);
    const now = this.#now();
    const wait = this.#lastThrottledWrite + PRESENCE_THROTTLE_MS - now;
    if (wait <= 0 && this.#throttleTimer === null) {
      this.#flushThrottled();
      return;
    }
    this.#throttleTimer ??= setTimeout(() => {
      this.#throttleTimer = null;
      this.#flushThrottled();
    }, Math.max(wait, 0));
  }

  #flushThrottled() {
    if (this.#cursor) {
      const { fileId, head, line } = this.#cursor;
      this.#cursor = null;
      this.#pending.cursor = { fileId, head: head(), line };
    }
    if ('cursor' in this.#pending) {
      const key = JSON.stringify(this.#pending.cursor);
      if (key === this.#cursorKey) delete this.#pending.cursor;
      else this.#cursorKey = key;
    }
    if ('viewport' in this.#pending) {
      const key = JSON.stringify(this.#pending.viewport);
      if (key === this.#viewportKey) delete this.#pending.viewport;
      else this.#viewportKey = key;
    }
    if (Object.keys(this.#pending).length === 0) return;
    const p = this.#pending;
    this.#pending = {};
    this.#lastThrottledWrite = this.#now();
    if (!this.#destroyed) this.#presence.setLocal(p);
  }
}
