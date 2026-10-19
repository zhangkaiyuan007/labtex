// Pure text helpers of the composer (DESIGN §4.9): what is being completed at the caret (@ people,
// # topics, : emoji), applying a completion, and the Markdown wrappers of the selection format bar.

export type Trigger =
  | { kind: 'mention'; query: string; from: number; to: number }
  | { kind: 'topic'; query: string; from: number; to: number }
  | { kind: 'emoji'; query: string; from: number; to: number };

/**
 * The completion the caret is in, or null. The trigger character must start the text or follow
 * whitespace (so mail addresses and "a:b" do not trigger); emoji need two characters after ":".
 */
export function triggerAt(text: string, caret: number): Trigger | null {
  const before = text.slice(0, caret);
  const m = /(^|[\s(（])([@#:])([^\s@#:]*)$/u.exec(before);
  if (!m) return null;
  const sign = m[2]!;
  const query = m[3]!;
  const from = caret - query.length - 1;
  if (sign === '@') return { kind: 'mention', query, from, to: caret };
  if (sign === '#') return { kind: 'topic', query, from, to: caret };
  if (query.length < 2 || !/^[a-z0-9_+-]+$/i.test(query)) return null;
  return { kind: 'emoji', query, from, to: caret };
}

/** Replaces the trigger's range with `insert` plus a space; returns the text and the new caret. */
export function applyCompletion(text: string, t: Pick<Trigger, 'from' | 'to'>, insert: string): { text: string; caret: number } {
  const after = text.slice(t.to);
  const spaced = after.startsWith(' ') ? insert : `${insert} `;
  const next = text.slice(0, t.from) + spaced + after;
  return { text: next, caret: t.from + spaced.length };
}

export type FormatKind = 'bold' | 'italic' | 'strike' | 'code' | 'quote' | 'link' | 'math';

/** Wraps (or prefixes) the selection with Markdown; returns the text and the selection to restore. */
export function formatSelection(text: string, start: number, end: number, kind: FormatKind): { text: string; start: number; end: number } {
  const sel = text.slice(start, end);
  const wrap = (open: string, close = open) => {
    const next = text.slice(0, start) + open + sel + close + text.slice(end);
    return { text: next, start: start + open.length, end: end + open.length };
  };
  switch (kind) {
    case 'bold': return wrap('**');
    case 'italic': return wrap('_');
    case 'strike': return wrap('~~');
    case 'code': return sel.includes('\n') ? wrap('```\n', '\n```') : wrap('`');
    case 'math': return wrap('$');
    case 'link': {
      const next = `${text.slice(0, start)}[${sel}](url)${text.slice(end)}`;
      const urlAt = start + sel.length + 3;
      return { text: next, start: urlAt, end: urlAt + 3 };
    }
    case 'quote': {
      const lineStart = text.lastIndexOf('\n', start - 1) + 1;
      const block = text.slice(lineStart, end).split('\n').map(l => `> ${l}`).join('\n');
      const next = text.slice(0, lineStart) + block + text.slice(end);
      return { text: next, start: lineStart, end: lineStart + block.length };
    }
  }
}

/** Inserts `s` at the selection (replacing it); returns the text and caret. */
export function insertAt(text: string, start: number, end: number, s: string): { text: string; caret: number } {
  return { text: text.slice(0, start) + s + text.slice(end), caret: start + s.length };
}

/** A topic reference as Markdown: a link the renderer shows inline and Markdown.tsx follows in-app. */
export function topicReference(title: string, url: string): string {
  const safe = title.replace(/[[\]\\]/g, '\\$&');
  return `[#${safe}](${url})`;
}
