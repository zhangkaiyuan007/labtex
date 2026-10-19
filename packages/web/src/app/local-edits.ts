// When the user last edited a document in this tab, for work that should hold back while they type: the
// PDF viewer swaps a new build in without its crossfade then (ARCH §8.6, D8). The editor (WP7) notes every
// change made here — typing, paste, commands — and never the changes that arrive through Yjs from others.

let lastEditAt = -Infinity;

/** The editor: the local user just changed the document. `now` is on the Date.now() clock. */
export function noteLocalEdit(now = Date.now()): void {
  lastEditAt = now;
}

/** Whether the local user edited a document less than `ms` milliseconds ago. */
export function editedWithin(ms: number, now = Date.now()): boolean {
  return now - lastEditAt < ms;
}

export function resetLocalEditsForTests(): void {
  lastEditAt = -Infinity;
}
