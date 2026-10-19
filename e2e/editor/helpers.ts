// Helpers of the editor e2e specs (WP7, ARCH §9.6 editor/*): open a seeded paper as one of the seeded users,
// read and type in the CodeMirror editor of the paper page.

import { expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { userHex, type ColorIndex } from '@labtex/shared';
import { T } from '../../packages/web/src/app/testids.ts';
import { BASE_URL, storageStatePath, type SeedName } from '../harness/env.ts';

/** Wide enough for the whole workspace: rail panel (file tree + outline), editor, PDF and discussion. */
export const WIDE = { viewport: { width: 1600, height: 1000 } } as const;

export interface Person { name: SeedName; ctx: BrowserContext; page: Page }

/**
 * A browser context signed in as `name` (global setup's storageState), with one page. The base URL is given
 * explicitly so that a browser the spec launched itself (latency.spec.ts) works like the `browser` fixture.
 */
export async function signIn(browser: Browser, name: SeedName): Promise<Person> {
  const ctx = await browser.newContext({ ...WIDE, baseURL: BASE_URL, storageState: storageStatePath(name) });
  return { name, ctx, page: await ctx.newPage() };
}

export async function closeAll(people: readonly Person[]): Promise<void> {
  await Promise.all(people.map(p => p.ctx.close()));
}

/**
 * The editor (CodeMirror's host element: content, gutters and the remote cursor layers). Only the element that
 * directly hosts `.cm-editor` counts: react-resizable-panels gives WP3's `<Panel id="editor">` a
 * `data-testid="editor"` of its own (the panel id), which also contains the editor.
 */
export const editor = (page: Page): Locator => page.locator(`[data-testid="${T.editor}"]:has(> .cm-editor)`);

/** The editor's content element. */
export const content = (page: Page): Locator => editor(page).locator('.cm-content');

/** The remote caret of the person called `name` (DESIGN §2.4: the element carries the name tag). */
export const remoteCaret = (page: Page, name: string): Locator => editor(page).locator('.cm-ySelectionCaret', { hasText: name });

/** The editor line containing `text`. */
export const line = (page: Page, text: string): Locator => content(page).locator('.cm-line', { hasText: text });

/** Opens `/p/:id` (with an optional query) and waits until the editor shows a line containing `text`. */
export async function openPaper(page: Page, projectId: number, text: string, query = ''): Promise<void> {
  await page.goto(`/p/${projectId}${query}`);
  await expect(line(page, text)).toBeVisible({ timeout: 20_000 });
}

/** The editor's text, line by line, without remote cursor widgets and name tags. */
export function editorText(page: Page): Promise<string> {
  return content(page).evaluate(el => [...el.querySelectorAll('.cm-line')].map(l => l.textContent ?? '').join('\n'));
}

/** Puts the cursor at the end of the line containing `text` (a click, as a person would, then End). */
export async function cursorToEndOf(page: Page, text: string): Promise<void> {
  await line(page, text).click();
  await page.keyboard.press('End');
}

/** `rgb(r, g, b)` of a user colour in a theme, as getComputedStyle reports it (DESIGN §3.4, shared userHex). */
export function userRgb(colorIndex: ColorIndex, theme: 'light' | 'dark'): string {
  const hex = userHex(colorIndex, theme).replace('#', '');
  const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
}

/** Forces a theme the way the session gate does from EditorPrefs.theme (`<html data-theme>`). */
export async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate(t => {
    document.documentElement.dataset.theme = t;
  }, theme);
}
