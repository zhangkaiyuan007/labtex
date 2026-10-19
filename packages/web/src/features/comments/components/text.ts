// Small text helpers of the comment components.

/** Last line of a quote starting on `lineHint` (a trailing line break does not reach the next line). */
export function lineEndOf(lineHint: number, quotedText: string): number {
  const body = quotedText.endsWith('\n') ? quotedText.slice(0, -1) : quotedText;
  let n = 0;
  for (let i = body.indexOf('\n'); i !== -1; i = body.indexOf('\n', i + 1)) n++;
  return lineHint + n;
}

/** The `@partial` being typed right before the caret, or null (same boundary rule as the server's parser). */
export function mentionAtCaret(text: string, caret: number): { start: number; query: string } | null {
  const m = /(?:^|[^\p{L}\p{N}_@])@([a-z0-9_.-]{0,32})$/iu.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: caret - m[1]!.length - 1, query: m[1]!.toLowerCase() };
}

/**
 * Ids of the known users @-mentioned in `body`, in order of first mention — the rule of the server's parser
 * (server/src/comments/mentions.ts, which the web bundle cannot import): `@username` not glued to a word
 * before it, a trailing '.', '-' or '_' tolerated (`@bob.` tries `bob.`, then `bob`), disabled users skipped.
 */
export function mentionedUserIds(body: string, users: Iterable<{ id: number; username: string; disabled: boolean }>): number[] {
  const byName = new Map<string, number>();
  for (const u of users) if (!u.disabled) byName.set(u.username.toLowerCase(), u.id);
  const ids: number[] = [];
  for (const m of body.matchAll(/(?<![\p{L}\p{N}_@])@([a-z0-9][a-z0-9_.-]{0,40})/giu)) {
    for (let name = m[1]!.toLowerCase(); name.length >= 1; name = name.slice(0, -1)) {
      const id = byName.get(name);
      if (id !== undefined) {
        if (!ids.includes(id)) ids.push(id);
        break;
      }
      if (!/[._-]$/.test(name) || name.length <= 2) break;
    }
  }
  return ids;
}

/** A fresh idempotency key for a request (ARCH §3.3 clientNonce). */
export function newNonce(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * The clientNonce of one box (the draft card, a card's reply box). Sending the same text again after a
 * failure reuses the key, so a request that reached the server but whose answer was lost is answered with
 * the comment it already stored (#65 / #66 are idempotent per nonce) instead of storing it twice. Other
 * text, or a send that went through (`sent()`), takes a fresh key.
 */
export class SendNonce {
  #body: string | null = null;
  #nonce = '';

  for(body: string): string {
    if (body !== this.#body) {
      this.#body = body;
      this.#nonce = newNonce();
    }
    return this.#nonce;
  }

  sent(): void {
    this.#body = null;
  }
}

/** A duration token in milliseconds (e.g. --lt-dur-base, 0 under reduced motion), or `fallback` without styles. */
export function cssDurationMs(name: string, fallback: number): number {
  if (typeof getComputedStyle !== 'function' || typeof document === 'undefined') return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const m = /^(\d+(?:\.\d+)?)(ms|s)$/.exec(raw);
  if (!m) return fallback;
  return Number(m[1]) * (m[2] === 's' ? 1000 : 1);
}

export const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
