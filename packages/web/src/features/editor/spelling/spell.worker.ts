// The spelling Web Worker (ARCH §8.5): nspell with dictionary-en. The dictionary (the .dic is 552 KB) is
// referenced only from this module, so it is fetched by the worker and never ends up in the editor chunk
// (WP7 acceptance: the editor entry's dependency graph in the Vite manifest has no .dic / dictionary-en).
// Requests that arrive before the dictionary is loaded wait for it; the first check therefore answers
// only once the dictionary is there, and the editor draws no squiggles before that.

import nspell from 'nspell';
// dictionary-en's own entry reads the files with node:fs, and its package.json exports nothing else, so the
// two files are addressed by their path in the (hoisted, lockfile-pinned) node_modules: Vite emits them as
// hashed assets referenced only from this worker. spelling.test.ts checks that the path still exists.
import affUrl from '../../../../../../node_modules/dictionary-en/index.aff?url';
import dicUrl from '../../../../../../node_modules/dictionary-en/index.dic?url';
import type { SpellRequest, SpellResponse } from './protocol.ts';

/** The parts of DedicatedWorkerGlobalScope used here (the web project compiles with the DOM lib only). */
interface SpellWorkerScope {
  postMessage(message: SpellResponse): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<SpellRequest>) => void): void;
}
const scope = self as unknown as SpellWorkerScope;

const post = (msg: SpellResponse) => scope.postMessage(msg);

async function load() {
  const [aff, dic] = await Promise.all([affUrl, dicUrl].map(async url => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`dictionary ${url}: HTTP ${res.status}`);
    return res.text();
  }));
  return nspell(aff!, dic!);
}

const speller = load();
speller.then(
  () => post({ type: 'ready' }),
  err => post({ type: 'error', id: null, message: String(err) }),
);

scope.addEventListener('message', event => {
  const req = event.data;
  speller.then(
    spell => {
      switch (req.type) {
        case 'check':
          post({ type: 'checked', id: req.id, misspelled: req.words.filter(w => !spell.correct(w)) });
          break;
        case 'suggest':
          post({ type: 'suggestions', id: req.id, suggestions: spell.suggest(req.word) });
          break;
        case 'add':
          for (const w of req.words) spell.add(w);
          break;
        case 'remove':
          spell.remove(req.word);
          break;
      }
    },
    err => {
      if (req.type === 'check' || req.type === 'suggest') post({ type: 'error', id: req.id, message: String(err) });
    },
  );
});
