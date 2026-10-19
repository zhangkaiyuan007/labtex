import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRepoFile, repoFileExists } from '../../../app/testing/files.ts';
import { latex } from '../lang-latex/index.ts';
import { checkDictionaryIsolation, type Manifest } from './bundle-check.ts';
import { SpellClient, type SpellWorkerLike } from './client.ts';
import { misspellingAt, replaceWord, SPELL_DEBOUNCE_MS, spelling, type SpellMenuRequest } from './extension.ts';
import type { SpellRequest, SpellResponse } from './protocol.ts';
import { wordsInRange } from './words.ts';

function words(doc: string): string[] {
  const state = EditorState.create({ doc, extensions: [latex()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return wordsInRange(state, 0, state.doc.length).map(w => w.text);
}

describe('the text spans the spell checker reads (ARCH §8.5)', () => {
  it('skips command names, math, comments and the arguments of \\cite, \\ref, \\label', () => {
    expect(words('\\section{Introductoin} We sho $x^{alpha} + \\beta$ that % commnet here\n\\cite{knuth84} \\ref{sec:intro} \\label{eq:one} done'))
      .toEqual(['Introductoin', 'We', 'sho', 'that', 'done']);
  });

  it('skips package, class and environment names, and display math', () => {
    expect(words('\\documentclass{artcle}\\usepackage{amsmth}\n\\begin{itemze}\\item Itme\\end{itemze}\n\\[ wrng = 1 \\]\nok'))
      .toEqual(['Itme', 'ok']);
  });

  it('checks only English: CJK text is never looked at', () => {
    expect(words('我们提出了一种新方法 called labtex，它很快。')).toEqual(['called', 'labtex']);
  });

  it('keeps apostrophes inside words, drops single letters and the halves of accented words', () => {
    expect(words("don't a b l’homme na\\\"ive caf\\'{e} end")).toEqual(["don't", "l'homme", 'end']);
    expect(words('first line\\\\second line')).toEqual(['first', 'line', 'second', 'line']);
  });
});

/** A worker double running a tiny dictionary synchronously (answers on the next microtask). */
class FakeWorker implements SpellWorkerLike {
  readonly sent: SpellRequest[] = [];
  #listener: ((e: MessageEvent<SpellResponse>) => void) | null = null;
  #known: Set<string>;
  #ready: Promise<void>;
  terminated = false;

  constructor(known: string[], ready: Promise<void> = Promise.resolve()) {
    this.#known = new Set(known);
    this.#ready = ready;
  }
  addEventListener(_type: 'message', l: (e: MessageEvent<SpellResponse>) => void) {
    this.#listener = l;
  }
  postMessage(msg: SpellRequest) {
    this.sent.push(msg);
    void this.#ready.then(() => {
      const reply = (r: SpellResponse) => this.#listener?.({ data: r } as MessageEvent<SpellResponse>);
      if (msg.type === 'check') reply({ type: 'checked', id: msg.id, misspelled: msg.words.filter(w => !this.#known.has(w)) });
      else if (msg.type === 'suggest') reply({ type: 'suggestions', id: msg.id, suggestions: [...this.#known].filter(w => w[0] === msg.word[0]) });
      else if (msg.type === 'add') for (const w of msg.words) this.#known.add(w);
    });
  }
  terminate() {
    this.terminated = true;
  }
}

function client(known: string[], opts: { personal?: string[]; ready?: Promise<void> } = {}) {
  const worker = new FakeWorker(known, opts.ready);
  const added: string[] = [];
  const channel = { postMessage: vi.fn(), addEventListener: vi.fn(), close: vi.fn() };
  const c = new SpellClient({
    createWorker: () => worker,
    dictionary: { list: async () => opts.personal ?? [], add: async w => void added.push(w) },
    channel,
  });
  return { c, worker, added, channel };
}

describe('SpellClient', () => {
  it('starts the worker on first use, asks once per word, and loads the personal dictionary first', async () => {
    const { c, worker } = client(['the', 'cat'], { personal: ['labtex'] });
    expect(worker.sent).toEqual([]);
    expect(await c.check(['the', 'kat', 'labtex', 'kat'])).toEqual(new Set(['kat']));
    expect(worker.sent[0]).toEqual({ type: 'add', words: ['labtex'] });
    expect(await c.check(['kat', 'cat'])).toEqual(new Set(['kat']));
    const checked = worker.sent.filter(m => m.type === 'check').flatMap(m => (m.type === 'check' ? m.words : []));
    expect(checked.sort()).toEqual(['cat', 'kat', 'the']);
  });

  it('learn: accepted at once, saved on the server, told to other tabs and to listeners', async () => {
    const { c, added, channel } = client(['the']);
    await c.check(['teh']);
    const changed = vi.fn();
    c.onChange(changed);
    await c.learn('teh');
    expect(c.known('teh')).toBe(true);
    expect(added).toEqual(['teh']);
    expect(channel.postMessage).toHaveBeenCalledWith({ type: 'learned', word: 'teh' });
    expect(changed).toHaveBeenCalled();
    c.ignore('zzz');
    expect(await c.check(['zzz'])).toEqual(new Set());
    c.destroy();
  });

  it('answers only once the dictionary is there (no squiggles before)', async () => {
    let load!: () => void;
    const { c } = client(['ok'], { ready: new Promise<void>(r => (load = r)) });
    let done = false;
    const pending = c.check(['bad']).then(r => {
      done = true;
      return r;
    });
    await new Promise(r => setTimeout(r, 10));
    expect(done).toBe(false);
    load();
    expect(await pending).toEqual(new Set(['bad']));
  });
});

describe('the spelling extension', () => {
  const views: EditorView[] = [];
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const v of views.splice(0)) v.destroy();
    vi.useRealTimers();
  });

  async function setup(doc: string, known: string[]) {
    const { c } = client(known);
    const menus: SpellMenuRequest[] = [];
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc, extensions: [latex(), spelling({ client: c, openMenu: r => menus.push(r) })] }),
    });
    views.push(view);
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    await vi.advanceTimersByTimeAsync(SPELL_DEBOUNCE_MS + 10);
    return { view, menus, c };
  }

  const underlined = (view: EditorView) => [...view.contentDOM.querySelectorAll('.lt-spell-error')].map(e => e.textContent);

  it('underlines misspelled words of the visible text', async () => {
    const { view } = await setup('Thsi is a tset of \\textbf{bold} text', ['is', 'of', 'bold', 'text', 'a']);
    expect(underlined(view)).toEqual(['Thsi', 'tset']);
    expect(misspellingAt(view, 1)).toMatchObject({ from: 0, to: 4, text: 'Thsi' });
    expect(misspellingAt(view, 6)).toBeNull();
  });

  it('drops the squiggle of a word being edited, and rechecks after 300 ms', async () => {
    const { view } = await setup('Thsi word', ['word', 'This']);
    view.dispatch({ changes: { from: 2, to: 4, insert: 'is' } });   // Thsi → This
    expect(underlined(view)).toEqual([]);
    await vi.advanceTimersByTimeAsync(SPELL_DEBOUNCE_MS + 10);
    expect(underlined(view)).toEqual([]);
  });

  it('checks within 1 s even while someone keeps typing without a 300 ms pause', async () => {
    const { view } = await setup('Fine words here.', ['Fine', 'words', 'here']);
    expect(underlined(view)).toEqual([]);
    // A collaborator types a misspelling, then keeps typing elsewhere every 100 ms.
    view.dispatch({ changes: { from: 0, insert: 'Wrod ' } });
    for (let i = 0; i < 9; i++) {
      await vi.advanceTimersByTimeAsync(100);
      view.dispatch({ changes: { from: view.state.doc.length, insert: ' x' } });
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(underlined(view)).toEqual(['Wrod']);
  });

  it('replaces a word from the menu only if it is still there, and Shift+F10 opens the menu at the cursor', async () => {
    const { view, menus } = await setup('Thsi word', ['word', 'This']);
    view.dispatch({ selection: { anchor: 2 } });
    const shiftF10 = new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true });
    view.contentDOM.dispatchEvent(shiftF10);
    expect(menus).toHaveLength(1);
    const word = menus[0]!.word;
    expect(replaceWord(view, word, 'This')).toBe(true);
    expect(view.state.doc.toString()).toBe('This word');
    expect(replaceWord(view, word, 'This')).toBe(false);
  });
});

describe('the dictionary stays out of the editor chunk (ARCH §8.5, WP7 acceptance)', () => {
  const editorSources = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}'], { query: '?raw', import: 'default', eager: true });

  it('only spell.worker.ts loads dictionary-en, and only as asset URLs', () => {
    const loads = /(?:\bfrom\s+|\bimport\s*\(\s*|new URL\(\s*)['"][^'"]*dictionary-en/;
    const mentions = Object.entries(editorSources).filter(([, text]) => loads.test(text)).map(([path]) => path);
    expect(mentions).toEqual(['./spell.worker.ts']);
    const worker = editorSources['./spell.worker.ts']!;
    const imports = [...worker.matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1]);
    expect(imports.filter(i => i!.includes('dictionary-en'))).toEqual([
      '../../../../../../node_modules/dictionary-en/index.aff?url',
      '../../../../../../node_modules/dictionary-en/index.dic?url',
    ]);
  });

  it('the worker is reached only through new Worker(new URL(...)), never imported', () => {
    for (const [path, text] of Object.entries(editorSources)) {
      if (path === './default-client.ts') {
        expect(text).toMatch(/new Worker\(new URL\('\.\/spell\.worker\.ts', import\.meta\.url\)/);
        continue;
      }
      expect(text, path).not.toMatch(/from '[^']*spell\.worker(\.ts)?'/);
    }
  });

  it('the dictionary files exist where the worker points', () => {
    expect(repoFileExists('node_modules/dictionary-en/index.dic')).toBe(true);
    expect(repoFileExists('node_modules/dictionary-en/index.aff')).toBe(true);
    expect(readRepoFile('node_modules/dictionary-en/package.json')).toContain('"version": "4.0.0"');
  });
});

describe('the page spelling client (default-client.ts)', () => {
  it('belongs to one user: the next user signing in (no page reload) starts without the previous one\'s words', async () => {
    const { spellClient } = await import('./default-client.ts');
    const alice = spellClient(1);
    expect(spellClient(1)).toBe(alice);
    alice.ignore('teh');
    expect(alice.known('teh')).toBe(true);
    const bob = spellClient(2);
    expect(bob).not.toBe(alice);
    expect(bob.known('teh')).toBeUndefined();
    // The previous one is stopped and stays inert (no worker is started for it again).
    expect(alice.destroyed).toBe(true);
    expect(await alice.check(['teh'])).toEqual(new Set());
    bob.destroy();
    expect(spellClient(2)).not.toBe(bob);
    spellClient(2).destroy();
  });
});

describe('checkDictionaryIsolation (the build check of e2e/editor/bundle.spec.ts)', () => {
  const manifest = {
    'index.html': { file: 'assets/index-a.js', isEntry: true, dynamicImports: ['src/features/editor/index.ts'] },
    'src/features/editor/index.ts': { file: 'assets/editor-b.js', isDynamicEntry: true, imports: ['_shared-c.js'], assets: ['assets/spell.worker-d.js'] },
    '_shared-c.js': { file: 'assets/shared-c.js' },
    'src/sw.ts': { file: 'sw.js', isEntry: true },
  };
  const files: Record<string, string> = {
    'assets/index-a.js': 'import("./editor-b.js")',
    'assets/editor-b.js': 'new Worker(new URL("spell.worker-d.js", import.meta.url))',
    'assets/shared-c.js': '',
    'assets/spell.worker-d.js': 'fetch(new URL("index-e.dic", import.meta.url))',
    'assets/index-e.dic': 'hello/A',
  };
  const run = (m: typeof manifest, f: Record<string, string>) => checkDictionaryIsolation(m as Manifest, Object.keys(f), k => f[k]!);

  it('passes when only the worker references the dictionary', () => {
    expect(run(manifest, files)).toEqual({ problems: [], dictionary: 'assets/index-e.dic', referencedBy: ['assets/spell.worker-d.js'] });
  });

  it('fails when a page chunk lists the dictionary or names it', () => {
    const bundled = { ...manifest, '_shared-c.js': { file: 'assets/shared-c.js', assets: ['assets/index-e.dic'] } };
    expect(run(bundled, files).problems).toEqual(['assets/shared-c.js (from _shared-c.js) bundles the dictionary assets/index-e.dic']);
    const named = { ...files, 'assets/editor-b.js': 'fetch("/assets/index-e.dic")' };
    expect(run(manifest, named).problems).toEqual(['the dictionary is referenced outside the spelling worker: assets/editor-b.js']);
    const { 'assets/index-e.dic': _dic, ...withoutDic } = files;
    expect(run(manifest, withoutDic).problems[0]).toMatch(/expected one \.dic/);
  });
});
