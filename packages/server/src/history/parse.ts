// Parsers for git's machine-readable output (ARCH §7.4, §7.5). Pure functions over bytes, so the
// awkward cases (spaces, quotes and CJK in paths, renames, binaries, missing newlines) are unit-tested
// without a repository.

import type { DiffHunk, FileDiff } from '@labtex/shared';

/** Over this many bytes of patch text a file's diff is sent without hunks (§7.5). */
export const DIFF_FILE_MAX_BYTES = 1024 * 1024;

const ZERO_SHA = '0000000000000000000000000000000000000000';

export interface RawEntry {
  status: FileDiff['status'];
  oldPath: string | null;     // null for an added file
  newPath: string | null;     // null for a deleted file
  oldSha: string | null;      // blob ids; null for the missing side
  newSha: string | null;
}

export interface ParsedDiff { entry: RawEntry; binary: boolean; tooLarge: boolean; hunks: DiffHunk[] }

/**
 * `git diff --raw -z -p --no-abbrev …`: NUL-separated raw records (`:<modes> <shas> <status>\0<path>\0`,
 * renames with a score and two paths), an empty record, then the patch, one `diff --git` chunk per raw
 * record in the same order. A truncated patch (output cap) leaves the remaining entries `tooLarge`.
 */
export function parseRawPatch(out: Buffer, opts: { truncated?: boolean } = {}): ParsedDiff[] {
  const entries: RawEntry[] = [];
  let i = 0;
  while (i < out.length && out[i] === 0x3a /* ':' */) {
    const metaEnd = out.indexOf(0, i);
    if (metaEnd < 0) break;
    const meta = out.toString('utf8', i + 1, metaEnd).split(' ');
    const [, , oldSha, newSha, statusField] = meta;
    const letter = (statusField ?? 'M')[0]!;
    i = metaEnd + 1;
    const readPath = () => {
      const end = out.indexOf(0, i);
      const p = out.toString('utf8', i, end < 0 ? out.length : end);
      i = end < 0 ? out.length : end + 1;
      return p;
    };
    const first = readPath();
    const second = letter === 'R' || letter === 'C' ? readPath() : null;
    const oldS = oldSha === ZERO_SHA ? null : oldSha ?? null;
    const newS = newSha === ZERO_SHA ? null : newSha ?? null;
    if (letter === 'A') entries.push({ status: 'A', oldPath: null, newPath: first, oldSha: null, newSha: newS });
    else if (letter === 'D') entries.push({ status: 'D', oldPath: first, newPath: null, oldSha: oldS, newSha: null });
    else if (letter === 'R') entries.push({ status: 'R', oldPath: first, newPath: second, oldSha: oldS, newSha: newS });
    // C (copy) cannot happen without --find-copies; treat it as an addition of the copy.
    else if (letter === 'C') entries.push({ status: 'A', oldPath: null, newPath: second, oldSha: null, newSha: newS });
    else entries.push({ status: 'M', oldPath: first, newPath: first, oldSha: oldS, newSha: newS });   // M, T (type change), …
  }
  if (out[i] === 0) i++;   // the empty record between the raw part and the patch

  const chunks = splitPatch(out.subarray(i));
  return entries.map((entry, k) => {
    const chunk = chunks[k];
    // The last chunk of a truncated output is incomplete; it and everything after it have no hunks.
    if (chunk === undefined || (opts.truncated && k === chunks.length - 1)) {
      return { entry, binary: false, tooLarge: true, hunks: [] };
    }
    if (chunk.byteLength > DIFF_FILE_MAX_BYTES) return { entry, binary: isBinaryChunk(chunk), tooLarge: true, hunks: [] };
    const text = chunk.toString('utf8');
    const binary = isBinaryChunk(chunk);
    return { entry, binary, tooLarge: false, hunks: binary ? [] : parseHunks(text) };
  });
}

/** Splits a patch at its `diff --git ` header lines (a hunk line always starts with ' ', '+', '-' or '\'). */
function splitPatch(patch: Buffer): Buffer[] {
  const marker = Buffer.from('diff --git ');
  const starts: number[] = [];
  for (let p = 0; p < patch.length; ) {
    if (patch.subarray(p, p + marker.length).equals(marker)) starts.push(p);
    const nl = patch.indexOf(0x0a, p);
    if (nl < 0) break;
    p = nl + 1;
  }
  return starts.map((s, k) => patch.subarray(s, starts[k + 1] ?? patch.length));
}

function isBinaryChunk(chunk: Buffer): boolean {
  // Header lines only: everything before the first hunk.
  const headerEnd = chunk.indexOf('\n@@ ');
  const header = chunk.toString('utf8', 0, headerEnd < 0 ? Math.min(chunk.length, 4096) : headerEnd);
  return /^Binary files .* differ$/m.test(header) || /^GIT binary patch$/m.test(header);
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Hunks of one file's patch text. `\ No newline at end of file` markers are dropped. */
export function parseHunks(text: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let cur: DiffHunk | null = null;
  let oldLeft = 0;   // lines of the current hunk not seen yet, per side
  let newLeft = 0;
  for (const line of text.split('\n')) {
    if (cur && (oldLeft > 0 || newLeft > 0)) {
      const t = line[0];
      if (t === ' ') { oldLeft--; newLeft--; }
      else if (t === '-') oldLeft--;
      else if (t === '+') newLeft--;
      else continue;   // '\ No newline at end of file'
      cur.lines.push({ t, s: line.slice(1) });
      continue;
    }
    const m = HUNK_RE.exec(line);
    if (!m) continue;   // header lines, or the "\ No newline" marker after the last line of a hunk
    cur = {
      oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]),
      lines: [],
    };
    oldLeft = cur.oldLines;
    newLeft = cur.newLines;
    hunks.push(cur);
  }
  return hunks;
}

/** `git diff --numstat -z --no-renames`: `<added>\t<deleted>\t<path>\0`, binaries as `-\t-`. */
export function parseNumstat(out: Buffer): { filesChanged: number; additions: number; deletions: number } {
  let filesChanged = 0;
  let additions = 0;
  let deletions = 0;
  for (const rec of out.toString('utf8').split('\0')) {
    if (rec === '') continue;
    const [a, d] = rec.split('\t');
    filesChanged++;
    additions += Number(a) || 0;
    deletions += Number(d) || 0;
  }
  return { filesChanged, additions, deletions };
}

export interface LsTreeEntry { mode: string; type: string; sha: string; size: number; path: string }

/**
 * `git ls-tree -r -l -z`: `<mode> <type> <sha> <size padded>\t<path>\0`. Only blobs are returned, unless
 * `withGitlinks` (git push checks a pushed tree for submodules, §7.6).
 */
export function parseLsTree(out: Buffer, opts: { withGitlinks?: boolean } = {}): LsTreeEntry[] {
  const entries: LsTreeEntry[] = [];
  for (const rec of out.toString('utf8').split('\0')) {
    if (rec === '') continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, sha, size] = rec.slice(0, tab).trim().split(/\s+/);
    if (!(type === 'blob' || (opts.withGitlinks && type === 'commit')) || !mode || !sha) continue;
    entries.push({ mode, type, sha, size: Number(size) || 0, path: rec.slice(tab + 1) });
  }
  return entries;
}

/**
 * `git cat-file --batch` output for the requested object names, in request order: `<oid> <type>
 * <size>\n<bytes>\n` per found object, `<name> missing\n` (or `ambiguous`) otherwise.
 */
export function parseCatFileBatch(out: Buffer, count: number): Array<{ sha: string; type: string; bytes: Buffer } | null> {
  const res: Array<{ sha: string; type: string; bytes: Buffer } | null> = [];
  let i = 0;
  for (let k = 0; k < count; k++) {
    const nl = out.indexOf(0x0a, i);
    if (nl < 0) throw new Error('cat-file --batch: truncated output');
    const header = out.toString('utf8', i, nl);
    i = nl + 1;
    const parts = header.split(' ');
    if (parts.length !== 3 || !/^\d+$/.test(parts[2]!)) {
      res.push(null);   // "<name> missing" / "<name> ambiguous"
      continue;
    }
    const size = Number(parts[2]);
    if (i + size > out.length) throw new Error('cat-file --batch: truncated object');
    res.push({ sha: parts[0]!, type: parts[1]!, bytes: out.subarray(i, i + size) });
    i += size + 1;   // the object and its trailing LF
  }
  return res;
}

/** `git cat-file --batch-check`: `<oid> <type> <size>` per line (or `<name> missing`). */
export function parseBatchCheck(out: Buffer): Array<{ sha: string; size: number } | null> {
  return out.toString('utf8').split('\n').filter(l => l !== '').map(l => {
    const [sha, type, size] = l.split(' ');
    return type && size !== undefined && /^\d+$/.test(size) ? { sha: sha!, size: Number(size) } : null;
  });
}
