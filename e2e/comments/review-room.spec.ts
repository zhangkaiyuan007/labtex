// Room for the review column (final review, web-workspace):
//   1. 1440×900 with the discussion column open: adding a comment opens the 230 px review column inside the
//      editor; the workspace folds the file panel and then the discussion column while it is open, so the
//      text keeps at least MIN_REVIEW_TEXT_PX (400) — and both come back when the column closes. From 1600 up
//      only the file panel folds: the discussion stays.
//   2. Opening or closing the column re-wraps soft-wrapped lines; CodeMirror's height map follows, so the
//      line numbers stay level with their lines (and clicks land on the line under the pointer).
//
// @integration: the paper page (WP3 layout), editor (WP7) and comments (WP8) together.

import { expect, test, type Page } from '@playwright/test';
import { T } from '../../packages/web/src/app/testids.ts';
import { seedProject } from '../harness/data.ts';
import { storageStatePath } from '../harness/env.ts';

const MIN_TEXT = 400;   // MIN_REVIEW_TEXT_PX (projects/workspace/ProjectPage.tsx)
const LONG = 'This sentence is long enough to wrap onto several lines once the review column takes its two hundred and thirty pixels away from the text, and it keeps going a while.';
const TEXT = ['\\documentclass{article}', '\\begin{document}', '\\section{Related work}', 'Prior work on retrieval focuses on single-hop settings.', LONG, 'After the long line.', 'Another line.', 'Last line.', '\\end{document}', ''].join('\n');

const cmContent = (page: Page) => page.getByTestId(T.editor).locator('.cm-content');
const textWidth = (page: Page) => cmContent(page).evaluate(el => el.getBoundingClientRect().width);

async function selectText(page: Page, needle: string): Promise<void> {
  const box = await cmContent(page).evaluate((content, text) => {
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const at = n.textContent!.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(n, at);
      range.setEnd(n, at + text.length);
      const r = range.getBoundingClientRect();
      return { left: r.left, right: r.right, y: r.top + r.height / 2 };
    }
    throw new Error(`"${text}" is not in the editor`);
  }, needle);
  await page.mouse.move(box.left + 1, box.y);
  await page.mouse.down();
  await page.mouse.move(box.right - 1, box.y, { steps: 5 });
  await page.mouse.up();
}

/** For every visible line number: its gutter element's top and the top of the line it numbers. */
function gutterVsLines(page: Page): Promise<Array<{ n: number; gutter: number; line: number }>> {
  return page.locator(`[data-testid="${T.editor}"]:has(> .cm-editor)`).evaluate(editor => {
    const lines = [...editor.querySelectorAll<HTMLElement>('.cm-content > .cm-line')];
    // (CodeMirror keeps a hidden spacer element in the gutter, sized for the widest number.)
    const numbers = [...editor.querySelectorAll<HTMLElement>('.cm-lineNumbers .cm-gutterElement')]
      .filter(el => /^\d+$/.test(el.textContent ?? '') && getComputedStyle(el).visibility !== 'hidden');
    return numbers.map(el => {
      const n = Number(el.textContent);
      return { n, gutter: Math.round(el.getBoundingClientRect().top), line: Math.round(lines[n - 1]?.getBoundingClientRect().top ?? -1) };
    });
  });
}

test('commenting at 1440 with the discussion open folds the file panel and the discussion, and brings them back @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const project = await seedProject({ owner: 'alice', name: 'Review room', files: { 'main.tex': TEXT } });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: storageStatePath('alice') });
  try {
    const page = await ctx.newPage();
    await page.goto(`/p/${project.id}`);
    await expect(cmContent(page).locator('.cm-line', { hasText: 'Prior work' })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: '展开讨论' }).click();
    await expect(page.locator('.lt-ws-chat')).toBeVisible();
    await expect(page.locator('.lt-ws-railpanel')).toBeVisible();

    await selectText(page, 'retrieval');
    await page.getByTestId(T.addComment).click();
    await expect(page.getByTestId(T.reviewPanel)).toBeVisible();
    await expect.poll(() => textWidth(page), { timeout: 5_000 }).toBeGreaterThanOrEqual(MIN_TEXT);
    await expect(page.locator('.lt-ws-railpanel')).toHaveCount(0);
    await expect(page.locator('.lt-ws-chat')).toHaveCount(0);
    // The folded discussion is one click away, as always.
    await expect(page.getByRole('button', { name: '打开讨论栏' })).toBeVisible();

    // The review column closes (Esc drops the draft, and a file without comments shows no empty column):
    // everything comes back.
    await page.keyboard.press('Escape');
    await expect(page.locator('.lt-review-host')).not.toHaveAttribute('data-state', 'open');
    await expect(page.locator('.lt-ws-railpanel')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('.lt-ws-chat')).toBeVisible();
  } finally {
    await ctx.close();
  }
});

test('at 1600 commenting folds only the file panel: the discussion column stays @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const project = await seedProject({ owner: 'alice', name: 'Review room 1600', files: { 'main.tex': TEXT } });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, storageState: storageStatePath('alice') });
  try {
    const page = await ctx.newPage();
    await page.goto(`/p/${project.id}`);
    await expect(cmContent(page).locator('.cm-line', { hasText: 'Prior work' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.lt-ws-chat')).toBeVisible();
    await selectText(page, 'retrieval');
    await page.getByTestId(T.addComment).click();
    await expect(page.getByTestId(T.reviewPanel)).toBeVisible();
    await expect(page.locator('.lt-ws-railpanel')).toHaveCount(0);
    await expect.poll(() => textWidth(page), { timeout: 5_000 }).toBeGreaterThanOrEqual(280);
    await expect(page.locator('.lt-ws-chat')).toBeVisible();
    // Opening the file panel again by hand sticks while the column is open.
    await page.getByRole('tab', { name: '文件' }).click();
    await expect(page.locator('.lt-ws-railpanel')).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.locator('.lt-ws-railpanel')).toBeVisible();
  } finally {
    await ctx.close();
  }
});

test('opening and closing the review column keeps the line numbers level with their re-wrapped lines @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const project = await seedProject({ owner: 'alice', name: 'Review gutter', files: { 'main.tex': TEXT } });
  // Wide enough that the open column leaves the text MIN_TEXT: nothing is folded, so the scroller keeps its
  // width and only the column's own toggle changes the wrapping (the case CodeMirror does not notice).
  const ctx = await browser.newContext({ viewport: { width: 2560, height: 1200 }, storageState: storageStatePath('alice') });
  try {
    const page = await ctx.newPage();
    await page.goto(`/p/${project.id}`);
    await expect(cmContent(page).locator('.cm-line', { hasText: 'After the long line.' })).toBeVisible({ timeout: 20_000 });
    const scroller = () => page.locator('.cm-scroller').evaluate(el => el.clientWidth);
    const scrollerWidth = await scroller();
    await cmContent(page).locator('.cm-line', { hasText: 'Another line.' }).click();
    const level = async () => (await gutterVsLines(page)).filter(r => r.gutter !== r.line);
    expect(await level()).toEqual([]);
    for (const step of ['open', 'closed', 'open', 'closed']) {
      await page.keyboard.press('Control+j');
      await expect(page.locator('.lt-review-host')).toHaveAttribute('data-state', step === 'open' ? 'open' : 'hidden');
      // The wrapped line changed height; the numbers below it follow without any further input.
      await expect.poll(level, { timeout: 2_000 }).toEqual([]);
      expect(await scroller()).toBe(scrollerWidth);
    }
    // A click lands on the line under the pointer.
    await cmContent(page).locator('.cm-line', { hasText: 'Last line.' }).click();
    await expect(page.getByTestId(T.editor).locator('.cm-activeLine')).toHaveText('Last line.');
  } finally {
    await ctx.close();
  }
});
