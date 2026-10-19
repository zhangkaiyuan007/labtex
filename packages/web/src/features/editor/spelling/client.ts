// The editor's side of the spelling worker (ARCH §8.5): one worker per page, started on first use, with a
// word cache so a word is sent to the worker once. Also owns the personal dictionary (/api/me/dictionary,
// #9–#11) and the per-session "忽略" list, and tells the open editors when either changes so they drop the
// squiggles at once — in this tab directly, in other tabs of the same browser through a BroadcastChannel.

import { isSpellingMessage, type SpellingMessage } from '../../../app/browser-keys.ts';
import type { SpellRequest, SpellResponse } from './protocol.ts';

export interface SpellWorkerLike {
  postMessage(msg: SpellRequest): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<SpellResponse>) => void): void;
  terminate(): void;
}

export interface PersonalDictionaryApi {
  list(): Promise<string[]>;
  add(word: string): Promise<void>;
}

export interface SpellClientOptions {
  createWorker: () => SpellWorkerLike;
  dictionary: PersonalDictionaryApi;
  /** Cross-tab notification on SPELLING_CHANNEL; null disables it (tests, browsers without BroadcastChannel). */
  channel?: { postMessage(msg: SpellingMessage): void; addEventListener(type: 'message', l: (e: MessageEvent) => void): void; close(): void } | null;
}

type Pending = { resolve: (v: string[]) => void; reject: (e: Error) => void };

export class SpellClient {
  #opts: SpellClientOptions;
  #worker: SpellWorkerLike | null = null;
  #nextId = 1;
  #pending = new Map<number, Pending>();
  /** word → correct? */
  #cache = new Map<string, boolean>();
  #listeners = new Set<() => void>();
  #personal: Promise<void> | null = null;
  #destroyed = false;
  #readyResolve!: () => void;
  /** Resolves when the dictionary has loaded in the worker. */
  readonly ready: Promise<void> = new Promise(resolve => (this.#readyResolve = resolve));

  constructor(opts: SpellClientOptions) {
    this.#opts = opts;
    opts.channel?.addEventListener('message', e => {
      if (isSpellingMessage(e.data)) this.#accept([e.data.word]);
    });
  }

  /** The misspelled words among `words` (deduplicated); waits for the dictionary. None once destroyed. */
  async check(words: readonly string[]): Promise<Set<string>> {
    if (this.#destroyed) return new Set();
    this.#start();
    await this.#personal;
    const unknown = [...new Set(words.filter(w => !this.#cache.has(w)))];
    if (unknown.length > 0) {
      const misspelled = new Set(await this.#request(id => ({ type: 'check', id, words: unknown })));
      for (const w of unknown) this.#cache.set(w, !misspelled.has(w));
    }
    return new Set(words.filter(w => this.#cache.get(w) === false));
  }

  /** Cached answer without asking the worker: true / false, or undefined when unknown. */
  known(word: string): boolean | undefined {
    return this.#cache.get(word);
  }

  async suggest(word: string): Promise<string[]> {
    if (this.#destroyed) return [];
    this.#start();
    return this.#request(id => ({ type: 'suggest', id, word }));
  }

  /** "加入个人词典": saved on the server, accepted here and in the other tabs at once. */
  async learn(word: string): Promise<void> {
    this.#accept([word]);
    this.#opts.channel?.postMessage({ type: 'learned', word });
    await this.#opts.dictionary.add(word);
  }

  /** "忽略": accepted until the page is reloaded (not saved anywhere). */
  ignore(word: string) {
    this.#accept([word]);
  }

  /** Called when the set of accepted words changes; returns the unsubscribe function. */
  onChange(cb: () => void): () => void {
    this.#listeners.add(cb);
    return () => {
      this.#listeners.delete(cb);
    };
  }

  get destroyed(): boolean {
    return this.#destroyed;
  }

  /** Stops the worker for good (another user signed in: default-client.ts); later calls answer nothing. */
  destroy() {
    this.#destroyed = true;
    this.#listeners.clear();
    this.#worker?.terminate();
    this.#worker = null;
    for (const p of this.#pending.values()) p.reject(new Error('spell client destroyed'));
    this.#pending.clear();
    this.#opts.channel?.close();
  }

  #accept(words: readonly string[]) {
    for (const w of words) this.#cache.set(w, true);
    this.#worker?.postMessage({ type: 'add', words: [...words] });
    for (const cb of [...this.#listeners]) cb();
  }

  #start() {
    if (this.#worker) return;
    const worker = this.#opts.createWorker();
    this.#worker = worker;
    worker.addEventListener('message', event => this.#receive(event.data));
    // The personal dictionary goes to the worker before the first check.
    this.#personal = this.#opts.dictionary.list().then(
      words => {
        if (words.length > 0) worker.postMessage({ type: 'add', words });
        for (const w of words) this.#cache.set(w, true);
      },
      err => console.warn('[spelling] could not load the personal dictionary', err),
    );
  }

  #request(make: (id: number) => SpellRequest): Promise<string[]> {
    const worker = this.#worker;
    if (!worker) return Promise.reject(new Error('spell client destroyed'));
    const id = this.#nextId++;
    return new Promise<string[]>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      worker.postMessage(make(id));
    });
  }

  #receive(msg: SpellResponse) {
    switch (msg.type) {
      case 'ready':
        this.#readyResolve();
        return;
      case 'checked':
        this.#settle(msg.id, p => p.resolve(msg.misspelled));
        return;
      case 'suggestions':
        this.#settle(msg.id, p => p.resolve(msg.suggestions));
        return;
      case 'error':
        if (msg.id === null) {
          console.warn('[spelling] dictionary failed to load:', msg.message);
          for (const p of this.#pending.values()) p.reject(new Error(msg.message));
          this.#pending.clear();
        } else this.#settle(msg.id, p => p.reject(new Error(msg.message)));
    }
  }

  #settle(id: number, fn: (p: Pending) => void) {
    const p = this.#pending.get(id);
    if (!p) return;
    this.#pending.delete(id);
    fn(p);
  }
}
