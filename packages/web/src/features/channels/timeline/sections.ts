// How the timeline's blocks nest, so its sticky rows can stick (DESIGN §2.3, §4.8.3). A `position: sticky`
// element never leaves its parent: the topic segment header must be a child of an element that spans its
// whole segment, and a date chip a child of one that spans its day. Rows are flat (rows.ts), so this groups
// them: segments (the "全部" view's topic runs; one implicit segment in a topic view) hold days, days hold
// the message groups, system rows and the unread line.
//
// A segment spans several days and a day several segments, so the two cannot both keep the flat order. The
// date that opens a segment (rows.ts puts it before the header) moves just below the header, into the
// segment's first day; an unread line that sits at the boundary stays above the header (`lead`), so the
// opening position "unread line 10 px from the top" shows it with the segment that follows.
//
// Keys: a segment keeps the key it had in the previous render when it still holds one of the same messages
// (loading older messages moves the first segment's header to an older message; without this the whole
// segment would remount). Days are keyed by their date, or as their segment's continuation.

export interface BlockLike {
  key: string;
  /** 'date' | 'segment' | 'unread' for separator rows; anything else is content. */
  sep: 'date' | 'segment' | 'unread' | null;
}

export interface Day<B> {
  key: string;
  date: B | null;
  blocks: B[];
}

export interface Segment<B> {
  key: string;
  /** Unread line(s) right before the header. */
  lead: B[];
  header: B | null;
  days: Day<B>[];
}

export interface Sectioned<B> {
  segments: Segment<B>[];
  /** Block key → segment key, for the next call's `previous`. */
  keys: Map<string, string>;
}

export function toSections<B extends BlockLike>(blocks: readonly B[], opts: { segments: boolean; previous?: ReadonlyMap<string, string> }): Sectioned<B> {
  const segments: Segment<B>[] = [];
  let cur: Segment<B> | null = null;
  let pendingDate: B | null = null;
  let pendingLead: B[] = [];

  const openSegment = (header: B | null): Segment<B> => {
    const seg: Segment<B> = { key: header?.key ?? 'seg-0', lead: [], header, days: [] };
    segments.push(seg);
    cur = seg;
    return seg;
  };
  const segment = (): Segment<B> => cur ?? openSegment(null);
  const openDay = (seg: Segment<B>, date: B | null): Day<B> => {
    const day: Day<B> = { key: date?.key ?? `${seg.key}:cont${seg.days.length}`, date, blocks: [] };
    seg.days.push(day);
    return day;
  };
  /** Whether the separators from `i` on lead straight into a segment header. */
  const opensSegmentAt = (i: number): boolean => {
    for (let j = i; j < blocks.length; j++) {
      const s = blocks[j]!.sep;
      if (s === 'segment') return true;
      if (s !== 'unread') return false;
    }
    return false;
  };

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.sep === 'segment') {
      const seg = openSegment(b);
      seg.lead = pendingLead;
      openDay(seg, pendingDate);
      pendingDate = null;
      pendingLead = [];
      continue;
    }
    if (opts.segments && (b.sep === 'date' || b.sep === 'unread') && (pendingDate !== null || pendingLead.length > 0 || opensSegmentAt(i + 1))) {
      if (b.sep === 'date') pendingDate = b;
      else pendingLead.push(b);
      continue;
    }
    const seg = segment();
    if (b.sep === 'date') {
      openDay(seg, b);
      continue;
    }
    const day = seg.days.at(-1) ?? openDay(seg, null);
    day.blocks.push(b);
  }
  // Separators left at the end (no header followed): they belong to the last segment.
  if (pendingDate !== null || pendingLead.length > 0) {
    const seg = segment();
    const day = pendingDate !== null ? openDay(seg, pendingDate) : (seg.days.at(-1) ?? openDay(seg, null));
    day.blocks.push(...pendingLead);
  }

  // Stable keys: reuse the previous key of a segment that still holds one of its blocks.
  const keys = new Map<string, string>();
  const previous = opts.previous;
  if (previous && previous.size > 0) {
    const taken = new Set<string>();
    for (const seg of segments) {
      // Content only: separators (a date chip especially) move between segments when older pages arrive.
      for (const b of allBlocks(seg)) {
        if (b.sep !== null) continue;
        const k = previous.get(b.key);
        if (k !== undefined && !taken.has(k)) {
          renameSegment(seg, k);
          break;
        }
      }
      // A fresh key must not collide with one reused above or by a later segment.
      while (taken.has(seg.key)) renameSegment(seg, `${seg.key}'`);
      taken.add(seg.key);
    }
  }
  for (const seg of segments) for (const b of allBlocks(seg)) keys.set(b.key, seg.key);
  return { segments, keys };
}

function* allBlocks<B>(seg: Segment<B>): Iterable<B> {
  yield* seg.lead;
  if (seg.header) yield seg.header;
  for (const d of seg.days) {
    if (d.date) yield d.date;
    yield* d.blocks;
  }
}

function renameSegment<B>(seg: Segment<B>, key: string): void {
  const old = seg.key;
  seg.key = key;
  for (const d of seg.days) if (d.date === null && d.key.startsWith(`${old}:`)) d.key = `${key}${d.key.slice(old.length)}`;
}
