// Message Markdown (ARCH §8.8, DESIGN §4.6.1): markdown-it with `html: false` (raw HTML is text, so
// `<img src=x onerror=…>` shows as written), `linkify`, `breaks`, plus three small rules:
//   - math: `$…$` inline and `$$…$$` (inline or as a block) become <span class="lt-math" data-tex> holding the
//     source text; KaTeX (katex.ts, loaded on demand) renders them later in place. Until then the reader
//     sees the TeX source, never an empty gap. Dollar signs follow the Pandoc rule: the opening `$` is not
//     followed by a space, the closing one not preceded by one nor followed by a digit, so "$5 and $10"
//     stays text;
//   - @mentions of known usernames → a mention span (mine highlighted, DESIGN §4.6.1);
//   - arXiv ids and DOIs in plain text → a chip linking to arxiv.org / doi.org, purely client-side (no
//     fetching, link previews are v2).
// External links open in a new tab with rel="noopener noreferrer", links within the site stay in the tab;
// markdown-it's validateLink already drops javascript:, vbscript:, file: and non-image data: URLs.

import MarkdownIt from 'markdown-it';
import type { MarkdownIt as MarkdownItInstance, StateBlock, StateCore, StateInline, Token } from 'markdown-it';

export interface MarkdownEnv {
  /** Lower-cased username → user id, for @mentions. */
  usernames?: ReadonlyMap<string, number>;
  /** The reader, whose mentions get the solid style. */
  me?: number | null;
}

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const DOLLAR = 0x24;
const BACKSLASH = 0x5c;

/** `$…$` and inline `$$…$$`. */
function mathInline(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const start = state.pos;
  if (src.charCodeAt(start) !== DOLLAR) return false;
  const display = src.charCodeAt(start + 1) === DOLLAR;
  const open = display ? 2 : 1;
  if (start > 0 && src.charCodeAt(start - 1) === BACKSLASH) return false;
  const first = src[start + open];
  if (first === undefined || (!display && /\s/.test(first))) return false;
  let end = start + open;
  for (;;) {
    end = src.indexOf(display ? '$$' : '$', end);
    if (end < 0) return false;
    if (src.charCodeAt(end - 1) === BACKSLASH) {
      end++;
      continue;
    }
    if (!display && (/\s/.test(src[end - 1]!) || /\d/.test(src[end + 1] ?? ''))) {
      end++;
      continue;
    }
    break;
  }
  const tex = src.slice(start + open, end);
  if (tex.trim() === '') return false;
  if (!silent) {
    const token = state.push('math_inline', 'span', 0);
    token.content = tex;
    token.markup = display ? '$$' : '$';
  }
  state.pos = end + open;
  return true;
}

/** A `$$` line opening a display block that ends with a `$$` line (or a line ending in `$$`). */
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const lineText = (l: number) => state.src.slice(state.bMarks[l]! + state.tShift[l]!, state.eMarks[l]);
  const first = lineText(startLine);
  if (!first.startsWith('$$')) return false;
  const rest = first.slice(2);
  // "$$ x $$" on one line is handled by the inline rule.
  if (rest.trimEnd().endsWith('$$') && rest.trim() !== '') return false;
  let line = startLine;
  const parts = [rest];
  let closed = false;
  while (++line < endLine) {
    const text = lineText(line);
    if (text.trimEnd().endsWith('$$')) {
      parts.push(text.trimEnd().slice(0, -2));
      closed = true;
      break;
    }
    parts.push(text);
  }
  if (!closed) return false;
  if (silent) return true;
  const token = state.push('math_block', 'div', 0);
  token.content = parts.join('\n').trim();
  token.block = true;
  token.map = [startLine, line + 1];
  state.line = line + 1;
  return true;
}

/** `@username` of a known user, not glued to a preceding word character. */
function mention(state: StateInline, silent: boolean): boolean {
  if (state.src.charCodeAt(state.pos) !== 0x40) return false;
  const prev = state.pos > 0 ? state.src[state.pos - 1]! : '';
  if (/[\p{L}\p{N}_@.]/u.test(prev)) return false;
  const m = /^@([a-z0-9][a-z0-9_.-]{0,31})/i.exec(state.src.slice(state.pos));
  if (!m) return false;
  const name = m[1]!.replace(/[._-]+$/, '');
  const env = state.env as MarkdownEnv;
  const id = env.usernames?.get(name.toLowerCase());
  if (id === undefined) return false;
  if (!silent) {
    const token = state.push('mention', 'span', 0);
    token.content = name;
    token.meta = { id, mine: id === env.me };
  }
  state.pos += 1 + name.length;
  return true;
}

/** Lucide "book-open" at 12px, inline because the chips live in generated HTML. */
const BOOK_ICON = '<svg class="lt-ref-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 '
  + '4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/></svg>';

const ARXIV = /\b(?:arXiv:\s?)(\d{4}\.\d{4,5}(?:v\d+)?)\b/gi;
const DOI = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]*[A-Za-z0-9])/g;

const ARXIV_URL = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?\/?$/i;
const DOI_URL = /^https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/\S+)$/i;

/** Text → escaped text with arXiv / DOI chips. */
function chips(text: string): string {
  const parts: string[] = [];
  let last = 0;
  const hits: Array<{ at: number; len: number; html: string }> = [];
  for (const m of text.matchAll(ARXIV)) {
    hits.push({ at: m.index, len: m[0].length,
      html: `<a class="lt-ref-chip" href="https://arxiv.org/abs/${escapeAttr(m[1]!)}" target="_blank" rel="noopener noreferrer">${BOOK_ICON}arXiv:${escapeText(m[1]!)}</a>` });
  }
  for (const m of text.matchAll(DOI)) {
    if (hits.some(h => m.index < h.at + h.len && h.at < m.index + m[0].length)) continue;
    hits.push({ at: m.index, len: m[0].length,
      html: `<a class="lt-ref-chip" href="https://doi.org/${escapeAttr(m[1]!)}" target="_blank" rel="noopener noreferrer">${BOOK_ICON}${escapeText(m[1]!)}</a>` });
  }
  hits.sort((a, b) => a.at - b.at);
  for (const h of hits) {
    parts.push(escapeText(text.slice(last, h.at)), h.html);
    last = h.at + h.len;
  }
  parts.push(escapeText(text.slice(last)));
  return parts.join('');
}

/** Whether inline token `i` sits between a link_open and its link_close (no chips inside links). */
function insideLink(tokens: readonly Token[], i: number): boolean {
  let depth = 0;
  for (let j = 0; j < i; j++) {
    if (tokens[j]!.type === 'link_open') depth++;
    else if (tokens[j]!.type === 'link_close') depth--;
  }
  return depth > 0;
}

/**
 * Core rule after linkify: an autolinked arxiv.org/abs/… or doi.org/… URL becomes the same chip as a
 * plain-text identifier (DESIGN §4.6.1), its text shortened to the identifier.
 */
function refChipLinks(state: StateCore): void {
  for (const block of state.tokens) {
    const children = block.children;
    if (block.type !== 'inline' || !children) continue;
    for (let i = 0; i + 2 < children.length; i++) {
      const open = children[i]!;
      if (open.type !== 'link_open' || open.markup !== 'linkify') continue;
      const href = String(open.attrGet('href') ?? '');
      const arxiv = ARXIV_URL.exec(href);
      const doi = arxiv ? null : DOI_URL.exec(href);
      if (!arxiv && !doi) continue;
      open.attrJoin('class', 'lt-ref-chip');
      open.meta = { ...(open.meta as object | null), refChip: true };
      children[i + 1]!.content = arxiv ? `arXiv:${arxiv[1]}` : doi![1]!;
    }
  }
}

function createRenderer(): MarkdownItInstance {
  const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });
  md.disable(['image']);   // images come as attachments; remote images would leak the reader's IP
  md.inline.ruler.after('escape', 'math_inline', mathInline);
  md.block.ruler.after('blockquote', 'math_block', mathBlock, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  md.inline.ruler.push('mention', mention);
  md.core.ruler.after('linkify', 'ref_chip_links', refChipLinks);

  md.renderer.rules.math_inline = (tokens, i) => {
    const t = tokens[i]!;
    return `<span class="lt-math" data-tex="${escapeAttr(t.content)}" data-display="${t.markup === '$$' ? '1' : '0'}">${escapeText(t.markup + t.content + t.markup)}</span>`;
  };
  md.renderer.rules.math_block = (tokens, i) => {
    const t = tokens[i]!;
    return `<div class="lt-math lt-math-block" data-tex="${escapeAttr(t.content)}" data-display="1">${escapeText(`$$${t.content}$$`)}</div>\n`;
  };
  md.renderer.rules.mention = (tokens, i) => {
    const t = tokens[i]!;
    const meta = t.meta as { id: number; mine: boolean };
    return `<span class="lt-mention" data-user-id="${meta.id}"${meta.mine ? ' data-mine=""' : ''}>@${escapeText(t.content)}</span>`;
  };
  md.renderer.rules.text = (tokens, i) => (insideLink(tokens, i) ? escapeText(tokens[i]!.content) : chips(tokens[i]!.content));

  const defaultLinkOpen = md.renderer.rules.link_open ?? ((tokens, i, options, _env, self) => self.renderToken(tokens, i, options));
  md.renderer.rules.link_open = (tokens, i, options, env, self) => {
    // Links within the site (a "# 话题" reference) stay in the tab; Markdown.tsx routes them in-app.
    const href = String(tokens[i]!.attrGet('href') ?? '');
    if (!href.startsWith('/') || href.startsWith('//')) {
      tokens[i]!.attrSet('target', '_blank');
      tokens[i]!.attrSet('rel', 'noopener noreferrer');
    }
    const icon = (tokens[i]!.meta as { refChip?: boolean } | null)?.refChip ? BOOK_ICON : '';
    return defaultLinkOpen(tokens, i, options, env, self) + icon;
  };
  return md;
}

let renderer: MarkdownItInstance | null = null;

/** Message Markdown → HTML (safe to inject: no raw HTML, attributes escaped). */
export function renderMarkdown(body: string, env: MarkdownEnv = {}): string {
  renderer ??= createRenderer();
  return renderer.render(body, { ...env });
}

/** Whether a body may contain math, i.e. whether KaTeX is worth loading for it (ARCH §8.8: any `$`). */
export function mayContainMath(body: string): boolean {
  return body.includes('$');
}
