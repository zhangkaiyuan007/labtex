// PDF and compile UI end to end (ARCH §9.6 compile/*, §11 WP9 acceptance). Every case needs the real workspace
// (WP3), editor (WP7), compile service (WP4) and login, so all are @integration: written in the parallel phase,
// run by the integrator. The fake engine (ARCH §6.15) makes the PDFs predictable: one page per \section, the
// first line "labtex-fake <digest12> <stage>", SyncTeX boxes at h = 72, v = 72 + 14 × (line − section start).
//
// The papers are real LaTeX as well, so the spec also runs on the real engines (LABTEX_E2E_RUNNER=tectonic or
// texlive): every section ends with \clearpage, giving one page per section there too, and the error papers
// carry a real undefined control sequence on the line the fake engine is told to report. The cases that steer
// the fake engine's timing or read its page stamp skip there (fakeEngineOnly); everything else, SyncTeX and the
// error lines included, runs against what the real engine wrote.
//
// The viewer element carries data-build = the build whose first page is on screen; specs wait on it.

import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import type { BuildView, RuntimeSettings } from '@labtex/shared';
import { T } from '../../packages/web/src/app/testids.ts';
import { api, seedProject, type SeededProject } from '../harness/data.ts';
import { e2eEngine, e2eRunner, storageStatePath, type SeedName } from '../harness/env.ts';

const WIDE = { viewport: { width: 1920, height: 1080 } };   // editor and PDF side by side (DESIGN §2.4)

const ENGINE = e2eEngine();

/** Skips a case that steers the fake engine (`%!fake delay=`, the "labtex-fake … fast|full" page stamp). */
function fakeEngineOnly() {
  test.skip(ENGINE !== 'fake', `steers the fake engine; runner ${e2eRunner()} compiles with ${ENGINE}`);
}

/**
 * Line 6 of an error paper (two directive lines, \documentclass, \begin, \section, then this): a real engine
 * stops at the undefined control sequence, and the directives make the fake engine report the same line.
 */
const ERROR_LINE = 'Text of part 1, then \\nosuchmacro.';
const ERROR_DIRECTIVES = ['outcome=errors', 'error=6:Undefined control sequence.'];

/**
 * A paper whose main file has `sections` sections (one PDF page each: the fake engine opens a page per
 * \section, a real one breaks at each \clearpage) and the given fake directives. `firstText` replaces the text
 * of section 1 (an error paper puts ERROR_LINE there).
 */
function paper(opts: { sections?: number; directives?: string[]; body?: string[]; firstText?: string } = {}): string {
  const sections = Array.from({ length: opts.sections ?? 1 }, (_, i) => [
    `\\section{Part ${i + 1}}`,
    i === 0 && opts.firstText !== undefined ? opts.firstText : `Text of part ${i + 1}.`,
    '\\clearpage',
  ]).flat();
  return [
    ...(opts.directives ?? []).map(d => `%!fake ${d}`),
    '\\documentclass{article}',
    '\\begin{document}',
    ...sections,
    ...(opts.body ?? []),
    '\\end{document}',
  ].join('\n');
}

/**
 * A paper owned by alice with bob as editor. `settings` go in through PATCH /api/projects/:id before anyone
 * opens it; auto compile is off unless a case asks for it, so only the compiles a case starts happen.
 */
async function seed(browser: Browser, main: string, settings: Record<string, unknown> = {}, extra: Record<string, string> = {}) {
  const project = await seedProject({ owner: 'alice', editors: ['bob'], name: 'Compile e2e', files: { 'main.tex': main, ...extra } });
  const ctx = await browser.newContext({ storageState: storageStatePath('alice') });
  try {
    await api(ctx.request, 'PATCH', `/api/projects/${project.id}`, { autoCompile: false, ...settings });
  } finally {
    await ctx.close();
  }
  return project;
}

/**
 * Opens the paper and waits until the page is subscribed to the event stream: a build announced before the
 * stream is open reaches the page only on its next refetch, and the cases below start compiles right away.
 * `init` runs in the page before any of its scripts.
 */
async function open(browser: Browser, who: SeedName, project: SeededProject, init?: () => void): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ ...WIDE, storageState: storageStatePath(who) });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  const events = page.waitForResponse(r => new URL(r.url()).pathname === '/api/events' && r.status() === 200, { timeout: 20_000 });
  await page.goto(`/p/${project.id}`);
  await events;
  await expect(page.getByTestId(T.compile)).toBeVisible({ timeout: 20_000 });
  return { ctx, page };
}

const viewer = (page: Page) => page.getByTestId(T.pdfViewer);
const shownBuild = (page: Page) => viewer(page).getAttribute('data-build');
const pdfText = (page: Page) => viewer(page).locator('.textLayer');

/** Waits until a build other than `previous` is on screen; returns its id. */
async function nextBuild(page: Page, previous: string | null, timeout = 20_000): Promise<string> {
  await expect.poll(async () => {
    const b = await shownBuild(page);
    return b !== null && b !== previous;
  }, { timeout }).toBe(true);
  return (await shownBuild(page))!;
}

/** Types at the end of line `line` (1-based) of the open file. */
async function typeAt(page: Page, line: number, text: string) {
  await page.getByTestId(T.editor).locator('.cm-line').nth(line - 1).click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

/** One synthetic Mod-Enter at the editor (pressModEnterEveryFrame): whether the text was editable then, and its line count around the press. */
interface Press { editable: boolean; before: number; after: number }

/**
 * In the page: every animation frame from the first one with an editor, until the text has been editable
 * for 5 frames, dispatches Mod-Enter at the editor and records the line count before and after
 * (window.__ltPresses). Run as an init script, it presses from the editor's very first frame.
 */
function pressModEnterEveryFrame() {
  const presses: Press[] = [];
  (window as unknown as { __ltPresses: Press[] }).__ltPresses = presses;
  const mac = /Mac/.test(navigator.platform);
  let editableFrames = 0;
  const tick = () => {
    const content = document.querySelector<HTMLElement>('[data-testid="editor"] .cm-content');
    if (content) {
      const lines = () => content.querySelectorAll('.cm-line').length;
      const editable = content.contentEditable === 'true';
      const before = lines();
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true }));
      presses.push({ editable, before, after: lines() });
      if (editable && ++editableFrames >= 5) return;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** Runs `fn` with alice's (the site admin's) API session. */
async function asAdmin<T>(browser: Browser, fn: (request: APIRequestContext) => Promise<T>): Promise<T> {
  const ctx = await browser.newContext({ storageState: storageStatePath('alice') });
  try {
    return await fn(ctx.request);
  } finally {
    await ctx.close();
  }
}

async function builds(page: Page, projectId: number): Promise<BuildView[]> {
  return (await api<{ builds: BuildView[] }>(page.request, 'GET', `/api/projects/${projectId}/builds?limit=50`)).builds;
}

test.describe('compile and PDF @integration', () => {
  // The cases start manual compiles back to back, nearly all as alice: more than the default 6 per 10 s
  // (limits.manualCompilesPer10s) when the spec runs quickly or repeatedly, and the 7th would get a 429.
  // The limit is lifted for this spec and put back afterwards (no other spec relies on it).
  let manualCompilesPer10s: number | null = null;
  test.beforeAll(async ({ browser }) => {
    await asAdmin(browser, async request => {
      const { settings } = await api<{ settings: RuntimeSettings }>(request, 'GET', '/api/admin/settings');
      manualCompilesPer10s = settings.limits.manualCompilesPer10s;
      await api(request, 'PATCH', '/api/admin/settings', { limits: { manualCompilesPer10s: 0 } });
    });
  });
  test.afterAll(async ({ browser }) => {
    if (manualCompilesPer10s === null) return;
    const value = manualCompilesPer10s;
    await asAdmin(browser, request => api(request, 'PATCH', '/api/admin/settings', { limits: { manualCompilesPer10s: value } }));
  });

  test('a compile shows the PDF: canvas visible, the build\'s text in the text layer', async ({ browser }) => {
    const project = await seed(browser, paper());
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      await page.getByTestId(T.compile).click();
      await nextBuild(page, null);
      await expect(viewer(page).locator('canvas').first()).toBeVisible();
      // The fake engine stamps its pages; a real one typesets the paragraph.
      await expect(pdfText(page).first()).toContainText(ENGINE === 'fake' ? 'labtex-fake' : 'Text of part 1.');
    } finally {
      await ctx.close();
    }
  });

  test('Chinese text warns about missing glyphs, then renders after adding ctex', async ({ browser }) => {
    test.skip(ENGINE === 'fake', 'requires real CJK font embedding');
    const main = [
      '\\documentclass{article}',
      '\\begin{document}',
      '\\section{引言}',
      '测试中文正文。',
      '\\end{document}',
    ].join('\n');
    const project = await seed(browser, main, { compiler: 'xelatex', fastPass: false });
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      await page.getByTestId(T.compile).click();
      const first = await nextBuild(page, null);
      await page.getByRole('button', { name: /^日志和输出文件/ }).click();
      await expect(page.getByTestId(T.logEntry(0))).toContainText('\\usepackage[UTF8]{ctex}');
      await page.getByRole('button', { name: '返回 PDF' }).click();

      await typeAt(page, 1, '\\usepackage[UTF8]{ctex}');
      await page.getByTestId(T.compile).click();
      await nextBuild(page, first);
      await expect(pdfText(page).first()).toContainText('引言');
      await expect(pdfText(page).first()).toContainText('测试中文正文');
    } finally {
      await ctx.close();
    }
  });

  test('a manual compile shows the preview first, then the full build replaces it', async ({ browser }) => {
    fakeEngineOnly();
    const project = await seed(browser, paper({ directives: ['delay=1500'] }));
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      await page.getByTestId(T.compile).click();
      const fast = await nextBuild(page, null);
      await expect(pdfText(page).first()).toContainText(/labtex-fake \w{12} fast/);
      // Meanwhile the status says the full build is running (DESIGN §2.6: "预览 · 1.5s ✓ · 完整编译中…").
      await expect(page.getByTestId(T.compileStatus)).toContainText('完整编译中');
      await nextBuild(page, fast);
      await expect(pdfText(page).first()).toContainText(/labtex-fake \w{12} full/);
      const list = await builds(page, project.id);
      expect(list.map(b => b.stage).slice(0, 2)).toEqual(['full', 'fast']);
    } finally {
      await ctx.close();
    }
  });

  test('"已过期" while a compile runs behind the document', async ({ browser }) => {
    fakeEngineOnly();
    const project = await seed(browser, paper({ directives: ['delay=4000'] }));
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      await page.getByTestId(T.compile).click();
      await expect(page.getByTestId(T.compile)).toHaveText('编译中…');
      await typeAt(page, 5, ' edited while compiling');
      await expect(page.getByTestId(T.compileStatus)).toContainText('已过期');
    } finally {
      await ctx.close();
    }
  });

  test('the reader keeps their place: after the next build the scroll position is within ±20 px', async ({ browser }) => {
    const project = await seed(browser, paper({ sections: 8 }), { fastPass: false });
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      await page.getByTestId(T.compile).click();
      const first = await nextBuild(page, null);
      await expect(viewer(page).locator('.page[data-page-number="8"]')).toBeAttached();
      const target = 2600;   // about the middle of page 3 at page width
      await viewer(page).evaluate((el, top) => el.scrollTo({ top }), target);
      await expect.poll(() => viewer(page).evaluate(el => el.scrollTop)).toBe(target);

      await typeAt(page, 5, ' changed');
      await page.getByTestId(T.compile).click();
      await nextBuild(page, first);
      const after = await viewer(page).evaluate(el => el.scrollTop);
      expect(Math.abs(after - target)).toBeLessThanOrEqual(20);
    } finally {
      await ctx.close();
    }
  });

  test('clicking a log error opens the file at that line', async ({ browser }) => {
    const main = paper({ directives: ERROR_DIRECTIVES, firstText: ERROR_LINE });
    const project = await seed(browser, main);
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      await page.getByTestId(T.compile).click();
      await expect(page.getByTestId(T.compileStatus)).toContainText('个错误', { timeout: 20_000 });
      await page.getByRole('button', { name: /^日志和输出文件/ }).click();
      const first = page.getByTestId(T.logEntry(0));
      await expect(first).toContainText('Undefined control sequence');
      await first.getByRole('button', { name: '跳到代码' }).click();
      expect(main.split('\n')[5]).toBe(ERROR_LINE);
      await expect(page.getByTestId(T.editor).locator('.cm-activeLine')).toHaveText(ERROR_LINE);
    } finally {
      await ctx.close();
    }
  });

  // The two editor extensions below are built on the editor's CodeMirror, loaded by registerPdfIntegrations()
  // rather than shipped in the PDF chunk (features/pdf/editor/register.ts); these cases run them in the real
  // editor.
  test('a failing build marks its error line in the editor gutter', async ({ browser }) => {
    const main = paper({ directives: ERROR_DIRECTIVES, firstText: ERROR_LINE });
    const project = await seed(browser, main, { fastPass: false });
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      await page.getByTestId(T.compile).click();
      await expect(page.getByTestId(T.compileStatus)).toContainText('个错误', { timeout: 20_000 });
      const editor = page.getByTestId(T.editor);
      const marker = editor.locator('.lt-pdf-gutter .lt-pdf-marker-error');
      await expect(marker).toHaveCount(1);
      await expect(editor.locator('.lt-pdf-error-line')).toHaveText(ERROR_LINE);
      // The gutter is left of the line numbers.
      await expect(editor.locator('.cm-gutters > .cm-gutter').first()).toHaveClass(/lt-pdf-gutter/);

      // The message shows on hovering the marker, and goes when the pointer moves to the text; the text
      // itself shows nothing (DESIGN §2.6).
      const messages = editor.locator('.cm-tooltip.lt-pdf-diagnostics');
      await marker.hover();
      await expect(messages).toContainText('Undefined control sequence.');
      await editor.locator('.lt-pdf-error-line').hover();
      await expect(messages).toHaveCount(0);
      await page.waitForTimeout(500);
      await expect(messages).toHaveCount(0);
    } finally {
      await ctx.close();
    }
  });

  test('Mod-Enter in the editor compiles instead of inserting a line', async ({ browser }) => {
    const main = paper();
    const project = await seed(browser, main, { fastPass: false });
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      const editor = page.getByTestId(T.editor);
      await expect(editor.locator('.cm-line')).toHaveCount(main.split('\n').length);
      await typeAt(page, 5, '');
      await page.keyboard.press('ControlOrMeta+Enter');
      await nextBuild(page, null);
      await expect(editor.locator('.cm-line')).toHaveCount(main.split('\n').length);
    } finally {
      await ctx.close();
    }
  });

  test('Mod-Enter compiles from the editor\'s first frame: the shortcut is there before the text is editable', async ({ browser }) => {
    const main = paper();
    const project = await seed(browser, main, { fastPass: false });
    const { ctx, page } = await open(browser, 'alice', project, pressModEnterEveryFrame);
    try {
      await expect.poll(() => page.evaluate(() => (window as unknown as { __ltPresses: Press[] }).__ltPresses.filter(p => p.editable).length), { timeout: 20_000 }).toBe(5);
      const presses = await page.evaluate(() => (window as unknown as { __ltPresses: Press[] }).__ltPresses);
      expect(presses.filter(p => p.after !== p.before)).toEqual([]);   // no press inserted a line
      await expect(page.getByTestId(T.editor).locator('.cm-line')).toHaveCount(main.split('\n').length);
      // They compiled instead (auto compile is off, so nothing else did). The server is asked rather than the
      // page: the first presses come before the page's event stream is open, and a build announced before
      // that reaches the page only on its next refetch (WP9.md "集成者要检查的" 9).
      await expect.poll(async () => (await builds(page, project.id)).length, { timeout: 20_000 }).toBeGreaterThan(0);
    } finally {
      await ctx.close();
    }
  });

  test('double-clicking the PDF opens the source of that place', async ({ browser }) => {
    const main = paper({ sections: 3 });
    // One full build per compile: a preview replaced by its full build would swap the pages under the click.
    const project = await seed(browser, main, { fastPass: false });
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      await page.getByTestId(T.compile).click();
      await nextBuild(page, null);
      // Page 2 is section 2; its heading is set right under the first line of the page.
      const page2 = viewer(page).locator('.page[data-page-number="2"]');
      await page2.scrollIntoViewIfNeeded();
      await page2.locator('.textLayer span', { hasText: 'Part 2' }).first().dblclick();
      const lines = main.split('\n');
      const from = lines.indexOf('\\section{Part 2}');
      const to = lines.indexOf('\\section{Part 3}');
      await expect.poll(async () => lines.indexOf((await page.getByTestId(T.editor).locator('.cm-activeLine').textContent()) ?? ''))
        .toBeGreaterThanOrEqual(from);
      const at = lines.indexOf((await page.getByTestId(T.editor).locator('.cm-activeLine').textContent()) ?? '');
      expect(at).toBeLessThan(to);
    } finally {
      await ctx.close();
    }
  });

  test('the forward SyncTeX capsule flashes the cursor line in the PDF', async ({ browser }) => {
    const project = await seed(browser, paper({ sections: 2 }), { fastPass: false });   // as above
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      await page.getByTestId(T.compile).click();
      await nextBuild(page, null);
      await typeAt(page, 7, '');   // the cursor into section 2
      await page.getByTestId(T.synctexForward).click();
      await expect(viewer(page).locator('.lt-pdf-highlight')).toHaveCount(1);
    } finally {
      await ctx.close();
    }
  });

  test('a second person gets the same build pushed to them: one compile for both', async ({ browser }) => {
    const project = await seed(browser, paper(), { fastPass: false });   // one full build per compile
    const alice = await open(browser, 'alice', project);
    const bob = await open(browser, 'bob', project);
    try {
      await alice.page.getByTestId(T.compile).click();
      const id = await nextBuild(alice.page, null);
      expect(await nextBuild(bob.page, null)).toBe(id);
      // Bob's status names who triggered it.
      await expect(bob.page.getByTestId(T.compileStatus)).toBeVisible();
      expect((await builds(bob.page, project.id)).map(b => b.buildId)).toEqual([id]);
    } finally {
      await alice.ctx.close();
      await bob.ctx.close();
    }
  });

  test('setting a quick-preview range shows the banner to the other person', async ({ browser }) => {
    const main = paper({ body: ['\\include{ch1}', '\\include{ch2}', '\\include{ch3}'] });
    const project = await seed(browser, main, {}, { 'ch1.tex': 'One.', 'ch2.tex': 'Two.', 'ch3.tex': 'Three.' });
    const alice = await open(browser, 'alice', project);
    const bob = await open(browser, 'bob', project);
    try {
      await expect(bob.page.getByTestId(T.includeOnlyBanner)).toHaveCount(0);
      await alice.page.getByTestId(T.compileMenu).click();
      await alice.page.getByRole('menuitemcheckbox', { name: '快速预览范围…' }).click();
      const dialog = alice.page.getByRole('dialog', { name: '快速预览只编这些章节' });
      await dialog.getByRole('checkbox', { name: 'ch2' }).check();
      await dialog.getByRole('button', { name: '保存' }).click();
      await expect(bob.page.getByTestId(T.includeOnlyBanner)).toContainText('快速预览只含 ch2 · Alice设置');
      await expect(alice.page.getByTestId(T.includeOnlyBanner)).toContainText('快速预览只含 ch2');
    } finally {
      await alice.ctx.close();
      await bob.ctx.close();
    }
  });

  test('three builds in a row: each replaces the last, the shared PDF.js worker survives', async ({ browser }) => {
    const project = await seed(browser, paper({ sections: 2 }), { fastPass: false });
    const { ctx, page } = await open(browser, 'alice', project);
    const problems: string[] = [];
    page.on('pageerror', e => problems.push(e.message));
    page.on('console', m => {
      if (m.type() === 'error' || /worker is being destroyed/.test(m.text())) problems.push(m.text());
    });
    try {
      let shown: string | null = null;
      const pages = new Set<string>();
      for (let i = 1; i <= 3; i++) {
        if (i > 1) await typeAt(page, 4, ` edit ${i}`);   // line 4 is "Text of part 1."
        await page.getByTestId(T.compile).click();
        shown = await nextBuild(page, shown);
        // Page 1 of each build differs: the fake engine's stamp carries the content digest, a real engine
        // typesets the edit.
        const first = pdfText(page).first();
        if (ENGINE === 'fake') await expect(first).toContainText('labtex-fake');
        else await expect(first).toContainText(i > 1 ? `edit ${i}` : 'Text of part 1.');
        pages.add((await first.textContent()) ?? '');
        await expect(viewer(page).locator('canvas').first()).toBeVisible();
      }
      expect(pages.size).toBe(3);
      expect(problems.filter(p => /PDFWorker|worker is being destroyed/.test(p))).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  test('a build without errors or warnings does not fetch log.json', async ({ browser }) => {
    const project = await seed(browser, paper());
    const { ctx, page } = await open(browser, 'alice', project);
    const logRequests: string[] = [];
    page.on('request', r => {
      if (r.url().includes('/files/log.json')) logRequests.push(r.url());
    });
    try {
      await page.getByTestId(T.compile).click();
      await nextBuild(page, null);
      await page.waitForTimeout(1500);   // the full build of the chain arrives too
      expect(logRequests).toEqual([]);
      // Opening the panel does fetch it, as a summary.
      await page.getByRole('button', { name: /^日志和输出文件/ }).click();
      await expect.poll(() => logRequests.length).toBeGreaterThan(0);
      expect(logRequests.every(u => u.includes('view=summary'))).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  test('a real engine typesets the paper itself @tectonic @texlive', async ({ browser }) => {
    test.skip(ENGINE === 'fake', 'needs LABTEX_E2E_RUNNER=tectonic or texlive');
    test.setTimeout(180_000);
    const project = await seed(browser, `\\documentclass{article}\n\\begin{document}\nHello from ${ENGINE}.\n\\end{document}\n`);
    const { ctx, page } = await open(browser, 'alice', project);
    try {
      await page.getByTestId(T.compile).click();
      await nextBuild(page, null, 150_000);
      await expect(pdfText(page).first()).toContainText(`Hello from ${ENGINE}.`);
    } finally {
      await ctx.close();
    }
  });
});
