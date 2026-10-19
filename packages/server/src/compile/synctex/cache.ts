// Parsed SyncTeX files by buildId (ARCH §6.14): an LRU of SYNCTEX_LRU_MAX builds. A file up to 2 MiB
// (compressed) is parsed inline; a bigger one, and every prewarm, in the parser thread. Concurrent queries
// for the same build share one parse. The cache knows nothing about projects: buildIds are unique across
// them, and the caller checks that the build belongs to the project asked about (§6.12 rule 3) before it
// calls get() — a hit never looks the build up again. Files are read by read.ts (no symbolic links, inflation capped); a
// file it refuses fails with SynctexUnreadableError.
//
// Prewarm (2026-10-14): when a build is finalized while someone has the PDF open, its SyncTeX file is
// parsed in the background right away, so the first double-click does not pay for a cold parse on top of
// a cross-border round trip. A failed prewarm is only logged; the next query parses again.

import { lstat } from 'node:fs/promises';
import { projectPathOf, resolveProjectFile } from '@labtex/shared/latex';
import type { CodeLocation, PdfPosition } from '@labtex/shared';
import { log } from '../../log.ts';
import type { ThreadPool } from '../threads.ts';
import type { SynctexData } from './parse.ts';
import { forward, reverse, type TagFile } from './query.ts';
import { loadSynctexFile } from './read.ts';

export const SYNCTEX_LRU_MAX = 8;
export const SYNCTEX_INLINE_MAX_BYTES = 2 * 1024 * 1024;

export interface SynctexSource {
  /** Absolute path of output.synctex.gz. */
  gzPath: string;
  mainPath: string;
  /** Snapshot path → fileId of the build. */
  fileIds: Readonly<Record<string, number>>;
}

/** A parsed build, with its input tags resolved to project files. */
export class LoadedSynctex {
  readonly data: SynctexData;
  readonly tagFiles: TagFile[];
  readonly #tagsByFileId = new Map<number, number[]>();

  constructor(data: SynctexData, mainPath: string, fileIds: Readonly<Record<string, number>>) {
    this.data = data;
    this.tagFiles = data.inputs.map(input => {
      if (input === null) return null;
      const path = projectPathOf(input, mainPath);
      if (path === null) return null;
      return resolveProjectFile(path, fileIds);   // files that are not in the project are ignored (§6.14)
    });
    this.tagFiles.forEach((f, tag) => {
      if (f?.fileId == null) return;
      const list = this.#tagsByFileId.get(f.fileId) ?? [];
      list.push(tag);
      this.#tagsByFileId.set(f.fileId, list);
    });
  }

  forward(fileId: number, line: number): PdfPosition[] {
    return forward(this.data, this.#tagsByFileId.get(fileId) ?? [], line);
  }

  reverse(page: number, h: number, v: number): CodeLocation | null {
    return reverse(this.data, this.tagFiles, page, h, v);
  }
}

export class SynctexCache {
  readonly #threads: ThreadPool;
  readonly #max: number;
  readonly #lru = new Map<string, LoadedSynctex>();
  readonly #loading = new Map<string, Promise<LoadedSynctex>>();

  constructor(threads: ThreadPool, max = SYNCTEX_LRU_MAX) {
    this.#threads = threads;
    this.#max = max;
  }

  has(buildId: string): boolean {
    return this.#lru.has(buildId);
  }

  /**
   * The parsed build, from the cache or parsed now. `src` may be a function, so a cache hit does not pay
   * for looking the source up (reading the build's files.json).
   */
  async get(buildId: string, src: SynctexSource | (() => Promise<SynctexSource>)): Promise<LoadedSynctex> {
    const hit = this.#lru.get(buildId);
    if (hit) {
      this.#lru.delete(buildId);                  // most recently used goes last
      this.#lru.set(buildId, hit);
      return hit;
    }
    const loading = this.#loading.get(buildId);
    if (loading) return loading;
    return this.#load(buildId, typeof src === 'function' ? await src() : src, false);
  }

  /** Parses a freshly finalized build in the parser thread; never throws. */
  async prewarm(buildId: string, src: SynctexSource): Promise<void> {
    if (this.#lru.has(buildId)) return;
    try {
      await this.#load(buildId, src, true);
    } catch (err) {
      log.warn('compile: synctex prewarm failed', { buildId, err });
    }
  }

  delete(buildId: string): void {
    this.#lru.delete(buildId);
  }

  clear(): void {
    this.#lru.clear();
  }

  /**
   * Reads and parses one file: in the parser thread when asked to or when it is large, inline otherwise.
   * (A method of its own so tests can count parses.)
   */
  async parse(gzPath: string, inThread: boolean): Promise<SynctexData> {
    // lstat: a symbolic link is small, stays inline, and is refused there by loadSynctexFile.
    const size = inThread ? 0 : await lstat(gzPath).then(st => st.size, () => 0);
    if (inThread || size > SYNCTEX_INLINE_MAX_BYTES) return this.#threads.parseSynctex(gzPath);
    return loadSynctexFile(gzPath);
  }

  #load(buildId: string, src: SynctexSource, inThread: boolean): Promise<LoadedSynctex> {
    let p = this.#loading.get(buildId);
    if (!p) {
      p = this.parse(src.gzPath, inThread)
        .then(data => {
          const loaded = new LoadedSynctex(data, src.mainPath, src.fileIds);
          this.#lru.set(buildId, loaded);
          while (this.#lru.size > this.#max) this.#lru.delete(this.#lru.keys().next().value!);
          return loaded;
        })
        .finally(() => this.#loading.delete(buildId));
      this.#loading.set(buildId, p);
    }
    return p;
  }
}
