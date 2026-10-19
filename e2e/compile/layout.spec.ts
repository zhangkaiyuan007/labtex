// The PDF pane's chrome at common widths (final review, web-workspace):
//   1. The PDF toolbar never draws one control over another: at 1440 and 1366 with the discussion column open
//      (pane ≈ 400 / 360 px) and on a 390 px phone, page and zoom fold into ⋯ before the groups meet.
//   2. With the log panel open at 1440 (the discussion folded by default), the first entry's ⌖ 跳到代码 is
//      clickable — the folded-discussion button is not over it — the SyncTeX capsule is not over the log text,
//      and a click on the entry's location line jumps too.
//
// @integration: the paper page (WP3), PDF pane (WP9), editor (WP7), fake compile runner.

import { expect, test, type Browser, type Page } from '@playwright/test';
import { T } from '../../packages/web/src/app/testids.ts';
import { api, seedProject } from '../harness/data.ts';
import { e2eEngine, storageStatePath } from '../harness/env.ts';

const ERROR_LINE = 'Text of part 1, then \\nosuchmacro.';
const ERROR_PAPER = ['%!fake outcome=errors', '%!fake error=6:Undefined control sequence.', '\\documentclass{article}', '\\begin{document}', '\\section{Part 1}', ERROR_LINE, '\\clearpage', '\\end{document}'].join('\n');
const PAPER = ['\\documentclass{article}', '\\begin{document}', '\\section{Part 1}', 'Text of part 1.', '\\end{document}'].join('\n');

async function seed(browser: Browser, main: string) {
  const project = await seedProject({ owner: 'alice', name: 'PDF chrome e2e', files: { 'main.tex': main } });
  const ctx = await browser.newContext({ storageState: storageStatePath('alice') });
  try {
    await api(ctx.request, 'PATCH', `/api/projects/${project.id}`, { autoCompile: false });
  } finally {
    await ctx.close();
  }
  return project;
}

/** Pairs of visible toolbar controls whose boxes overlap (top-level controls only: not a badge inside a button). */
function toolbarOverlaps(page: Page): Promise<string[]> {
  return page.locator('.lt-pdf-toolbar').first().evaluate(bar => {
    const all = [...bar.querySelectorAll<HTMLElement>('button, input')];
    const controls = all.filter(el => !all.some(other => other !== el && other.contains(el)))
      .map(el => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ el, r }) => r.width > 0 && r.height > 0 && el.checkVisibility());
    const name = (el: HTMLElement) => el.getAttribute('aria-label') ?? el.textContent?.trim() ?? el.tagName;
    const out: string[] = [];
    for (let i = 0; i < controls.length; i++) {
      for (let j = i + 1; j < controls.length; j++) {
        const a = controls[i]!.r;
        const b = controls[j]!.r;
        if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) out.push(`${name(controls[i]!.el)} × ${name(controls[j]!.el)}`);
      }
    }
    return out;
  });
}

test.describe('PDF pane chrome @integration', () => {
  for (const width of [1440, 1366]) {
    test(`toolbar controls never overlap at ${width} with the discussion column open`, async ({ browser }) => {
      const project = await seed(browser, PAPER);
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, storageState: storageStatePath('alice') });
      try {
        const page = await ctx.newPage();
        await page.goto(`/p/${project.id}`);
        await expect(page.getByTestId(T.compile)).toBeVisible({ timeout: 20_000 });
        await page.getByTestId(T.compile).click();
        await expect(page.getByTestId(T.pdfViewer)).toHaveAttribute('data-build', /.+/, { timeout: 20_000 });
        await page.getByRole('button', { name: '打开讨论栏' }).click();
        await expect(page.locator('.lt-ws-chat')).toBeVisible();
        await expect.poll(() => toolbarOverlaps(page)).toEqual([]);
        // Page and zoom wait behind ⋯ (the pane is narrower than the two groups).
        await expect(page.getByRole('button', { name: '页码与缩放' })).toBeVisible();
        expect(await toolbarOverlaps(page)).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }

  test('toolbar controls never overlap on a 390 px phone', async ({ browser }) => {
    const project = await seed(browser, PAPER);
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, storageState: storageStatePath('alice') });
    try {
      const page = await ctx.newPage();
      await page.goto(`/p/${project.id}`);
      await expect(page.locator('.lt-pdf-toolbar').first()).toBeVisible({ timeout: 20_000 });
      await expect.poll(() => toolbarOverlaps(page)).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  test('log panel at 1440: ⌖ on the first entry is clickable, the capsule is not over the text, the location line jumps', async ({ browser }) => {
    test.skip(e2eEngine() !== 'fake', 'reads the fake engine\'s error line');
    const project = await seed(browser, ERROR_PAPER);
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: storageStatePath('alice') });
    try {
      const page = await ctx.newPage();
      await page.goto(`/p/${project.id}`);
      await expect(page.getByTestId(T.compile)).toBeVisible({ timeout: 20_000 });
      await page.getByTestId(T.compile).click();
      await expect(page.getByTestId(T.compileStatus)).toContainText('个错误', { timeout: 20_000 });
      await page.getByRole('button', { name: /^日志和输出文件/ }).click();
      const first = page.getByTestId(T.logEntry(0));
      await expect(first).toContainText('Undefined control sequence');
      // The discussion is folded by default at 1440; its button does not cover the entry's controls now.
      await expect(page.getByRole('button', { name: '展开讨论' })).toBeHidden();
      await expect(page.locator('.lt-pdf-synctex')).toHaveCount(0);
      const jump = first.getByRole('button', { name: '跳到代码' });
      const hit = await jump.evaluate(el => {
        const r = el.getBoundingClientRect();
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !!at && (at === el || el.contains(at));
      });
      expect(hit).toBe(true);
      await jump.click();
      await expect(page.getByTestId(T.editor).locator('.cm-activeLine')).toHaveText(ERROR_LINE);

      // The location line jumps as well (as in Overleaf): first move the cursor away.
      await page.getByTestId(T.editor).locator('.cm-line', { hasText: '\\documentclass' }).click();
      await first.locator('.lt-pdf-log-location').click();
      await expect(page.getByTestId(T.editor).locator('.cm-activeLine')).toHaveText(ERROR_LINE);
      // Back to the PDF: the folded-discussion button and the capsule return.
      await page.getByRole('button', { name: '返回 PDF' }).click();
      await expect(page.getByRole('button', { name: '展开讨论' })).toBeVisible();
    } finally {
      await ctx.close();
    }
  });
});
