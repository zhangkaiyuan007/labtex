import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  checkBudgets, CODEMIRROR_PACKAGES, featureReach, formatBudgets, isCodeMirrorPackage, packageOf, staticClosure, type Manifest,
} from './bundle-budget.ts';

const SCRIPT = join(import.meta.dirname, 'bundle-budget.ts');

let dist: string;
beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), 'labtex-budget-'));
  mkdirSync(join(dist, '.vite'));
  mkdirSync(join(dist, 'assets'));
});
afterEach(() => rmSync(dist, { recursive: true, force: true }));

/** Writes `file` with `raw` bytes and, when given, a .br variant of `br` bytes. */
function file(name: string, raw: number, br?: number): void {
  writeFileSync(join(dist, name), Buffer.alloc(raw));
  if (br !== undefined) writeFileSync(join(dist, `${name}.br`), Buffer.alloc(br));
}

/** Writes the source map of `name` as Vite does (sources relative to the map). */
function sourceMap(name: string, sources: string[]): void {
  writeFileSync(join(dist, `${name}.map`), JSON.stringify({ version: 3, sources, mappings: '' }));
}

const LINT_KEY = '../../node_modules/@codemirror/lint/dist/index.js';
const MATH_KEY = '../../node_modules/mathlib/index.js';
const ENTRY_LAZY_KEY = '../../node_modules/entrylazy/index.js';

/**
 * The shape Vite writes (see packages/web's build): entry, shared chunk importing the entry, feature chunks.
 * _cm.js is CodeMirror with a package it bundles (its source map says so); the PDF feature loads it lazily, and
 * the editor has it statically.
 */
const MANIFEST: Manifest = {
  // The entry also loads a library lazily: that is nobody's feature weight (shared chunks import the entry).
  'index.html': { file: 'assets/index.js', isEntry: true, imports: ['_vendor.js'], css: ['assets/index.css'],
    dynamicImports: ['src/features/editor/index.ts', 'src/features/pdf/index.ts', ENTRY_LAZY_KEY] },
  [ENTRY_LAZY_KEY]: { file: 'assets/entrylazy.js', src: ENTRY_LAZY_KEY, isDynamicEntry: true },
  '_vendor.js': { file: 'assets/vendor.js', css: ['assets/vendor.css'] },
  '_shared.js': { file: 'assets/shared.js', imports: ['index.html'] },
  'src/features/editor/index.ts': { file: 'assets/editor.js', isDynamicEntry: true, imports: ['_shared.js', '_vendor.js', '_cm.js'] },
  '_cm.js': { file: 'assets/cm.js', imports: ['_shared.js'] },
  'src/features/pdf/index.ts': { file: 'assets/pdf.js', isDynamicEntry: true, imports: ['_shared.js', '_pdf.worker.js'],
    dynamicImports: ['src/features/pdf/viewer/PdfViewer.tsx', 'src/features/projects/index.ts', '_cm.js', MATH_KEY] },
  // The viewer (and pdf.js with it) is split off by the PDF feature itself: it counts as PDF JS.
  'src/features/pdf/viewer/PdfViewer.tsx': { file: 'assets/PdfViewer.js', isDynamicEntry: true, imports: ['src/features/pdf/index.ts'] },
  // Another feature's lazy chunk does not.
  'src/features/projects/index.ts': { file: 'assets/projects.js', isDynamicEntry: true },
  // A library the PDF feature loads lazily, which no other line has: it counts as PDF JS.
  [MATH_KEY]: { file: 'assets/mathlib.js', src: MATH_KEY, isDynamicEntry: true, imports: ['_shared.js'] },
  '_pdf.worker.js': { file: 'assets/pdf.worker-abc.js' },
};

/** A lazily loaded @codemirror/lint (CodeMirror alone), which imports the CodeMirror chunk. */
const LINT: Manifest = { [LINT_KEY]: { file: 'assets/lint.js', src: LINT_KEY, isDynamicEntry: true, imports: ['_cm.js'] } };

function build(manifest: Manifest): void {
  writeFileSync(join(dist, '.vite', 'manifest.json'), JSON.stringify(manifest));
  file('assets/index.js', 300_000, 90_000);
  file('assets/vendor.js', 50_000, 20_000);
  file('assets/index.css', 27_000, 5_000);
  file('assets/vendor.css', 1_000, 400);
  file('assets/shared.js', 200);                 // no .br: counts with its own size
  file('assets/editor.js', 400_000, 120_000);
  file('assets/cm.js', 500_000, 150_000);
  file('assets/pdf.js', 300_000, 100_000);
  file('assets/PdfViewer.js', 120_000, 30_000);
  file('assets/projects.js', 90_000, 25_000);
  file('assets/mathlib.js', 40_000, 12_000);
  file('assets/lint.js', 15_000, 5_000);
  file('assets/entrylazy.js', 30_000, 9_000);
  file('assets/pdf.worker-abc.js', 1_000_000, 300_000);
  for (const f of ['index', 'vendor', 'shared', 'editor', 'pdf', 'PdfViewer', 'projects']) sourceMap(`assets/${f}.js`, [`../../src/${f}.ts`]);
  sourceMap('assets/cm.js', ['../../node_modules/@marijn/find-cluster-break/src/index.js', '../../node_modules/@codemirror/view/dist/index.js']);
  sourceMap('assets/mathlib.js', ['../../node_modules/mathlib/index.js']);
  sourceMap('assets/lint.js', ['../../node_modules/@codemirror/lint/dist/index.js']);
}

test('static closure follows imports and stops at cycles', () => {
  expect([...staticClosure(MANIFEST, 'src/features/editor/index.ts')].sort()).toEqual(
    ['_cm.js', '_shared.js', '_vendor.js', 'index.html', 'src/features/editor/index.ts']);
});

test('a feature reaches its own directory\'s lazy chunks and lazy libraries, not other features', () => {
  const m: Manifest = { ...MANIFEST, ...LINT, 'src/features/pdf/index.ts': { ...MANIFEST['src/features/pdf/index.ts']!,
    dynamicImports: [...MANIFEST['src/features/pdf/index.ts']!.dynamicImports!, LINT_KEY] } };
  const r = featureReach(m, 'src/features/pdf/index.ts', staticClosure(m, 'index.html'));
  expect([...r.own].sort()).toEqual(['_pdf.worker.js', '_shared.js', 'src/features/pdf/index.ts', 'src/features/pdf/viewer/PdfViewer.tsx']);
  expect([...r.lazyLibs].sort()).toEqual([LINT_KEY, MATH_KEY, '_cm.js']);
  // Not stopped at the entry, the shared module's import of it would hand the entry's lazy library to the feature.
  expect([...featureReach(m, 'src/features/pdf/index.ts').lazyLibs]).toContain(ENTRY_LAZY_KEY);
});

test('the package of a module path, scoped or not, from the innermost node_modules', () => {
  expect(packageOf('../../../../home/x/labtex/node_modules/@codemirror/lint/dist/index.js')).toBe('@codemirror/lint');
  expect(packageOf('../../node_modules/a/node_modules/style-mod/src/style-mod.js')).toBe('style-mod');
  expect(packageOf('../../packages/web/src/app/registry.ts')).toBeNull();
});

test('entry counts its static imports; features count what they, their own lazy chunks and their lazy libraries add; the pdf.js worker is excluded', () => {
  build(MANIFEST);
  const [entryJs, entryCss, editor, pdf] = checkBudgets(dist);
  expect(entryJs).toMatchObject({ brBytes: 110_000, rawBytes: 350_000, files: ['assets/index.js', 'assets/vendor.js'], ok: true });
  expect(entryCss).toMatchObject({ brBytes: 5_400, files: ['assets/index.css', 'assets/vendor.css'], ok: true });
  expect(editor).toMatchObject({ brBytes: 270_200, files: ['assets/editor.js', 'assets/shared.js', 'assets/cm.js'], ok: true });
  expect(editor!.lazy).toBeUndefined();
  expect(editor!.attributed).toBeUndefined();   // the editor has the CodeMirror chunk itself
  expect(editor!.rule).toBeUndefined();
  // CodeMirror loaded lazily is editor weight (D1): never in the PDF line, and within the rule. mathlib stays.
  expect(pdf).toMatchObject({
    brBytes: 142_200, files: ['assets/pdf.js', 'assets/shared.js', 'assets/PdfViewer.js', 'assets/mathlib.js'], ok: true,
    lazy: { brBytes: 12_000, files: ['assets/mathlib.js'] },
    editorOnly: { to: 'editor JS', brBytes: 150_000, files: ['assets/cm.js'] },
    rule: { breaks: [] },
  });
  const text = formatBudgets(checkBudgets(dist));
  expect(text).toMatch(/ok +editor JS +270\.2 KB \/ 300\.0 KB/);
  expect(text).toMatch(/ok +PDF JS +142\.2 KB \/ 180\.0 KB .*\n(?: +incl\. .*\n)* +not counted: 150\.0 KB of CodeMirror loaded lazily once an editor exists, attributed to editor JS \(assets\/cm\.js\)\n +rule ok: @codemirror/);
  expect(text).toMatch(/incl\. 12\.0 KB of libraries loaded lazily \(assets\/mathlib\.js\)/);
});

test('over budget, and a feature that is not in the build', () => {
  const { 'src/features/pdf/index.ts': _pdf, ...withoutPdf } = MANIFEST;
  build(withoutPdf);
  file('assets/cm.js', 500_000, 190_000);
  const [, , editor, pdf] = checkBudgets(dist);
  expect(editor).toMatchObject({ brBytes: 310_200, ok: false });
  expect(pdf).toMatchObject({ brBytes: null, ok: true });
  expect(pdf!.rule).toBeUndefined();
  const text = formatBudgets(checkBudgets(dist));
  expect(text).toMatch(/OVER +editor JS/);
  expect(text).toMatch(/PDF JS +— \/ +180\.0 KB +not in this build/);
});

test('a chunk both features import counts in both lines and is reported as shared; CodeMirror in the PDF feature\'s own chunks breaks the rule', () => {
  const pdfKey = 'src/features/pdf/index.ts';
  build({ ...MANIFEST, [pdfKey]: { ...MANIFEST[pdfKey]!, imports: [...MANIFEST[pdfKey]!.imports!, '_cm.js'] } });
  const [, , editor, pdf] = checkBudgets(dist);
  expect(editor).toMatchObject({ brBytes: 270_200, ok: true, shared: { with: 'PDF JS', brBytes: 150_200, files: ['assets/shared.js', 'assets/cm.js'] } });
  expect(pdf).toMatchObject({ brBytes: 292_200, ok: false, shared: { with: 'editor JS', brBytes: 150_200, files: ['assets/shared.js', 'assets/cm.js'] } });
  // Reached statically, the CodeMirror chunk is the PDF feature's own: no attribution.
  expect(pdf!.editorOnly).toBeUndefined();
  expect(pdf!.rule!.breaks).toEqual([{ file: 'assets/cm.js', why: expect.stringMatching(/^@codemirror\/view: in the PDF feature's own chunks/) }]);
  expect(formatBudgets([pdf!])).toMatch(/OVER +PDF JS +292\.2 KB \/ +180\.0 KB .*\n +incl\. 150\.2 KB shared with editor JS \(assets\/shared\.js, assets\/cm\.js\)/);
  expect(formatBudgets([pdf!])).toMatch(/RULE +@codemirror\/\* only through the editor's chunks: assets\/cm\.js \(@codemirror\/view: /);
  // Without it, only the tiny shared module overlaps and the PDF line is within its 180 KB.
  build(MANIFEST);
  expect(checkBudgets(dist)[3]).toMatchObject({ brBytes: 142_200, ok: true, shared: { brBytes: 200, files: ['assets/shared.js'] } });
});

test('CodeMirror the PDF feature loads lazily is attributed to the editor line: counted there when the editor lacks it, never in the PDF line', () => {
  const pdfKey = 'src/features/pdf/index.ts';
  const withLint: Manifest = { ...MANIFEST, ...LINT, [pdfKey]: { ...MANIFEST[pdfKey]!, dynamicImports: [...MANIFEST[pdfKey]!.dynamicImports!, LINT_KEY] } };
  build(withLint);
  const [, , editor, pdf] = checkBudgets(dist);
  expect(editor).toMatchObject({
    brBytes: 275_200, ok: true, files: ['assets/editor.js', 'assets/shared.js', 'assets/cm.js', 'assets/lint.js'],
    attributed: { from: 'PDF JS', brBytes: 5_000, files: ['assets/lint.js'] },
  });
  expect(pdf).toMatchObject({
    brBytes: 142_200, ok: true, lazy: { files: ['assets/mathlib.js'] },
    editorOnly: { to: 'editor JS', brBytes: 155_000, files: ['assets/cm.js', 'assets/lint.js'] }, rule: { breaks: [] },
  });
  expect(formatBudgets([editor!])).toMatch(/incl\. 5\.0 KB attributed from PDF JS: CodeMirror it loads lazily once an editor exists \(assets\/lint\.js\)/);
  // Once the editor imports it itself, it counts there once and nothing is attributed.
  const editorKey = 'src/features/editor/index.ts';
  build({ ...withLint, [editorKey]: { ...withLint[editorKey]!, imports: [...withLint[editorKey]!.imports!, LINT_KEY] } });
  const [, , editor2, pdf2] = checkBudgets(dist);
  expect(editor2).toMatchObject({ brBytes: 275_200, ok: true });
  expect(editor2!.attributed).toBeUndefined();
  expect(pdf2).toMatchObject({ brBytes: 142_200, ok: true, editorOnly: { files: ['assets/cm.js', 'assets/lint.js'] }, rule: { breaks: [] } });
});

test('a lazy chunk mixing CodeMirror with other code stays in the PDF line and breaks the rule; one without a map stays too', () => {
  const pdfKey = 'src/features/pdf/index.ts';
  const MIXED_KEY = '_mixed.js';
  build({ ...MANIFEST, [MIXED_KEY]: { file: 'assets/mixed.js', isDynamicEntry: true },
    [pdfKey]: { ...MANIFEST[pdfKey]!, dynamicImports: [...MANIFEST[pdfKey]!.dynamicImports!, MIXED_KEY] } });
  file('assets/mixed.js', 20_000, 7_000);
  sourceMap('assets/mixed.js', ['../../node_modules/@codemirror/lint/dist/index.js', '../../node_modules/mathlib/extra.js']);
  const pdf = checkBudgets(dist)[3]!;
  // 149.2 KB is within 180 KB: the rule alone fails the line.
  expect(pdf).toMatchObject({ brBytes: 149_200, ok: false, lazy: { files: ['assets/mathlib.js', 'assets/mixed.js'] }, editorOnly: { files: ['assets/cm.js'] } });
  expect(pdf.rule!.breaks).toEqual([{ file: 'assets/mixed.js', why: expect.stringMatching(/^@codemirror\/lint: loaded lazily together with other code/) }]);
  expect(formatBudgets([pdf])).toMatch(/^ {2}RULE +PDF JS +149\.2 KB/m);

  // The app's own code with CodeMirror is not editor-only either; and a chunk without a map cannot be classified.
  sourceMap('assets/mixed.js', ['../../node_modules/@codemirror/lint/dist/index.js', '../../src/features/pdf/editor/cm.ts']);
  expect(checkBudgets(dist)[3]).toMatchObject({ brBytes: 149_200, ok: false, rule: { breaks: [{ file: 'assets/mixed.js' }] } });
  rmSync(join(dist, 'assets/mixed.js.map'));
  expect(checkBudgets(dist)[3]).toMatchObject({ brBytes: 149_200, ok: true, rule: { breaks: [] } });
  expect(checkBudgets(dist, { requireAll: true })[3]).toMatchObject({ ok: false,
    rule: { breaks: [{ file: 'assets/mixed.js', why: expect.stringMatching(/^no source map/) }] } });
});

test('--require-all: a chunk missing from the build fails, and so does a PDF chunk without a source map', () => {
  const { 'src/features/editor/index.ts': _editor, ...withoutEditor } = MANIFEST;
  build(withoutEditor);
  const [entryJs, , editor, pdf] = checkBudgets(dist, { requireAll: true });
  expect([entryJs!.ok, editor!.ok]).toEqual([true, false]);
  expect(formatBudgets([editor!])).toMatch(/MISS +editor JS +— \/ +300\.0 KB +not in this build/);
  // CodeMirror the PDF feature loads lazily is still the editor's weight, never the PDF line's.
  expect(pdf).toMatchObject({ brBytes: 142_200, ok: true, editorOnly: { files: ['assets/cm.js'] }, rule: { breaks: [] } });

  build(MANIFEST);
  rmSync(join(dist, 'assets/PdfViewer.js.map'));
  expect(checkBudgets(dist)[3]).toMatchObject({ ok: true, rule: { breaks: [] } });
  expect(checkBudgets(dist, { requireAll: true })[3]).toMatchObject({ ok: false,
    rule: { breaks: [{ file: 'assets/PdfViewer.js', why: expect.stringMatching(/^no source map/) }] } });
});

test('the command prints the four lines and exits 1 over budget or on a broken rule', () => {
  build(MANIFEST);
  const ok = spawnSync(process.execPath, [SCRIPT, dist], { encoding: 'utf8' });
  expect(ok.status).toBe(0);
  expect(ok.stdout.match(/^ {2}(ok|OVER|MISS|RULE) /gm)).toHaveLength(4);
  file('assets/index.js', 300_000, 101_000);
  const over = spawnSync(process.execPath, [SCRIPT, dist, '--json'], { encoding: 'utf8' });
  expect(over.status).toBe(1);
  expect((JSON.parse(over.stdout) as Array<{ name: string; ok: boolean }>).find(l => l.name === 'entry JS')!.ok).toBe(false);
  expect(spawnSync(process.execPath, [SCRIPT, dist, '--bogus'], { encoding: 'utf8' }).status).toBe(2);

  const pdfKey = 'src/features/pdf/index.ts';
  build({ ...MANIFEST, ...LINT, [pdfKey]: { ...MANIFEST[pdfKey]!, imports: [...MANIFEST[pdfKey]!.imports!, LINT_KEY], dynamicImports: [] } });
  const rule = spawnSync(process.execPath, [SCRIPT, dist], { encoding: 'utf8' });
  expect(rule.status).toBe(1);
  expect(rule.stdout).toMatch(/RULE +@codemirror\/\* only through the editor's chunks: assets\/lint\.js/);
});

test('CODEMIRROR_PACKAGES covers what the installed @codemirror/* packages depend on', () => {
  const root = join(import.meta.dirname, '../../../../node_modules');
  const deps = (pkg: string): string[] =>
    Object.keys((JSON.parse(readFileSync(join(root, pkg, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }).dependencies ?? {});
  const codemirror = readdirSync(join(root, '@codemirror')).map(n => `@codemirror/${n}`);
  expect(codemirror).toContain('@codemirror/view');
  const seen = new Set<string>();
  const queue = [...codemirror];
  while (queue.length > 0) {
    const pkg = queue.pop()!;
    if (seen.has(pkg) || !existsSync(join(root, pkg, 'package.json'))) continue;
    seen.add(pkg);
    queue.push(...deps(pkg));
  }
  expect([...seen].filter(p => !isCodeMirrorPackage(p))).toEqual([]);
  // Everything listed by name is really a dependency of CodeMirror (no stale entries).
  for (const name of CODEMIRROR_PACKAGES.names) expect(seen).toContain(name);
  expect(isCodeMirrorPackage('react')).toBe(false);
});

test('a dist without a manifest is an error', () => {
  expect(() => checkBudgets(join(dist, 'nope'))).toThrow(/manifest\.json is missing/);
});
