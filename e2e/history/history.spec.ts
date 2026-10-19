// History e2e (ARCH §9.6 history/*, WP6): edit → manual snapshot → diff → restore, with a second person's
// editor following the restore live; labels and the zip download of a version.
//
// @integration: needs the editor page (WP3 layout, WP7 editor, WP3 CollabSession) next to WP6's history page,
// so it runs from integration on (§11.0). The paper is seeded straight into the database (harness/data.ts).

import { expect, test, type Page } from '@playwright/test';
import type { CommitView } from '@labtex/shared';
import { T } from '../../packages/web/src/app/testids.ts';
import { api, seedProject } from '../harness/data.ts';
import { storageStatePath } from '../harness/env.ts';

const ORIGINAL = '\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nThe original sentence.\n\\end{document}\n';
const TYPED = ' Typed after the first version.';
const WIDE = { viewport: { width: 1440, height: 900 } };

/** The text of the editor on the paper page (CodeMirror lines, joined). */
function editorText(page: Page): Promise<string> {
  return page.getByTestId(T.editor).locator('.cm-content').evaluate(el =>
    [...el.querySelectorAll('.cm-line')].map(l => l.textContent ?? '').join('\n'));
}

async function openEditor(page: Page, projectId: number): Promise<void> {
  await page.goto(`/p/${projectId}`);
  await expect(page.getByTestId(T.editor).locator('.cm-line', { hasText: 'The original sentence.' })).toBeVisible({ timeout: 20_000 });
}

test('edit → snapshot → diff → restore; both editors return to the old text @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const project = await seedProject({ owner: 'alice', editors: ['bob'], name: 'History e2e', files: { 'main.tex': ORIGINAL } });
  const [ctxA, ctxB] = await Promise.all([
    browser.newContext({ ...WIDE, storageState: storageStatePath('alice') }),
    browser.newContext({ ...WIDE, storageState: storageStatePath('bob') }),
  ]);
  try {
    const [alice, bob] = await Promise.all([ctxA.newPage(), ctxB.newPage()]);

    // The version to come back to (WP3 takes an 'import' snapshot for papers made through the UI; this one is seeded).
    const { commit: v1 } = await api<{ commit: CommitView | null }>(alice.request, 'POST', `/api/projects/${project.id}/history/snapshot`, { label: 'v1' });
    expect(v1).not.toBeNull();

    await Promise.all([openEditor(alice, project.id), openEditor(bob, project.id)]);

    // Alice types; Bob seeing it means the server has it too.
    await alice.getByTestId(T.editor).locator('.cm-line', { hasText: 'The original sentence.' }).click();
    await alice.keyboard.press('End');
    await alice.keyboard.type(TYPED);
    await expect.poll(() => editorText(bob), { timeout: 10_000 }).toContain(TYPED.trim());

    // History: "有未快照的改动 [比较]" takes a manual snapshot and compares it with v1.
    await alice.goto(`/p/${project.id}/history`);
    await expect(alice.getByTestId(T.history)).toBeVisible();
    await alice.getByTestId(T.saveVersion).click();
    const diff = alice.locator('.lt-history-diff .cm-editor');
    await expect(diff).toContainText(TYPED.trim(), { timeout: 10_000 });
    await expect(alice.locator('.lt-history-diff .cm-deletedChunk')).toContainText('The original sentence.');
    const list = await api<{ commits: CommitView[] }>(alice.request, 'GET', `/api/projects/${project.id}/history`);
    expect(list.commits.map(c => c.trigger)).toEqual(['manual', 'manual']);
    expect(list.commits[0]!.authorId).not.toBeNull();
    await expect(alice).toHaveURL(new RegExp(`/history/${list.commits[0]!.sha}$`));

    // Restore v1: confirm dialog, whole paper.
    await alice.getByTestId(T.commit(v1!.sha)).click();
    await alice.getByTestId(T.restore).click();
    const dialog = alice.getByRole('dialog', { name: '恢复到此版本' });
    await expect(dialog).toContainText('现在的内容不会丢，仍然在历史里');
    await dialog.getByRole('button', { name: '恢复' }).click();
    await expect(dialog).toBeHidden();

    // Bob's open editor follows at once; Alice finds the old text back in hers.
    await expect.poll(() => editorText(bob), { timeout: 10_000 }).not.toContain(TYPED.trim());
    expect(await editorText(bob)).toContain('The original sentence.');
    await openEditor(alice, project.id);
    expect(await editorText(alice)).not.toContain(TYPED.trim());

    // Nothing was lost: pre-restore holds the typed text, restore is the newest entry.
    const after = await api<{ commits: CommitView[] }>(alice.request, 'GET', `/api/projects/${project.id}/history`);
    expect(after.commits.map(c => c.trigger).slice(0, 2)).toEqual(['restore', 'manual']);
    expect(after.commits[0]!.label).toBe(`Restore ${v1!.sha.slice(0, 7)}`);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

test('label a version and download it as a zip @integration', async ({ browser }) => {
  test.setTimeout(60_000);
  const project = await seedProject({ owner: 'alice', name: 'History zip', files: { 'main.tex': ORIGINAL, 'refs.bib': '@book{x, title={X}}\n' } });
  const ctx = await browser.newContext({ ...WIDE, storageState: storageStatePath('alice') });
  try {
    const page = await ctx.newPage();
    const { commit } = await api<{ commit: CommitView | null }>(page.request, 'POST', `/api/projects/${project.id}/history/snapshot`, {});
    const sha = commit!.sha;

    await page.goto(`/p/${project.id}/history/${sha}`);
    const entry = page.getByTestId(T.commit(sha));
    await expect(entry).toHaveAttribute('aria-selected', 'true');

    await page.getByRole('button', { name: '打标签' }).click();
    const dialog = page.getByRole('dialog', { name: '打标签' });
    await dialog.getByPlaceholder('例如：投稿版').fill('投稿版');
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(entry).toContainText('投稿版');

    await page.getByRole('button', { name: '更多' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: '下载这个版本的 zip' }).click();
    expect((await download).suggestedFilename()).toBe(`History zip-${sha.slice(0, 7)}.zip`);
  } finally {
    await ctx.close();
  }
});
