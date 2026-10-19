// WP3 browser e2e (ARCH §9.6 projects/*): the file tree — new file, rename, upload an image — and presence
// in it: Bob opens a file and his avatar appears on that row of Alice's tree.
//
// @integration: the workspace needs the other packages' panels (WP7 editor, WP9 PDF, WP2 discussion column)
// and WP1's session, so it runs from the integration phase on (§11.0). The paper is seeded (harness/data.ts).

import { expect, test, type Page } from '@playwright/test';
import type { ProjectDetail } from '@labtex/shared';
import { T } from '../../packages/web/src/app/testids.ts';
import { api, seedProject } from '../harness/data.ts';
import { seededUsers, storageStatePath } from '../harness/env.ts';

const WIDE = { viewport: { width: 1600, height: 1000 } };
const MAIN = '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n';

/** A 1×1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function openPaper(page: Page, projectId: number): Promise<void> {
  await page.goto(`/p/${projectId}`);
  await expect(page.getByTestId(T.fileItem('main.tex'))).toBeVisible({ timeout: 20_000 });
}

test('file tree: new file, rename, upload an image @integration', async ({ browser }) => {
  const project = await seedProject({ owner: 'alice', name: 'Files e2e', files: { 'main.tex': MAIN, 'sections/intro.tex': 'Intro.\n' } });
  const ctx = await browser.newContext({ ...WIDE, storageState: storageStatePath('alice') });
  try {
    const page = await ctx.newPage();
    await openPaper(page, project.id);

    // New file next to the selection (main.tex at the top level).
    await page.getByTestId(T.fileItem('main.tex')).click();
    await page.getByRole('button', { name: '新建文件', exact: true }).click();
    const name = page.getByRole('textbox', { name: /新文件的名字/ });
    await name.fill('method.tex');
    await name.press('Enter');
    await expect(page.getByTestId(T.fileItem('method.tex'))).toBeVisible();

    // Rename with F2.
    await page.getByTestId(T.fileItem('method.tex')).click();
    await page.getByTestId(T.fileItem('method.tex')).press('F2');
    const rename = page.getByRole('textbox', { name: '重命名 method.tex' });
    await rename.fill('methods.tex');
    await rename.press('Enter');
    await expect(page.getByTestId(T.fileItem('methods.tex'))).toBeVisible();
    await expect(page.getByTestId(T.fileItem('method.tex'))).toHaveCount(0);

    // Upload an image (the hidden picker behind [上传]).
    await page.getByTestId('file-upload-input').setInputFiles({ name: 'fig.png', mimeType: 'image/png', buffer: PNG });
    await expect(page.getByTestId(T.fileItem('fig.png'))).toBeVisible();

    const { project: after } = await api<{ project: ProjectDetail }>(page.request, 'GET', `/api/projects/${project.id}`);
    expect(after.files.map(f => [f.path, f.kind])).toEqual(expect.arrayContaining([['methods.tex', 'text'], ['fig.png', 'binary']]));
    const raw = await page.request.get(`/api/files/${after.files.find(f => f.path === 'fig.png')!.id}/raw`);
    expect(raw.headers()['content-type']).toBe('image/png');
    expect(Buffer.from(await raw.body()).equals(PNG)).toBe(true);
  } finally {
    await ctx.close();
  }
});

test("Bob's avatar appears on the file he opened in Alice's tree @integration", async ({ browser }) => {
  const project = await seedProject({ owner: 'alice', editors: ['bob'], name: 'Presence e2e', files: { 'main.tex': MAIN, 'sections/intro.tex': 'Intro.\n' } });
  const bobId = seededUsers().bob.id;
  const [ctxA, ctxB] = await Promise.all([
    browser.newContext({ ...WIDE, storageState: storageStatePath('alice') }),
    browser.newContext({ ...WIDE, storageState: storageStatePath('bob') }),
  ]);
  try {
    const [alice, bob] = await Promise.all([ctxA.newPage(), ctxB.newPage()]);
    await Promise.all([openPaper(alice, project.id), openPaper(bob, project.id)]);
    // Folders start open; a click on one folds it, so only click when an earlier visit left it folded.
    if (!(await bob.getByTestId(T.fileItem('sections/intro.tex')).isVisible())) await bob.getByTestId(T.fileItem('sections')).click();
    await bob.getByTestId(T.fileItem('sections/intro.tex')).click();
    await expect(bob.getByTestId(T.editor).locator('.cm-line', { hasText: 'Intro.' })).toBeVisible({ timeout: 15_000 });

    await expect(alice.getByTestId(T.fileAvatar('sections/intro.tex', bobId))).toBeVisible({ timeout: 10_000 });
    // In the top bar too, with the connection quality to its left.
    await expect(alice.getByTestId(T.presenceAvatar(bobId))).toBeVisible();
    await expect(alice.getByRole('img', { name: /延迟 \d+ ms|正在测量延迟/ })).toBeVisible();

    // Bob leaves the paper: his avatar goes.
    await bob.goto('/projects');
    await expect(alice.getByTestId(T.fileAvatar('sections/intro.tex', bobId))).toHaveCount(0, { timeout: 40_000 });
  } finally {
    await Promise.all([ctxA.close(), ctxB.close()]);
  }
});
