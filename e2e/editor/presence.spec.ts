// Editor e2e, where the others are (ARCH §5.3 layers 3 and 跟随模式, §9.6 editor/*, WP7):
//   - outline avatars are matched by file first: two people in different files whose cursors sit under headings
//     on the same line numbers each appear only on their own file's outline; the `\input{chapter}` row of the main
//     file shows the person who is in chapter.tex;
//   - following: clicking someone's outline avatar follows them; when they switch files the follower's editor
//     switches too; a local scroll pauses ("跟随已暂停 · 点此回到 Bob"); while paused their move to another section
//     shows in the banner; a click on the banner resumes; Escape ends it.
//
// @integration: needs the paper page (WP3 layout, CollabSession and the `?file=&line=` deep link) around the
// editor, so it runs from integration on (§11.0). The paper is seeded straight into the database.

import { expect, test, type Page } from '@playwright/test';
import { T } from '../../packages/web/src/app/testids.ts';
import { seedProject, type SeededProject } from '../harness/data.ts';
import { seededUsers } from '../harness/env.ts';
import { closeAll, editor, line, openPaper, signIn } from './helpers.ts';

// Both files have a heading on line 3 and text on line 4, so a cursor on line 4 is under a heading at line 3 in
// either file: only the file decides whose outline the avatar belongs to.
const MAIN = [
  '\\documentclass{article}',   // 1
  '\\begin{document}',          // 2
  '\\section{Main one}',        // 3
  'Main text one.',             // 4
  '\\input{chapter}',           // 5
  '\\section{Main two}',        // 6
  'Main text two.',             // 7
  '\\end{document}',            // 8
  '',
].join('\n');
const CHAPTER = [
  '% included from main.tex',   // 1
  'Opening words.',             // 2
  '\\section{Chapter one}',     // 3
  'Chapter text one.',          // 4
  '\\section{Chapter two}',     // 5
  'Chapter text two.',          // 6
  '',
].join('\n');

async function seedPaper(name: string): Promise<SeededProject & { main: number; chapter: number }> {
  const project = await seedProject({ owner: 'alice', editors: ['bob', 'carol'], name, files: { 'main.tex': MAIN, 'chapter.tex': CHAPTER } });
  const id = (path: string) => project.files.find(f => f.path === path)!.id;
  return { ...project, main: id('main.tex'), chapter: id('chapter.tex') };
}

/** Opens a file of the paper (the `?file=&line=` deep link) and clicks into the line containing `text`. */
async function goTo(page: Page, project: SeededProject, fileId: number, text: string): Promise<void> {
  await openPaper(page, project.id, text, `?file=${fileId}&line=1`);
  await line(page, text).click();
}

const banner = (page: Page) => page.getByTestId(T.followBanner);

test('outline avatars belong to the file: same line numbers in another file never land on this outline @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const project = await seedPaper('Outline presence e2e');
  const users = seededUsers();
  const alice = await signIn(browser, 'alice');
  const bob = await signIn(browser, 'bob');
  const carol = await signIn(browser, 'carol');
  try {
    await goTo(alice.page, project, project.main, 'Main text two.');
    await goTo(bob.page, project, project.chapter, 'Chapter text one.');   // chapter.tex line 4, under its line-3 heading
    await goTo(carol.page, project, project.main, 'Main text one.');       // main.tex line 4, under its line-3 heading

    // Alice's outline is main.tex's: Carol sits under "1 Main one" (line 3); Bob is on the \input{chapter} row
    // (line 5), never on line 3.
    await expect(alice.page.getByTestId(T.outlineAvatar(3, users.carol.id))).toBeVisible({ timeout: 10_000 });
    await expect(alice.page.getByTestId(T.outlineAvatar(5, users.bob.id))).toBeVisible();
    await expect(alice.page.getByTestId(T.outlineAvatar(3, users.bob.id))).toHaveCount(0);
    // Bob's outline is chapter.tex's: Carol's line-3 section is in another file.
    await expect(bob.page.getByTestId(T.outlineItem(3))).toContainText('Chapter one');
    await expect(bob.page.getByTestId(T.outlineAvatar(3, users.carol.id))).toHaveCount(0);
    // Carol's outline (main.tex) shows Bob on the include row, and never herself.
    await expect(carol.page.getByTestId(T.outlineAvatar(5, users.bob.id))).toBeVisible();
    await expect(carol.page.getByTestId(T.outlineAvatar(3, users.carol.id))).toHaveCount(0);

    // Bob moves into chapter.tex's second section (line 6, heading at 5): still nothing of his on main's outline
    // except the include row.
    await line(bob.page, 'Chapter text two.').click();
    await expect(alice.page.getByTestId(T.outlineAvatar(5, users.bob.id))).toBeVisible();
    await expect(alice.page.getByTestId(T.outlineAvatar(6, users.bob.id))).toHaveCount(0);
  } finally {
    await closeAll([alice, bob, carol]);
  }
});

test('follow: switches files with the person, pauses on a local scroll, resumes from the banner, Esc ends @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const project = await seedPaper('Follow e2e');
  const users = seededUsers();
  const alice = await signIn(browser, 'alice');
  const bob = await signIn(browser, 'bob');
  try {
    await goTo(alice.page, project, project.main, 'Main text two.');
    await goTo(bob.page, project, project.main, 'Main text one.');

    // Alice clicks Bob's avatar in her outline: following.
    await alice.page.getByTestId(T.outlineAvatar(3, users.bob.id)).click({ timeout: 10_000 });
    await expect(banner(alice.page)).toContainText('正在跟随 Bob · §1');
    await expect(banner(alice.page)).toContainText('Esc 退出');

    // Bob opens chapter.tex from his outline's \input row; Alice's editor goes along.
    await bob.page.getByTestId(T.outlineItem(5)).click();
    await expect(line(bob.page, 'Chapter text one.')).toBeVisible();
    await line(bob.page, 'Chapter text one.').click();
    await expect(line(alice.page, 'Chapter text one.')).toBeVisible({ timeout: 10_000 });
    await expect(alice.page.getByRole('tablist', { name: '打开的文件' }).getByRole('tab', { selected: true })).toContainText('chapter.tex');
    await expect(banner(alice.page)).toContainText('正在跟随 Bob');

    // Alice scrolls herself: paused, and Bob still counts her as following (presence followPaused).
    await editor(alice.page).hover();
    await alice.page.mouse.wheel(0, 200);
    await expect(banner(alice.page)).toContainText('跟随已暂停 · 点此回到 Bob');

    // While paused, Bob moves to the next section: the banner says so, the editor stays. Sections are numbered
    // across the \input as in the PDF: Main one (1), Chapter one (2), Chapter two (3), Main two (4).
    await line(bob.page, 'Chapter text two.').click();
    await expect(banner(alice.page)).toContainText('Bob 已移到 §3 · 点此跟上', { timeout: 10_000 });

    // Click the banner: following again.
    await banner(alice.page).getByRole('button').click();
    await expect(banner(alice.page)).toContainText('正在跟随 Bob · §3');

    // Escape ends it at once, without a "已离开" banner.
    await alice.page.keyboard.press('Escape');
    await expect(banner(alice.page)).toHaveCount(0);
  } finally {
    await closeAll([alice, bob]);
  }
});
