// @mentions in a message body (DESIGN §4.6.1, ARCH §5.6 `mention`). A mention is `@username` where the
// username follows the users.username rule (^[a-z0-9][a-z0-9_.-]*$, case-insensitive), not inside inline
// code or a code block, and not glued to a preceding word character (so mail@example.com is not one).
// Trailing punctuation that may end a sentence ("@alice." / "@bob-") is not part of the name.

const CODE_FENCE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE = /`[^`\n]*`/g;
const MENTION = /(^|[^\p{L}\p{N}_@.])@([a-z0-9][a-z0-9_.-]{0,31})/giu;

/** Lower-cased, de-duplicated usernames mentioned in `body`, in order of first appearance. */
export function mentionedUsernames(body: string): string[] {
  const text = body.replace(CODE_FENCE, ' ').replace(INLINE_CODE, ' ');
  const out: string[] = [];
  for (const m of text.matchAll(MENTION)) {
    const name = m[2]!.replace(/[._-]+$/, '').toLowerCase();
    if (name.length >= 2 && !out.includes(name)) out.push(name);
  }
  return out;
}
