// Bundle-size budgets of the web build, checked by scripts/ci.sh after `build:web` (ARCH §9.1, §11 WP10):
//
//   entry JS   ≤ 120 KB   index.html's chunk and every chunk it imports statically (all on the first load)
//   entry CSS  ≤  70 KB   the stylesheets of those chunks
//   editor JS  ≤ 300 KB   what import('src/features/editor/index.ts') adds on top of the entry
//   PDF JS     ≤ 180 KB   the same for src/features/pdf/index.ts, without the pdf.js worker
//
// The PDF line was 150 KB until the integrator's decision of 2026-10-18 (docs/contract-changes.md,
// "2026-10-18 · PDF chunk budget"; decision D1 of docs/INTEGRATION.md): pdf.js core plus pdf_viewer.mjs is
// irreducible while the pane uses PDFViewer, so 180 KB, and the PDF feature must not pull @codemirror/* in.
//
// A feature line counts, minus the entry's chunks (every page has them already) and pdf.worker:
//   - the feature's module and its static import closure;
//   - the chunks it loads lazily from its own directory (the PDF feature splits its viewer, and with it pdf.js,
//     into src/features/pdf/viewer/…), with their static imports;
//   - the library chunks it loads lazily (keys outside src/features/, such as a package behind an import()),
//     which belong to no feature and would otherwise be in no budget at all.
// Other features' lazy chunks (the PDF module importing projects/) are those features' own weight, and what the
// entry loads lazily is nobody's (shared chunks import the entry, so a feature reaches it, but it is not entered).
//
// One exception, D1: a lazy chunk that loads only once an editor exists is the editor's weight. Today that is the
// CodeMirror the PDF feature imports lazily for its keymap and log diagnostics (features/pdf/editor/cm.ts:
// @codemirror/state and view, with the small packages they bundle). Such a chunk is never counted in the PDF line;
// it is attributed to the editor line, which counts it unless it has it already. A lazy chunk counts as
// editor-only when its source map lists CodeMirror modules and nothing else: @codemirror/* and the packages
// CodeMirror itself depends on (CODEMIRROR_PACKAGES; bundle-budget.test.ts checks that list against
// node_modules). Every other lazy library chunk stays in the PDF line.
//
// A chunk that both lines count is in both, on purpose: what the PDF feature pulls in is its own weight wherever
// a PDF loads without the editor. Such chunks are listed under each line ("shared with …"), since a project page
// that loads both downloads them once.
//
// The PDF line also has a rule, from the same decision: CodeMirror reaches a page only through the editor's
// chunks. So no chunk the PDF line counts may contain an @codemirror/* module: one of its own chunks would make a
// PDF without the editor download CodeMirror, and a lazily loaded mixed chunk would put CodeMirror code outside the
// editor's chunks. (Lazy chunks of CodeMirror alone are the attribution above, not a break.) A chunk's modules
// are the `sources` of its source map (packages/web builds with `sourcemap: 'hidden'`: the maps are on disk, the chunks do not point at them). Without a map only the
// manifest's `src` is known, so a lazy chunk without a map is never treated as editor-only, and with
// --require-all a PDF chunk that has no map fails the rule unchecked.
//
// Sizes are of the brotli variants scripts/precompress.mjs wrote (what a browser downloads); a file without
// a .br (too small to be worth compressing) counts with its own size. KB = 1000 bytes, as Vite prints.
// A feature chunk that is not in the build at all (nothing imports it yet, as while the work packages are
// built in parallel) has nothing to measure: it passes, unless --require-all says every chunk must be there
// (scripts/ci.sh after integration), so a budget can never go unenforced unnoticed. If a chunk disappears
// because it was pulled into the entry, the entry budget catches it.
//
//   node packages/server/src/cli/bundle-budget.ts <distDir> [--require-all] [--json]
//   exit 1 when a budget is exceeded or a rule broken (or, with --require-all, a chunk is missing); 2 on a
//   usage or build error

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface ManifestChunk {
  file: string;
  src?: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  imports?: string[];
  dynamicImports?: string[];
  css?: string[];
}
export type Manifest = Record<string, ManifestChunk>;

export interface Budget { name: string; limitBytes: number }

export const BUDGETS = {
  entryJs: { name: 'entry JS', limitBytes: 120_000 },
  entryCss: { name: 'entry CSS', limitBytes: 70_000 },
  editorJs: { name: 'editor JS', limitBytes: 300_000 },
  pdfJs: { name: 'PDF JS', limitBytes: 180_000 },
} as const satisfies Record<string, Budget>;

export const ENTRY_KEY = 'index.html';
export const EDITOR_KEY = 'src/features/editor/index.ts';
export const PDF_KEY = 'src/features/pdf/index.ts';
const FEATURES_DIR = 'src/features/';
const PDF_WORKER_RE = /pdf\.worker/;
/** The PDF line's rule (integrator, 2026-10-18): packages under this scope only through the editor's chunks. */
export const PDF_RULE = { name: "@codemirror/* only through the editor's chunks", scope: '@codemirror/' } as const;

/**
 * CodeMirror's packages and the packages they depend on at run time (their package.json `dependencies`):
 * a lazy chunk made of these alone is editor library code (see the header).
 */
export const CODEMIRROR_PACKAGES = {
  scopes: ['@codemirror/', '@lezer/'],
  names: ['@marijn/find-cluster-break', 'crelt', 'style-mod', 'w3c-keyname'],
} as const;

export function isCodeMirrorPackage(pkg: string): boolean {
  return CODEMIRROR_PACKAGES.scopes.some(s => pkg.startsWith(s)) || (CODEMIRROR_PACKAGES.names as readonly string[]).includes(pkg);
}

/** A chunk that breaks a line's rule, and why. */
export interface RuleBreak { file: string; why: string }

export interface BudgetLine {
  name: string;
  limitBytes: number;
  /** null: the chunk is not in this build. */
  brBytes: number | null;
  rawBytes: number | null;
  files: string[];
  ok: boolean;
  /** Of `files`, those the other feature line counts too (editor ↔ PDF); absent on the entry lines. */
  shared?: { with: string; brBytes: number; files: string[] };
  /** Of `files`, the library chunks the feature loads lazily. */
  lazy?: { brBytes: number; files: string[] };
  /** PDF line: editor-only chunks it loads lazily, attributed to the editor line and not in `files`. */
  editorOnly?: { to: string; brBytes: number; files: string[] };
  /** Editor line: of `files`, the editor-only chunks attributed from the PDF line that it did not have itself. */
  attributed?: { from: string; brBytes: number; files: string[] };
  /** The line's rule (the PDF line only), checked when the chunk is in the build; any break fails the line. */
  rule?: { name: string; breaks: RuleBreak[] };
}

export interface BudgetOptions {
  /** A chunk missing from the build, or a PDF chunk without a source map, fails instead of passing. */
  requireAll?: boolean;
}

/** Manifest keys reachable from `key` through static imports, including `key`. */
export function staticClosure(m: Manifest, key: string): Set<string> {
  const seen = new Set<string>();
  const visit = (k: string) => {
    if (seen.has(k) || !m[k]) return;
    seen.add(k);
    for (const i of m[k].imports ?? []) visit(i);
  };
  visit(key);
  return seen;
}

export interface FeatureReach {
  /** `key`, its static imports and the lazy chunks of its own directory, transitively. */
  own: Set<string>;
  /** Library chunks (keys outside src/features/) loaded lazily on the way, with what they import; not in `own`. */
  lazyLibs: Set<string>;
}

/**
 * What the feature module `key` can make the browser download, other features' lazy chunks aside. The keys in
 * `stop` (the entry's chunks, which every page has) are not entered: what the entry loads lazily is not the
 * feature's, although shared chunks import the entry and so reach it.
 */
export function featureReach(m: Manifest, key: string, stop: ReadonlySet<string> = new Set()): FeatureReach {
  const dir = key.slice(0, key.lastIndexOf('/') + 1);
  const own = new Set<string>();
  const lazyLibs = new Set<string>();
  const visit = (k: string, lazy: boolean) => {
    const into = lazy ? lazyLibs : own;
    if (!m[k] || stop.has(k) || own.has(k) || into.has(k)) return;
    into.add(k);
    for (const i of m[k].imports ?? []) visit(i, lazy);
    for (const d of m[k].dynamicImports ?? []) {
      if (d.startsWith(dir)) visit(d, lazy);
      else if (!d.startsWith(FEATURES_DIR)) visit(d, true);
    }
  };
  visit(key, false);
  // A chunk reached lazily first and statically later is the feature's own.
  for (const k of own) lazyLibs.delete(k);
  return { own, lazyLibs };
}

/** The npm package a module path lies in (the innermost node_modules/), or null for the app's own code. */
export function packageOf(path: string): string | null {
  const at = path.lastIndexOf('node_modules/');
  if (at === -1) return null;
  const [scope, name] = path.slice(at + 'node_modules/'.length).split('/');
  return scope!.startsWith('@') && name !== undefined ? `${scope}/${name}` : scope!;
}

interface ChunkModules {
  /** npm packages bundled into the chunk. */
  packages: string[];
  /** Some module is the app's own code (not under node_modules/). */
  appCode: boolean;
  /** false when the build wrote no source map: then only the manifest's `src` is known. */
  mapped: boolean;
}

/** What `chunk` is made of, from its source map. */
function chunkModules(dist: string, chunk: ManifestChunk): ChunkModules {
  const map = join(dist, `${chunk.file}.map`);
  const mapped = existsSync(map);
  const sources = mapped
    ? (JSON.parse(readFileSync(map, 'utf8')) as { sources?: string[] }).sources ?? []
    : (chunk.src === undefined ? [] : [chunk.src]);
  const packages = sources.map(packageOf);
  return { packages: [...new Set(packages.filter(p => p !== null))], appCode: packages.includes(null), mapped };
}

/** A chunk that holds CodeMirror and nothing else, by its source map: a page needs it only once an editor exists. */
function isEditorOnly(mods: ChunkModules): boolean {
  return mods.mapped && !mods.appCode && mods.packages.some(p => p.startsWith(PDF_RULE.scope)) && mods.packages.every(isCodeMirrorPackage);
}

function sizes(dist: string, files: readonly string[]): { br: number; raw: number } {
  let br = 0;
  let raw = 0;
  for (const f of files) {
    const p = join(dist, f);
    const size = statSync(p).size;
    raw += size;
    br += existsSync(`${p}.br`) ? statSync(`${p}.br`).size : size;
  }
  return { br, raw };
}

function line(dist: string, budget: Budget, files: string[] | null, o: BudgetOptions): BudgetLine {
  if (files === null) return { ...budget, brBytes: null, rawBytes: null, files: [], ok: !o.requireAll };
  const s = sizes(dist, files);
  return { ...budget, brBytes: s.br, rawBytes: s.raw, files, ok: s.br <= budget.limitBytes };
}

export function checkBudgets(dist: string, o: BudgetOptions = {}): BudgetLine[] {
  const manifestFile = join(dist, '.vite', 'manifest.json');
  if (!existsSync(manifestFile)) throw new Error(`${manifestFile} is missing: build with \`npm run build:web\` (build.manifest is on)`);
  const m = JSON.parse(readFileSync(manifestFile, 'utf8')) as Manifest;
  if (!m[ENTRY_KEY]) throw new Error(`${manifestFile} has no "${ENTRY_KEY}" entry`);

  const entry = staticClosure(m, ENTRY_KEY);
  const entryJs = [...entry].map(k => m[k]!.file);
  const entryCss = [...new Set([...entry].flatMap(k => m[k]!.css ?? []))];
  const files = (keys: readonly string[]) => keys.map(k => m[k]!.file);
  const counted = (keys: Iterable<string>) => [...keys].filter(k => !entry.has(k) && !PDF_WORKER_RE.test(m[k]!.file));
  const modules = new Map<string, ChunkModules>();
  const modulesOf = (k: string) => {
    let mods = modules.get(k);
    if (!mods) modules.set(k, (mods = chunkModules(dist, m[k]!)));
    return mods;
  };

  const reach = (key: string) => (m[key] ? featureReach(m, key, entry) : null);
  const editorReach = reach(EDITOR_KEY);
  const pdfReach = reach(PDF_KEY);

  // Editor: everything it reaches. PDF: everything it reaches but the editor-only lazy chunks (D1).
  const editorKeys = editorReach === null ? null : counted([...editorReach.own, ...editorReach.lazyLibs]);
  const pdfLazy = pdfReach === null ? [] : counted(pdfReach.lazyLibs);
  const editorOnly = pdfLazy.filter(k => isEditorOnly(modulesOf(k)));
  const pdfKeys = pdfReach === null ? null : [...counted(pdfReach.own), ...pdfLazy.filter(k => !editorOnly.includes(k))];
  const attributed = editorKeys === null ? [] : editorOnly.filter(k => !editorKeys.includes(k));

  const editorLine = line(dist, BUDGETS.editorJs, editorKeys === null ? null : files([...editorKeys, ...attributed]), o);
  const pdfLine = line(dist, BUDGETS.pdfJs, pdfKeys === null ? null : files(pdfKeys), o);
  const part = (keys: readonly string[]) => ({ brBytes: sizes(dist, files(keys)).br, files: files(keys) });
  if (editorReach !== null) {
    const lazy = counted(editorReach.lazyLibs);
    if (lazy.length > 0) editorLine.lazy = part(lazy);
    if (attributed.length > 0) editorLine.attributed = { from: BUDGETS.pdfJs.name, ...part(attributed) };
  }
  if (pdfReach !== null) {
    const lazy = pdfLazy.filter(k => !editorOnly.includes(k));
    if (lazy.length > 0) pdfLine.lazy = part(lazy);
    if (editorOnly.length > 0) pdfLine.editorOnly = { to: BUDGETS.editorJs.name, ...part(editorOnly) };
  }
  for (const [l, other] of [[editorLine, pdfLine], [pdfLine, editorLine]] as const) {
    const otherFiles = new Set(other.files);
    const both = l.files.filter(f => otherFiles.has(f));
    if (both.length > 0) l.shared = { with: other.name, brBytes: sizes(dist, both).br, files: both };
  }

  // The PDF rule: no chunk the line counts may contain CodeMirror (editor-only chunks are not counted there).
  if (pdfReach !== null && pdfKeys !== null) {
    const own = new Set(counted(pdfReach.own));
    const breaks: RuleBreak[] = [];
    for (const k of pdfKeys) {
      const mods = modulesOf(k);
      const hit = mods.packages.filter(p => p.startsWith(PDF_RULE.scope));
      if (hit.length > 0) {
        breaks.push({ file: m[k]!.file, why: own.has(k)
          ? `${hit.join(', ')}: in the PDF feature's own chunks, so a PDF without the editor downloads it`
          : `${hit.join(', ')}: loaded lazily together with other code, so CodeMirror reaches the page outside the editor's chunks` });
      } else if (!mods.mapped && o.requireAll) {
        breaks.push({ file: m[k]!.file, why: 'no source map: its modules, and so the rule, cannot be checked' });
      }
    }
    pdfLine.rule = { name: PDF_RULE.name, breaks };
    if (breaks.length > 0) pdfLine.ok = false;
  }
  return [
    line(dist, BUDGETS.entryJs, entryJs, o),
    line(dist, BUDGETS.entryCss, entryCss, o),
    editorLine,
    pdfLine,
  ];
}

const kb = (n: number) => `${(n / 1000).toFixed(1)} KB`;

export function formatBudgets(lines: readonly BudgetLine[]): string {
  const out = ['bundle budgets (brotli; KB = 1000 B)'];
  const indent = ' '.repeat(17);
  for (const l of lines) {
    const size = l.brBytes === null ? '—' : kb(l.brBytes);
    const raw = l.rawBytes === null ? '' : ` (raw ${kb(l.rawBytes)})`;
    const files = l.brBytes === null ? 'not in this build: nothing imports the chunk yet' : l.files.join(', ');
    const over = l.brBytes !== null && l.brBytes > l.limitBytes;
    const status = l.brBytes === null ? (l.ok ? 'ok  ' : 'MISS') : over ? 'OVER' : l.ok ? 'ok  ' : 'RULE';
    out.push(`  ${status}  ${l.name.padEnd(9)}  ${size.padStart(9)} / ${kb(l.limitBytes).padStart(8)}${raw}  ${files}`);
    if (l.shared) {
      out.push(`${indent}incl. ${kb(l.shared.brBytes)} shared with ${l.shared.with} (${l.shared.files.join(', ')}): ` +
        'downloaded once where both load');
    }
    if (l.lazy) out.push(`${indent}incl. ${kb(l.lazy.brBytes)} of libraries loaded lazily (${l.lazy.files.join(', ')})`);
    if (l.attributed) {
      out.push(`${indent}incl. ${kb(l.attributed.brBytes)} attributed from ${l.attributed.from}: CodeMirror it loads lazily once ` +
        `an editor exists (${l.attributed.files.join(', ')})`);
    }
    if (l.editorOnly) {
      out.push(`${indent}not counted: ${kb(l.editorOnly.brBytes)} of CodeMirror loaded lazily once an editor exists, ` +
        `attributed to ${l.editorOnly.to} (${l.editorOnly.files.join(', ')})`);
    }
    if (l.rule) {
      if (l.rule.breaks.length === 0) out.push(`${indent}rule ok: ${l.rule.name}`);
      for (const b of l.rule.breaks) out.push(`${indent}RULE  ${l.rule.name}: ${b.file} (${b.why})`);
    }
  }
  return `${out.join('\n')}\n`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dist = args.find(a => !a.startsWith('--'));
  const unknown = args.filter(a => a.startsWith('--') && a !== '--json' && a !== '--require-all');
  if (!dist || unknown.length > 0) {
    process.stderr.write('usage: node packages/server/src/cli/bundle-budget.ts <distDir> [--require-all] [--json]\n');
    process.exit(2);
  }
  try {
    const lines = checkBudgets(dist, { requireAll: args.includes('--require-all') });
    process.stdout.write(args.includes('--json') ? `${JSON.stringify(lines)}\n` : formatBudgets(lines));
    process.exitCode = lines.every(l => l.ok) ? 0 : 1;
  } catch (err) {
    process.stderr.write(`bundle-budget: ${(err as Error).message}\n`);
    process.exitCode = 2;
  }
}
