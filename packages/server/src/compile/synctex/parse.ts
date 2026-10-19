// SyncTeX parser (ARCH §6.14): the text of output.synctex.gz → a compact, transferable table of records.
//
// Written for labtex from the file format in synctex(5) and the unit/offset arithmetic of the reference
// parser, synctex_parser.c (Jérôme Laurens, MIT licence; github.com/jlaurens/synctex). ARCH §6.14 asks
// for a port of synctex-js (Thomas Durieux, MIT, as carried by LaTeX-Workshop); that source is not
// available in this offline build, so this is an independent implementation of the same format — see
// docs/wp/WP4.md. Units: every coordinate is converted to PDF points (bp) with the origin at the top-left
// corner of the page, v growing downwards, exactly as `synctex view` reports them:
//   unit (bp per file unit) = pre_unit / 65781.76 × magnification / 1000
//   offset (bp)             = pre_offset × pre_unit / 65781.76
//   visible coordinate      = value × unit + offset
//
// Records are kept in document order in one Float64Array (FIELDS numbers each), so a parse result can be
// moved between threads without copying (worker_threads transfer list).

/** Record kinds: boxes, void boxes and the one-line records of synctex(5). */
export const KIND = { vbox: 0, hbox: 1, voidVbox: 2, voidHbox: 3, current: 4, kern: 5, glue: 6, math: 7 } as const;
export type Kind = (typeof KIND)[keyof typeof KIND];

/** Field offsets inside a record. */
export const F = {
  page: 0, tag: 1, line: 2, column: 3, kind: 4,
  h: 5, v: 6, width: 7, height: 8, depth: 9,  // bp; v is the baseline
  parent: 10,                                   // index of the enclosing box record, -1 at page level
  end: 11,                                      // boxes: index just past their last descendant; others: own index + 1
  level: 12,                                    // nesting depth (0 = directly on the page)
} as const;
export const FIELDS = 13;

export interface SynctexData {
  /** Input paths by tag, as the engine wrote them (index = tag; missing tags are null). */
  inputs: Array<string | null>;
  count: number;
  rec: Float64Array;
  /** Record indices sorted by (tag, line, index): binary search for a file's line. */
  byLine: Int32Array;
  /** [first, end) record index of each page; page n uses entries 2n and 2n+1 (page 0 unused). */
  pageRanges: Int32Array;
  pages: number;
}

const SP_PER_BP = 65_781.76;
const LINK_POINT_SIZE = /^(-?\d+),(-?\d+)(?:,(-?\d+))?:(-?\d+),(-?\d+|=):(-?\d+),(-?\d+),(-?\d+)/;
const LINK_POINT_WIDTH = /^(-?\d+),(-?\d+)(?:,(-?\d+))?:(-?\d+),(-?\d+|=)(?::(-?\d+))?/;

export function parseSynctex(text: string): SynctexData {
  const inputs: Array<string | null> = [];
  let preUnit = 8192;
  let magnification = 1000;
  let preX = 578;
  let preY = 578;
  let sawUnit = false;
  let sawX = false;
  let sawY = false;

  let cap = 1024;
  let rec = new Float64Array(cap * FIELDS);
  let count = 0;
  const stack: number[] = [];
  let page = 0;
  let maxPage = 0;
  let formDepth = 0;
  let lastV = 0;
  let unit = 0;
  let xOff = 0;
  let yOff = 0;
  let inContent = false;
  const pageFirst = new Map<number, number>();
  const pageEnd = new Map<number, number>();

  const finishPreamble = () => {
    if (!sawUnit || preUnit <= 0) preUnit = 8192;
    if (magnification <= 0) magnification = 1000;
    unit = (preUnit / SP_PER_BP) * (magnification / 1000);
    xOff = (sawX ? preX : 578) * (preUnit / SP_PER_BP);
    yOff = (sawY ? preY : 578) * (preUnit / SP_PER_BP);
    inContent = true;
  };

  const push = (kind: Kind, tag: number, line: number, column: number, h: number, v: number, w: number, ht: number, dp: number): number => {
    if (count === cap) {
      cap *= 2;
      const next = new Float64Array(cap * FIELDS);
      next.set(rec);
      rec = next;
    }
    const o = count * FIELDS;
    rec[o + F.page] = page;
    rec[o + F.tag] = tag;
    rec[o + F.line] = line;
    rec[o + F.column] = column;
    rec[o + F.kind] = kind;
    rec[o + F.h] = h * unit + xOff;
    rec[o + F.v] = v * unit + yOff;
    rec[o + F.width] = w * unit;
    rec[o + F.height] = ht * unit;
    rec[o + F.depth] = dp * unit;
    rec[o + F.parent] = stack.length ? stack[stack.length - 1]! : -1;
    rec[o + F.end] = count + 1;
    rec[o + F.level] = stack.length;
    return count++;
  };

  const box = (kind: Kind, body: string, open: boolean) => {
    const m = LINK_POINT_SIZE.exec(body);
    if (!m) return;
    const v = m[5] === '=' ? lastV : Number(m[5]);
    lastV = v;
    const i = push(kind, Number(m[1]), Number(m[2]), m[3] === undefined ? -1 : Number(m[3]),
                   Number(m[4]), v, Number(m[6]), Number(m[7]), Number(m[8]));
    if (open) stack.push(i);
  };

  const close = () => {
    const i = stack.pop();
    if (i !== undefined) rec[i * FIELDS + F.end] = count;
  };

  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line === '') continue;
    if (!inContent) {
      const colon = line.indexOf(':');
      const key = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1);
      switch (key) {
        case 'Input': addInput(inputs, value); break;
        case 'Magnification': magnification = Number(value) || 1000; break;
        case 'Unit': preUnit = Number(value); sawUnit = true; break;
        case 'X Offset': preX = Number(value); sawX = true; break;
        case 'Y Offset': preY = Number(value); sawY = true; break;
        case 'Content': finishPreamble(); break;
      }
      continue;
    }
    const c = line[0];
    const body = line.slice(1);
    if (formDepth > 0) {
      if (c === '<') formDepth++;
      else if (c === '>') formDepth--;
      continue;
    }
    switch (c) {
      case '!': break;                                       // byte offset record
      case '{': {
        page = Number(body) || page + 1;
        maxPage = Math.max(maxPage, page);
        stack.length = 0;
        if (!pageFirst.has(page)) pageFirst.set(page, count);
        break;
      }
      case '}':
        while (stack.length) close();
        pageEnd.set(page, count);
        break;
      case '[': box(KIND.vbox, body, true); break;
      case '(': box(KIND.hbox, body, true); break;
      case ']':
      case ')':
        close();
        break;
      case 'v': box(KIND.voidVbox, body, false); break;
      case 'h': box(KIND.voidHbox, body, false); break;
      case 'x':
      case 'k':
      case 'g':
      case '$': {
        const m = LINK_POINT_WIDTH.exec(body);
        if (!m) break;
        const v = m[5] === '=' ? lastV : Number(m[5]);
        lastV = v;
        const kind = c === 'x' ? KIND.current : c === 'k' ? KIND.kern : c === 'g' ? KIND.glue : KIND.math;
        push(kind, Number(m[1]), Number(m[2]), m[3] === undefined ? -1 : Number(m[3]), Number(m[4]), v, m[6] === undefined ? 0 : Number(m[6]), 0, 0);
        break;
      }
      case '<': formDepth = 1; break;                       // a form (pdfTeX \pdfxform): not on any page
      case 'I':
        if (line.startsWith('Input:')) addInput(inputs, line.slice('Input:'.length));
        break;
      case 'P':
        if (line.startsWith('Postamble:')) inContent = false;
        break;
      default: break;                                       // form refs (f), anchors, unknown records
    }
    if (!inContent) break;
  }

  rec = rec.slice(0, count * FIELDS);
  const byLine = new Int32Array(count);
  for (let i = 0; i < count; i++) byLine[i] = i;
  byLine.sort((a, b) => rec[a * FIELDS + F.tag]! - rec[b * FIELDS + F.tag]! || rec[a * FIELDS + F.line]! - rec[b * FIELDS + F.line]! || a - b);
  const pageRanges = new Int32Array(2 * (maxPage + 1));
  for (const [p, first] of pageFirst) {
    pageRanges[2 * p] = first;
    pageRanges[2 * p + 1] = pageEnd.get(p) ?? count;
  }
  return { inputs, count, rec, byLine, pageRanges, pages: maxPage };
}

function addInput(inputs: Array<string | null>, value: string): void {
  const colon = value.indexOf(':');
  if (colon < 0) return;
  const tag = Number(value.slice(0, colon));
  const path = value.slice(colon + 1);
  if (!Number.isInteger(tag) || tag < 0 || tag > 1_000_000) return;
  while (inputs.length <= tag) inputs.push(null);
  inputs[tag] = path === '' ? null : path;
}

/** The ArrayBuffers of a parse result, for a worker_threads transfer list. */
export function transferables(d: SynctexData): ArrayBuffer[] {
  return [d.rec.buffer as ArrayBuffer, d.byLine.buffer as ArrayBuffer, d.pageRanges.buffer as ArrayBuffer];
}
