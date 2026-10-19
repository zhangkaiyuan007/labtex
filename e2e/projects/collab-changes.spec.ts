// What a collaborator's change does to the file I am typing in (final review, web-workspace):
//   1. Alice deletes the file Bob is in: Bob's editor does not jump to main.tex with the focus kept (his next
//      keystrokes would land on line 1 of main.tex, for everyone); it says who deleted the file.
//   2. Alice makes Bob a viewer, or archives the paper, while Bob types: his editor turns read-only in place
//      (with the reason in the tab row), what he types after that goes nowhere, and nothing he typed shows up
//      on the server when he is made editor again.
//   3. Bob types offline while Alice makes him a viewer: when he is back, the refused text is withdrawn (with
//      an offer to copy it), not kept in his local copy to be merged the day his role comes back.
//
// @integration: the paper page with the real CollabSession (WP3), editor (WP7) and members API (WP3/WP1).

import { expect, test, type Page } from '@playwright/test';
import { T } from '../../packages/web/src/app/testids.ts';
import { closeAll, content, cursorToEndOf, editorText, line, openPaper, signIn } from '../editor/helpers.ts';
import { api, seedProject } from '../harness/data.ts';
import { seededUsers } from '../harness/env.ts';

const MAIN = ['\\documentclass{article}', '\\begin{document}', '\\input{chapter}', '\\end{document}', ''].join('\n');
const CHAPTER = ['\\section{Chapter}', 'Chapter line one.', 'Chapter line two.', ''].join('\n');

async function raw(page: Page, fileId: number): Promise<string> {
  return (await page.request.get(`/api/files/${fileId}/raw`)).text();
}

/** Types `text` at the end of the line holding `at`; true when the editor took it (false: read-only). */
async function typeAt(page: Page, at: string, text: string): Promise<boolean> {
  await cursorToEndOf(page, at);
  await page.keyboard.type(text);
  return (await editorText(page)).includes(text);
}

test('a file deleted by someone else while I type in it: no jump to main.tex, a notice who deleted it @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const project = await seedProject({ owner: 'alice', editors: ['bob'], name: 'Deleted while open', files: { 'main.tex': MAIN, 'chapter.tex': CHAPTER } });
  const mainId = project.files.find(f => f.path === 'main.tex')!.id;
  const chapterId = project.files.find(f => f.path === 'chapter.tex')!.id;
  const alice = await signIn(browser, 'alice');
  const bob = await signIn(browser, 'bob');
  try {
    await openPaper(bob.page, project.id, 'Chapter line two.', `?file=${chapterId}&line=3`);
    await cursorToEndOf(bob.page, 'Chapter line two.');
    await expect(content(bob.page)).toBeFocused();

    await api(alice.page.request, 'DELETE', `/api/files/${chapterId}`);
    const notice = bob.page.getByTestId('editor-gone');
    await expect(notice).toContainText('chapter.tex 已被 Alice 删除', { timeout: 10_000 });
    await expect(bob.page.getByRole('button', { name: '打开 main.tex' })).toBeVisible();
    // The editor gave up the focus: keys typed now reach no file.
    expect(await bob.page.evaluate(() => document.activeElement?.classList.contains('cm-content') ?? false)).toBe(false);
    await bob.page.keyboard.type('ZZZ');
    await bob.page.waitForTimeout(1000);
    expect(await raw(alice.page, mainId)).toBe(MAIN);
    // Opening main.tex is a choice, and then it is untouched.
    await bob.page.getByRole('button', { name: '打开 main.tex' }).click();
    await expect(line(bob.page, '\\input{chapter}')).toBeVisible();
    expect(await editorText(bob.page)).not.toContain('ZZZ');
  } finally {
    await closeAll([alice, bob]);
  }
});

test('downgraded to viewer, or the paper archived, while typing: read-only in place, nothing merged later @integration', async ({ browser }) => {
  test.setTimeout(120_000);
  const project = await seedProject({ owner: 'alice', editors: ['bob'], name: 'Role change while open', files: { 'main.tex': CHAPTER } });
  const fileId = project.files[0]!.id;
  const bobId = seededUsers().bob.id;
  const alice = await signIn(browser, 'alice');
  const bob = await signIn(browser, 'bob');
  try {
    await openPaper(bob.page, project.id, 'Chapter line one.');
    await cursorToEndOf(bob.page, 'Chapter line one.');
    await bob.page.keyboard.type(' typed-as-editor');
    await expect.poll(() => raw(alice.page, fileId), { timeout: 10_000 }).toContain('typed-as-editor');

    // Viewer: read-only at once (the SSE refetch), before the socket reconnects with the new scope.
    await api(alice.page.request, 'PUT', `/api/projects/${project.id}/members/${bobId}`, { role: 'viewer' });
    await expect(bob.page.getByTestId('editor-readonly')).toHaveText('只读 · 你是查看者', { timeout: 10_000 });
    expect(await typeAt(bob.page, 'Chapter line two.', ' XDOWN')).toBe(false);
    await expect(bob.page.getByText('这篇论文对你是只读的：你是查看者').first()).toBeVisible();
    // Still read-only well after the reconnect (the scope event, not only the role).
    await bob.page.waitForTimeout(3000);
    expect(await typeAt(bob.page, 'Chapter line two.', ' XLATER')).toBe(false);

    // Editor again: editable in place (the new scope arrives with the reconnect), and nothing stale reaches
    // the server.
    await api(alice.page.request, 'PUT', `/api/projects/${project.id}/members/${bobId}`, { role: 'editor' });
    await expect(bob.page.getByTestId('editor-readonly')).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(() => typeAt(bob.page, 'Chapter line two.', ' y'), { timeout: 15_000, intervals: [500] }).toBe(true);
    await expect.poll(() => raw(alice.page, fileId), { timeout: 10_000 }).toContain('Chapter line two. y');
    const afterRestore = await raw(alice.page, fileId);
    expect(afterRestore).not.toContain('XDOWN');
    expect(afterRestore).not.toContain('XLATER');

    // Archived: read-only for everyone in place, the owner included.
    await openPaper(alice.page, project.id, 'Chapter line one.');
    await api(alice.page.request, 'PATCH', `/api/projects/${project.id}`, { archived: true });
    for (const p of [alice.page, bob.page]) await expect(p.getByTestId('editor-readonly')).toHaveText('只读 · 论文已归档', { timeout: 10_000 });
    expect(await typeAt(bob.page, 'Chapter line one.', ' XARCH')).toBe(false);
    expect(await typeAt(alice.page, 'Chapter line one.', ' XOWNER')).toBe(false);
    await api(alice.page.request, 'PATCH', `/api/projects/${project.id}`, { archived: false });
    await expect(bob.page.getByTestId('editor-readonly')).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(() => typeAt(bob.page, 'Chapter line one.', ' z'), { timeout: 15_000, intervals: [500] }).toBe(true);
    await expect.poll(() => raw(alice.page, fileId), { timeout: 10_000 }).toContain(' z');
    const afterUnarchive = await raw(alice.page, fileId);
    expect(afterUnarchive).not.toContain('XARCH');
    expect(afterUnarchive).not.toContain('XOWNER');
  } finally {
    await closeAll([alice, bob]);
  }
});

test('offline edits refused because my role changed meanwhile are withdrawn, not merged later @integration', async ({ browser }) => {
  test.setTimeout(120_000);
  const project = await seedProject({ owner: 'alice', editors: ['bob'], name: 'Offline then viewer', files: { 'main.tex': CHAPTER } });
  const fileId = project.files[0]!.id;
  const bobId = seededUsers().bob.id;
  const alice = await signIn(browser, 'alice');
  const bob = await signIn(browser, 'bob');
  try {
    await openPaper(bob.page, project.id, 'Chapter line one.');
    await cursorToEndOf(bob.page, 'Chapter line one.');
    await bob.ctx.setOffline(true);
    await bob.page.keyboard.type(' OFFLINE-EDIT');
    await expect(bob.page.getByTestId(T.offlineBanner)).toContainText('1 个文件有未同步的修改', { timeout: 10_000 });

    await api(alice.page.request, 'PUT', `/api/projects/${project.id}/members/${bobId}`, { role: 'viewer' });
    await bob.ctx.setOffline(false);
    // Back online: read-only, the refused text withdrawn from the editor, with the offer to copy it.
    await expect(bob.page.getByText(/main\.tex 里没保存到服务器的修改已撤回/).first()).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => editorText(bob.page), { timeout: 10_000 }).not.toContain('OFFLINE-EDIT');
    expect(await raw(alice.page, fileId)).not.toContain('OFFLINE-EDIT');

    // A reload does not bring it back from the local copy, and making Bob editor again merges nothing.
    await bob.page.reload();
    await expect(line(bob.page, 'Chapter line one.')).toBeVisible({ timeout: 20_000 });
    expect(await editorText(bob.page)).not.toContain('OFFLINE-EDIT');
    await api(alice.page.request, 'PUT', `/api/projects/${project.id}/members/${bobId}`, { role: 'editor' });
    await expect.poll(() => typeAt(bob.page, 'Chapter line two.', ' w'), { timeout: 15_000, intervals: [500] }).toBe(true);
    await expect.poll(() => raw(alice.page, fileId), { timeout: 10_000 }).toContain('Chapter line two. w');
    expect(await raw(alice.page, fileId)).not.toContain('OFFLINE-EDIT');
  } finally {
    await closeAll([alice, bob]);
  }
});
