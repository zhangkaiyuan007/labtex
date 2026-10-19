// The message outbox (ARCH §8.8, latency-verify.md G12). Every message is written to IndexedDB before it
// is sent — text, quote, and the attachments' Blobs — and stays there until the server has it:
//   - a failure that may pass (network, 5xx, 429, 408) is retried with exponential backoff, 1 s doubling
//     to 60 s (or the server's Retry-After), and at once when the browser comes back online;
//   - a reload, a closed tab or a crash resumes the queue on the next visit (load());
//   - every attempt sends the item's one clientNonce, and the server stores a (author, nonce) once
//     (§3.3 messages_nonce), so a request that reached the server but whose answer was lost is not
//     duplicated by the retry;
//   - an uploaded attachment keeps its id, so a retry does not upload it again;
//   - a refusal that will not pass (another 4xx: topic closed, no permission…) marks the item failed; the
//     UI offers "重试" (retry()) and removal (discard()).
// Items go out one at a time in the order they were written, so a topic's messages keep their order.
// The store is the per-user database `lt:<userId>:outbox` (outbox-store.ts), which signOut() deletes with
// the user's other local databases ("登出时清空发件箱").
//
// Every tab of the user has its own Outbox over that one database. The store keeps one record per item,
// so tabs never overwrite each other's queue; each run first adopts what other tabs left (a tab closed
// while offline) and forgets what they have sent or discarded. An attempt holds a Web Lock named after
// the item, so two live tabs never send the same item at once; the second one steps aside and looks
// again a second later. The nonce keeps the server's copy single either way.

import { HttpError, type Attachment, type Message } from '@labtex/shared';
import type { OutboxFile, OutboxItem } from '../local-types.ts';
import type { OutboxStore } from './outbox-store.ts';

export const RETRY_BASE_MS = 1000;
export const RETRY_MAX_MS = 60_000;

/** Backoff before attempt `attempts + 1`: 1 s, 2 s, 4 s … capped at 60 s. */
export function retryDelay(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

/** A refusal that a retry cannot fix (4xx other than 408 and 429). */
export function isPermanentFailure(e: unknown): boolean {
  if (!(e instanceof HttpError)) return false;
  return e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
}

export interface OutboxTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/**
 * Runs `fn` holding the exclusive lock `name` when no one (no tab) holds it, and resolves true; resolves
 * false without running it when the lock is taken.
 */
export type OutboxLock = (name: string, fn: () => Promise<void>) => Promise<boolean>;

/** navigator.locks where there is one; otherwise every lock is free (one tab cannot tell about the others). */
export const webLock: OutboxLock = async (name, fn) => {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks?.request) {
    await fn();
    return true;
  }
  return locks.request(name, { ifAvailable: true }, async lock => {
    if (!lock) return false;
    await fn();
    return true;
  });
};

export interface OutboxDeps {
  storage: OutboxStore;
  upload(file: OutboxFile, onProgress: (fraction: number) => void): Promise<Attachment>;
  post(item: OutboxItem, attachmentIds: number[]): Promise<Message>;
  /** Called when the server answered with the stored message (to put it into the timeline). */
  onSent?(item: OutboxItem, message: Message): void;
  now?(): number;
  isOnline?(): boolean;
  timers?: OutboxTimers;
  /** Default webLock. */
  lock?: OutboxLock;
}

export type NewOutboxItem = Pick<OutboxItem, 'nonce' | 'topicId' | 'body' | 'replyToId' | 'quote' | 'files'> & { createdAt?: number };

/** What #store() gives back when the store failed (an operation's own result may be null). */
const FAILED = Symbol('outbox store failed');

const defaultTimers: OutboxTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: h => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class Outbox {
  readonly #deps: OutboxDeps;
  readonly #now: () => number;
  readonly #timers: OutboxTimers;
  readonly #lock: OutboxLock;
  #items: OutboxItem[] = [];
  /**
   * Nonces known to be in the store (this tab wrote them or read them there). Only such an item that is
   * no longer stored was sent or discarded by another tab; one whose write failed lives in memory only.
   */
  readonly #stored = new Set<string>();
  /** Nonces this tab sent or discarded: never adopted again from a read that started before the removal. */
  readonly #done = new Set<string>();
  /** `${nonce}` → upload progress 0..1 of the item's files (absent when nothing is uploading). */
  readonly #progress = new Map<string, number>();
  readonly #listeners = new Set<() => void>();
  #loaded: Promise<void> | null = null;
  #running = false;
  #again = false;
  #timer: unknown = null;
  #disposed = false;
  /** Store operations in call order, so that a read sees this tab's earlier writes. */
  #io: Promise<unknown> = Promise.resolve();

  constructor(deps: OutboxDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#timers = deps.timers ?? defaultTimers;
    this.#lock = deps.lock ?? webLock;
  }

  /** Reads what a previous page left behind and starts sending it. Safe to call more than once. */
  load(): Promise<void> {
    // A previous page's in-flight attempt is unknown territory: try again now, same nonce.
    this.#loaded ??= this.#sync(i => ({ ...i, nextAt: Math.min(i.nextAt, this.#now()) })).then(() => this.kick());
    return this.#loaded;
  }

  items(): readonly OutboxItem[] {
    return this.#items;
  }

  /** Upload progress of an item's attachments, or null when none is uploading. */
  progress(nonce: string): number | null {
    return this.#progress.get(nonce) ?? null;
  }

  subscribe(cb: () => void): () => void {
    this.#listeners.add(cb);
    return () => this.#listeners.delete(cb);
  }

  async enqueue(n: NewOutboxItem): Promise<void> {
    const item: OutboxItem = { ...n, createdAt: n.createdAt ?? this.#now(), attempts: 0, nextAt: 0, failed: null };
    this.#items = [...this.#items, item];
    this.#emit();
    if (await this.#store(s => s.add(item)) !== FAILED) this.#stored.add(item.nonce);
    this.kick();
  }

  /** "重试": a failed (or backing-off) item goes out now. */
  retry(nonce: string): void {
    this.#update(nonce, i => ({ ...i, failed: null, nextAt: 0 }));
    void this.#save(nonce);
    this.kick();
  }

  discard(nonce: string): void {
    this.#forget(nonce);
    void this.#store(s => s.remove(nonce));
  }

  /** Sends whatever is due; called on enqueue, on timers, and when the browser comes back online. */
  kick(): void {
    if (this.#disposed) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = true;
    void this.#run().finally(() => {
      this.#running = false;
      if (this.#again) {
        this.#again = false;
        this.kick();
      }
    });
  }

  /** Stops timers; pending items stay in storage for the next page. */
  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== null) this.#timers.clear(this.#timer);
    this.#timer = null;
    this.#listeners.clear();
  }

  /** Resolves when nothing is being sent (tests). */
  async idle(): Promise<void> {
    while (this.#running) await new Promise(r => setTimeout(r, 0));
    await this.#io;
  }

  // -------------------------------------------------------------------------------------------------

  #online(): boolean {
    return this.#deps.isOnline ? this.#deps.isOnline() : typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  /**
   * The oldest item that may go now: not failed, due, not being sent by another tab (`busy`), and no
   * unsent older message of its topic before it.
   */
  #next(now: number, busy: ReadonlySet<string>): OutboxItem | null {
    const blocked = new Set<number>();
    for (const i of this.#items) {
      if (i.failed !== null) continue;
      if (blocked.has(i.topicId)) continue;
      if (i.nextAt <= now && !busy.has(i.nonce)) return i;
      blocked.add(i.topicId);
    }
    return null;
  }

  async #run(): Promise<void> {
    if (this.#timer !== null) this.#timers.clear(this.#timer);
    this.#timer = null;
    await this.#sync();
    const busy = new Set<string>();
    while (!this.#disposed && this.#online()) {
      const item = this.#next(this.#now(), busy);
      if (!item) break;
      if (!(await this.#lock(`lt-outbox:${item.nonce}`, () => this.#attempt(item)))) busy.add(item.nonce);
    }
    this.#schedule(busy);
  }

  /**
   * Merges the store into memory: adopts items this tab does not know (`adopt` may adjust them) and
   * forgets the ones another tab has sent or discarded. Does nothing when the store cannot be read.
   */
  async #sync(adopt: (i: OutboxItem) => OutboxItem = i => i): Promise<void> {
    const stored = await this.#store(s => s.all());
    if (stored === FAILED || this.#disposed) return;
    const present = new Set(stored.map(i => i.nonce));
    const known = new Set(this.#items.map(i => i.nonce));
    const gone = this.#items.filter(i => this.#stored.has(i.nonce) && !present.has(i.nonce));
    const adopted = stored.filter(i => !known.has(i.nonce) && !this.#done.has(i.nonce));
    for (const i of stored) if (!this.#done.has(i.nonce)) this.#stored.add(i.nonce);
    if (gone.length === 0 && adopted.length === 0) return;
    for (const i of gone) this.#forget(i.nonce, false);
    this.#items = [...this.#items, ...adopted.map(adopt)].sort((a, b) => a.createdAt - b.createdAt);
    this.#emit();
  }

  /** One attempt at `item`, holding its lock. */
  async #attempt(item: OutboxItem): Promise<void> {
    // Another tab may have sent it (then it is gone from the store) or uploaded its files since this tab
    // last looked: the stored copy is the shared truth.
    const shared = await this.#store(s => s.get(item.nonce));
    if (shared === null && this.#stored.has(item.nonce)) {
      this.#forget(item.nonce);
      return;
    }
    if (shared !== null && shared !== FAILED) {
      this.#update(item.nonce, i => ({
        ...i,
        files: i.files.map(f => ({ ...f, attachmentId: f.attachmentId ?? shared.files.find(x => x.key === f.key)?.attachmentId ?? null })),
      }));
    }
    try {
      const ids: number[] = [];
      for (const f of this.#items.find(i => i.nonce === item.nonce)?.files ?? []) {
        if (f.attachmentId === null) {
          // The bar shows from the start of the upload, before the first progress event arrives.
          this.#setProgress(item, f.key, 0);
          const a = await this.#deps.upload(f, p => this.#setProgress(item, f.key, p));
          this.#update(item.nonce, i => ({ ...i, files: i.files.map(x => (x.key === f.key ? { ...x, attachmentId: a.id } : x)) }));
          if (!(await this.#save(item.nonce))) return;   // discarded in another tab meanwhile
          ids.push(a.id);
        } else {
          ids.push(f.attachmentId);
        }
      }
      const current = this.#items.find(i => i.nonce === item.nonce);
      if (!current) return;                 // discarded meanwhile
      const message = await this.#deps.post(current, ids);
      this.#forget(item.nonce, false);
      this.#deps.onSent?.(current, message);
      this.#emit();
      await this.#store(s => s.remove(item.nonce));
    } catch (e) {
      this.#progress.delete(item.nonce);
      if (isPermanentFailure(e)) {
        this.#update(item.nonce, i => ({ ...i, attempts: i.attempts + 1, failed: (e as HttpError).message }));
      } else {
        const retryAfter = e instanceof HttpError ? Number((e.details as { retryAfterMs?: unknown } | undefined)?.retryAfterMs) : NaN;
        this.#update(item.nonce, i => {
          const attempts = i.attempts + 1;
          const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : retryDelay(attempts);
          return { ...i, attempts, nextAt: this.#now() + wait };
        });
      }
      await this.#save(item.nonce);
    }
  }

  /**
   * Arms the timer for when the next item can go. Per topic only the oldest waiting item counts (the
   * later ones wait behind it, #next); one another tab is sending (`busy`) is looked at again in
   * RETRY_BASE_MS.
   */
  #schedule(busy: ReadonlySet<string>): void {
    if (this.#disposed || !this.#online()) return;
    const now = this.#now();
    const heads = new Map<number, number>();
    for (const i of this.#items) {
      if (i.failed !== null || heads.has(i.topicId)) continue;
      heads.set(i.topicId, busy.has(i.nonce) ? now + RETRY_BASE_MS : i.nextAt);
    }
    if (heads.size === 0) return;
    const at = Math.min(...heads.values());
    this.#timer = this.#timers.set(() => {
      this.#timer = null;
      this.kick();
    }, Math.max(0, at - now));
  }

  #setProgress(item: OutboxItem, fileKey: string, fraction: number): void {
    const files = this.#items.find(i => i.nonce === item.nonce)?.files ?? item.files;
    const pending = files.filter(f => f.attachmentId === null || f.key === fileKey);
    const index = pending.findIndex(f => f.key === fileKey);
    const value = pending.length === 0 ? 1 : (index + fraction) / pending.length;
    this.#progress.set(item.nonce, value);
    this.#emit();
  }

  #update(nonce: string, fn: (i: OutboxItem) => OutboxItem): void {
    let changed = false;
    this.#items = this.#items.map(i => {
      if (i.nonce !== nonce) return i;
      changed = true;
      return fn(i);
    });
    if (changed) this.#emit();
  }

  /** Drops an item from memory (not from the store), for good. */
  #forget(nonce: string, emit = true): void {
    this.#items = this.#items.filter(i => i.nonce !== nonce);
    this.#progress.delete(nonce);
    this.#stored.delete(nonce);
    this.#done.add(nonce);
    if (emit) this.#emit();
  }

  /**
   * Writes the item's current state over its stored copy. When another tab has sent or discarded it
   * meanwhile, the write is skipped (it would bring the item back), the item is forgotten here too, and
   * the result is false.
   */
  async #save(nonce: string): Promise<boolean> {
    const item = this.#items.find(i => i.nonce === nonce);
    if (!item) return false;
    if (!this.#stored.has(nonce)) {
      // Its first write failed: try again as a new record.
      if (await this.#store(s => s.add(item)) !== FAILED) this.#stored.add(nonce);
      return true;
    }
    const kept = await this.#store(s => s.replace(item));
    if (kept === false) {
      this.#forget(nonce);
      return false;
    }
    return true;
  }

  /** Runs a store operation after this tab's earlier ones; FAILED (logged) when the store failed. */
  #store<T>(op: (s: OutboxStore) => Promise<T>): Promise<T | typeof FAILED> {
    const result = this.#io.then(() => op(this.#deps.storage)).then((v): T | typeof FAILED => v, (err: unknown): typeof FAILED => {
      console.warn('[outbox] the outbox store failed', err);
      return FAILED;
    });
    this.#io = result;
    return result;
  }

  #emit(): void {
    for (const cb of [...this.#listeners]) cb();
  }
}
