// Page-margin "来自频道" markers (ARCH §8.7 页边标记, appendix D; DESIGN §2.4 编辑器窗格, §2.5): a 24-wide
// strip at the right of the text with a speech bubble at every line a channel message quotes; a click
// opens that message (/c/:channelId/t/:topicId/m/:messageId — the channel page resolves a message that has
// moved since, ARCH §8.1).
//
// Data: GET /api/projects/:id/quotes?fileId (#98) in qk.quotes(projectId, fileId), kept current by the
// message.created / message.updated handlers (data/events.ts). Positions come from the quote's Yjs anchor
// resolved against this file's live document (app/anchors.ts), so a marker follows its text as people
// type; quotes the server marked detached, or whose anchor no longer resolves here, get no marker.
//
// The strip is a host element of its own in the editor's scrollDOM, next to WP8's review column. There is no
// contract for drawing into the review column, so the merge DESIGN asks for (one 24 px strip for comments and
// channel quotes) is done in CSS (margin.css): while the review column is collapsed to its strip, this host
// takes no width and its bubbles sit over that strip. It is 0 wide while the file has no live quote.
// On a row where that strip also has a comment icon, the bubble would cover it: such a marker is flagged
// (data-beside-comment) and drawn as a small badge in the icon's corner instead, so both stay clickable.
// The plugin watches the review host's DOM to notice comment icons appearing, moving and going.

import type { Extension } from '@codemirror/state';
import { ViewPlugin, type EditorView, type PluginValue, type ViewUpdate } from '@codemirror/view';
import type { Message, ProjectDetail, Topic } from '@labtex/shared';
import { hashKey } from '@tanstack/react-query';
import { resolveAnchor } from '../../../app/anchors.ts';
import type { EditorExtContext } from '../../../app/contracts.ts';
import { links, navigate } from '../../../app/links.ts';
import { stripMarkdown } from '../../../app/notify.ts';
import { qk, queryClient } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { quotesQuery } from '../data/queries.ts';
import './margin.css';

/** Lucide "message-circle" (ISC), inline because the strip is plain DOM. */
const BUBBLE_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 '
  + '3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719"/></svg>';

const EXCERPT_CHARS = 60;
/** Height of a strip cell, ours and WP8's comment icons alike (--lt-review-mini-w). */
const CELL_PX = 24;
/** WP8's placed strip icons (features/comments ReviewColumn, mode 'strip'); see docs/wp/WP2.md 集成者要核对的. */
const REVIEW_HOST = ':scope > .lt-review-host';
const COMMENT_ICONS = '.lt-review-strip-icon[data-placed]';

export interface MarkerSpot {
  /** Top of the quoted line, in document pixels (EditorView.lineBlockAt). */
  top: number;
  /** The quotes starting on that line, newest first. */
  messages: Message[];
}

/**
 * The markers to draw: one per line, carrying the quotes that start on it. `locate` returns the line top
 * of a quote, or null when it has no place in the current text.
 */
export function markerSpots(quotes: readonly Message[], locate: (m: Message) => number | null): MarkerSpot[] {
  const byTop = new Map<number, Message[]>();
  for (const m of quotes) {
    if (m.kind !== 'quote' || !m.anchor || m.deleted || m.anchorState === 'detached' || m.container.kind !== 'topic') continue;
    const top = locate(m);
    if (top === null) continue;
    const list = byTop.get(top) ?? [];
    list.push(m);
    byTop.set(top, list);
  }
  return [...byTop].sort((a, b) => a[0] - b[0]).map(([top, messages]) => ({ top, messages: messages.sort((a, b) => b.id - a.id) }));
}

/**
 * Which marker tops share a strip cell with a comment icon (both in the same coordinates, each cell
 * `cell` px tall from its top): those markers would cover the icon.
 */
export function besideComments(markTops: readonly number[], commentTops: readonly number[], cell = CELL_PX): Set<number> {
  const out = new Set<number>();
  for (const t of markTops) if (commentTops.some(c => Math.abs(c - t) < cell)) out.add(t);
  return out;
}

/** The channel of a topic, from whatever lists are cached; the paper's channel as the last resort. */
function channelOfTopic(topicId: number, projectId: number): number | null {
  for (const [, list] of queryClient.getQueriesData<Topic[]>({ queryKey: ['topics'] })) {
    const t = list?.find(x => x.id === topicId);
    if (t) return t.channelId;
  }
  for (const [, list] of queryClient.getQueriesData<Topic[]>({ queryKey: qk.recentTopics() })) {
    const t = list?.find(x => x.id === topicId);
    if (t) return t.channelId;
  }
  return queryClient.getQueryData<ProjectDetail>(qk.project(projectId))?.channelId ?? null;
}

/** "来自频道 · 张三：We run each …" for the marker's tooltip. */
function describe(messages: readonly Message[]): string {
  const users = useSession.getState().users;
  const lines = messages.slice(0, 3).map(m => {
    const name = m.authorId !== null ? (users.get(m.authorId)?.displayName ?? '某人') : '某人';
    const text = stripMarkdown(m.body) || m.anchor?.quotedText || '';
    return `${name}：${Array.from(text).slice(0, EXCERPT_CHARS).join('')}`;
  });
  const more = messages.length > 3 ? `\n…另有 ${messages.length - 3} 条` : '';
  return `来自频道\n${lines.join('\n')}${more}`;
}

export class QuoteMarkers implements PluginValue {
  readonly host: HTMLDivElement;
  readonly #view: EditorView;
  readonly #ctx: EditorExtContext;
  readonly #off: () => void;
  #quotes: readonly Message[];
  /** Notices WP8's review host being added or removed (a direct child of the scrollDOM)… */
  readonly #hosts: MutationObserver;
  /** …and its comment icons appearing, moving and going. */
  readonly #icons: MutationObserver;
  #review: HTMLElement | null = null;

  constructor(view: EditorView, ctx: EditorExtContext) {
    this.#view = view;
    this.#ctx = ctx;
    this.host = document.createElement('div');
    this.host.className = 'lt-quote-margin';
    this.host.setAttribute('role', 'group');
    this.host.setAttribute('aria-label', '来自频道的引用');
    view.scrollDOM.appendChild(this.host);

    const key = qk.quotes(ctx.projectId, ctx.fileId);
    const hash = hashKey(key);
    this.#quotes = queryClient.getQueryData<Message[]>(key) ?? [];
    this.#off = queryClient.getQueryCache().subscribe(e => {
      if (e.query.queryHash !== hash || e.type !== 'updated') return;
      this.#quotes = (e.query.state.data as Message[] | undefined) ?? [];
      this.#schedule();
    });
    void queryClient.fetchQuery(quotesQuery(ctx.projectId, ctx.fileId)).catch(() => {});

    this.#icons = new MutationObserver(() => this.#schedule());
    this.#hosts = new MutationObserver(() => this.#watchReview());
    this.#hosts.observe(view.scrollDOM, { childList: true });
    this.#watchReview();
    this.#schedule();
  }

  update(u: ViewUpdate): void {
    if (u.docChanged || u.geometryChanged || u.heightChanged) this.#schedule();
  }

  destroy(): void {
    this.#off();
    this.#hosts.disconnect();
    this.#icons.disconnect();
    this.host.remove();
  }

  #watchReview(): void {
    const review = this.#view.scrollDOM.querySelector<HTMLElement>(REVIEW_HOST);
    if (review === this.#review) return;
    this.#icons.disconnect();
    this.#review = review;
    if (review) {
      this.#icons.observe(review, { subtree: true, childList: true, attributes: true, attributeFilter: ['style', 'data-placed', 'data-state'] });
    }
    this.#schedule();
  }

  #schedule(): void {
    this.#view.requestMeasure({
      key: this,
      read: view => {
        const spots = markerSpots(this.#quotes, m => {
          const r = resolveAnchor(this.#ctx.file, { from: m.anchor!.from, to: m.anchor!.to, quotedText: m.anchor!.quotedText });
          return r && !r.detached ? view.lineBlockAt(r.from).top : null;
        });
        const hostTop = this.host.getBoundingClientRect().top;
        // Only the merged strip puts our bubbles on top of the comment icons (margin.css).
        const review = this.#review?.dataset.state === 'strip' ? this.#review : null;
        const commentTops = review
          ? [...review.querySelectorAll<HTMLElement>(COMMENT_ICONS)].map(el => el.getBoundingClientRect().top - hostTop)
          : [];
        return { spots, offset: view.documentTop - hostTop, height: view.contentHeight, commentTops };
      },
      write: ({ spots, offset, height, commentTops }) => this.#render(spots, offset, height, commentTops),
    });
  }

  #render(spots: readonly MarkerSpot[], offset: number, height: number, commentTops: readonly number[]): void {
    const host = this.host;
    if (spots.length === 0) {
      host.replaceChildren();
      delete host.dataset.active;
      host.style.minHeight = '';
      return;
    }
    host.dataset.active = '';
    host.style.minHeight = `${Math.ceil(height)}px`;
    const tops = spots.map(spot => Math.round(spot.top + offset));
    const crowded = besideComments(tops, commentTops);
    host.replaceChildren(...spots.map((spot, i) => this.#marker(spot, tops[i]!, crowded.has(tops[i]!))));
  }

  #marker(spot: MarkerSpot, top: number, besideComment: boolean): HTMLButtonElement {
    const newest = spot.messages[0]!;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lt-quote-mark';
    b.style.top = `${top}px`;
    if (besideComment) b.dataset.besideComment = '';
    b.title = describe(spot.messages);
    b.setAttribute('aria-label', `来自频道的引用（${spot.messages.length} 条），打开最新一条`);
    b.dataset.messageId = String(newest.id);
    if (spot.messages.length > 1) b.dataset.count = String(spot.messages.length);
    b.innerHTML = BUBBLE_ICON;
    b.addEventListener('mousedown', e => e.preventDefault());      // keep the editor's selection and focus
    b.addEventListener('click', () => {
      if (newest.container.kind !== 'topic') return;
      const channelId = channelOfTopic(newest.container.topicId, this.#ctx.projectId);
      if (channelId !== null) navigate(links.message(channelId, newest.container.topicId, newest.id));
    });
    return b;
  }
}

export function quoteMarkers(ctx: EditorExtContext): Extension {
  return ViewPlugin.define(view => new QuoteMarkers(view, ctx));
}
