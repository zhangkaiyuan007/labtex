// Names in the browser's own storage and messaging that more than one feature (or a feature and the app
// shell) uses: one definition each, so a writer and its readers cannot drift apart. A key that only one
// feature touches stays in that feature.

/** localStorage: the file the editor showed last in a paper. WP7's editor writes it; WP3's workspace opens it first (ARCH §8.13). */
export const lastFileKey = (projectId: number) => `lt.lastFile.${projectId}`;

/**
 * localStorage: the prefix of a user's unsent message drafts (WP2's composers append the draft's own key).
 * An explicit sign-out deletes them (stores/session.ts signOut); an expired session keeps them.
 */
export const draftKeyPrefix = (userId: number) => `lt.draft.${userId}.`;

/**
 * BroadcastChannel of the spell checker: the personal dictionary in the settings (WP1) tells the editors
 * (WP7) of every tab, this one included, that a word was added, so its squiggles go at once (DESIGN §2.4).
 */
export const SPELLING_CHANNEL = 'lt-spelling';

/** The one message on SPELLING_CHANNEL. A removed word is picked up when an editor next loads the dictionary. */
export interface SpellingMessage { type: 'learned'; word: string }

/** Whether a message received on SPELLING_CHANNEL is a SpellingMessage (other tabs may run another version). */
export function isSpellingMessage(v: unknown): v is SpellingMessage {
  const m = v as Partial<SpellingMessage> | null;
  return typeof m === 'object' && m !== null && m.type === 'learned' && typeof m.word === 'string';
}
