// The build-level check of ARCH §8.5 / WP7 acceptance: the spelling dictionary (dictionary-en's 552 KB .dic)
// is fetched only by the spelling Web Worker and never becomes part of the editor chunk or anything the
// pages load. Pure: the caller hands in the Vite manifest and a way to read the built files, so the same
// rule runs in a unit test (synthetic build) and in the e2e suite (the real dist, e2e/editor/bundle.spec.ts).
//
// Rules:
//   1. exactly one .dic asset is emitted;
//   2. no chunk reachable from the page entries (static or dynamic imports) lists the .dic as its asset;
//   3. the only JavaScript file that mentions the .dic file name is the spelling worker (spell.worker-*.js).

export interface ManifestChunk {
  file: string;
  src?: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  imports?: string[];
  dynamicImports?: string[];
  assets?: string[];
  css?: string[];
}
export type Manifest = Record<string, ManifestChunk>;

export interface DictionaryCheck {
  problems: string[];
  /** The emitted dictionary (dist-relative), or null. */
  dictionary: string | null;
  /** The JavaScript files that reference it. */
  referencedBy: string[];
}

const WORKER_FILE = /(^|\/)spell\.worker-[^/]*\.js$/;
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * `files`: every file of the build's assets directory, dist-relative ('assets/…'); `read` returns a file's
 * text. Entries named in `skipEntries` (the service worker) are not walked.
 */
export function checkDictionaryIsolation(manifest: Manifest, files: readonly string[], read: (file: string) => string, skipEntries: readonly string[] = ['src/sw.ts']): DictionaryCheck {
  const problems: string[] = [];
  const dics = files.filter(f => f.endsWith('.dic'));
  if (dics.length !== 1) problems.push(`expected one .dic asset, found ${dics.length}: ${dics.join(', ') || 'none'}`);
  const dictionary = dics[0] ?? null;

  // 2. Walk the page graph.
  const seen = new Set<string>();
  const walk = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = manifest[key];
    if (!chunk) return;
    for (const a of chunk.assets ?? []) if (a.endsWith('.dic')) problems.push(`${chunk.file} (from ${key}) bundles the dictionary ${a}`);
    for (const next of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) walk(next);
  };
  for (const [key, chunk] of Object.entries(manifest)) if (chunk.isEntry && !skipEntries.includes(key)) walk(key);

  // 3. Who mentions the file name.
  const referencedBy: string[] = [];
  if (dictionary) {
    const name = baseName(dictionary);
    for (const f of files) if (f.endsWith('.js') && read(f).includes(name)) referencedBy.push(f);
    const outsiders = referencedBy.filter(f => !WORKER_FILE.test(f));
    if (outsiders.length > 0) problems.push(`the dictionary is referenced outside the spelling worker: ${outsiders.join(', ')}`);
    if (!referencedBy.some(f => WORKER_FILE.test(f))) problems.push('no spell.worker-*.js references the dictionary');
  }
  return { problems, dictionary, referencedBy };
}
