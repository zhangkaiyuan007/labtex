// Editor e2e, two people in one file (ARCH §9.6 editor/*, WP7): typing at the same time converges; the other
// person's caret carries their name tag for 3 s after they move (DESIGN §2.4 远程光标); what they typed gets
// the faint tint of recent insertions in their colour, never in your own editor (ARCH §5.3); and the caret
// colours follow the light / dark theme, because awareness carries `var(--lt-user-N)`, not a colour value.
//
// @integration: needs the paper page (WP3 layout and CollabSession, WP1 sessions) around the editor, so it runs
// from integration on (§11.0). The paper is seeded straight into the database (harness/data.ts).

import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { openDb } from '../../packages/server/src/db/db.ts';
import { addProjectMember } from '../../packages/server/src/testing/factories.ts';
import { seedProject } from '../harness/data.ts';
import { E2E_PATHS, SEED_USERS, seededUsers } from '../harness/env.ts';
import { closeAll, cursorToEndOf, editorText, line, openPaper, remoteCaret, setTheme, signIn, userRgb } from './helpers.ts';

const TEXT = [
  '\\documentclass{article}',
  '\\begin{document}',
  '\\section{Intro}',
  'Alpha line.',
  'Beta line.',
  '\\end{document}',
  '',
].join('\n');

test('two people typing at once converge; tags, recent-insert tint and theme colours @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const project = await seedProject({ owner: 'alice', editors: ['bob'], name: 'Editor collab e2e', files: { 'main.tex': TEXT } });
  const alice = await signIn(browser, 'alice');
  const bob = await signIn(browser, 'bob');
  try {
    await Promise.all([openPaper(alice.page, project.id, 'Alpha line.'), openPaper(bob.page, project.id, 'Beta line.')]);
    await setTheme(alice.page, 'light');

    // Both type at the same time, into different lines.
    await Promise.all([cursorToEndOf(alice.page, 'Alpha line.'), cursorToEndOf(bob.page, 'Beta line.')]);
    await Promise.all([
      alice.page.keyboard.type(' Typed by Alice.', { delay: 40 }),
      bob.page.keyboard.type(' Typed by Bob.', { delay: 40 }),
    ]);
    await expect.poll(async () => {
      const [a, b] = await Promise.all([editorText(alice.page), editorText(bob.page)]);
      return a === b && a.includes('Alpha line. Typed by Alice.') && a.includes('Beta line. Typed by Bob.');
    }, { timeout: 10_000 }).toBe(true);

    // Bob's caret in Alice's editor: name tag shown right after he moved, gone 3 s later.
    const bobCaret = remoteCaret(alice.page, 'Bob');
    await expect(bobCaret).toHaveCount(1);
    await expect(bobCaret).toHaveAttribute('data-label', '');
    await expect(bobCaret).not.toHaveAttribute('data-label', { timeout: 6_000 });
    // Alice's editor never draws her own caret as a remote one.
    await expect(remoteCaret(alice.page, 'Alice')).toHaveCount(0);

    // Bob's burst ends after a 2 s pause; Alice then sees his insertion tinted in his colour (tier 1).
    const bobColor = SEED_USERS.bob.colorIndex;
    const tint = line(alice.page, 'Beta line.').locator(`.lt-recent[data-ucolor="${bobColor}"]`);
    // Other marks (a squiggle, say) may split the tinted range into several elements.
    await expect.poll(async () => (await tint.allTextContents()).join(''), { timeout: 10_000 }).toBe(' Typed by Bob.');
    await expect(tint.first()).toHaveAttribute('data-tier', '1');
    // …and nobody sees their own text tinted.
    await expect(line(bob.page, 'Beta line.').locator('.lt-recent')).toHaveCount(0);
    await expect(line(alice.page, 'Alpha line.').locator('.lt-recent')).toHaveCount(0);

    // Theme switch: the same caret takes the dark value of Bob's colour.
    const caretColor = () => bobCaret.evaluate(el => getComputedStyle(el).backgroundColor);
    expect(await caretColor()).toBe(userRgb(bobColor, 'light'));
    await setTheme(alice.page, 'dark');
    await expect.poll(caretColor).toBe(userRgb(bobColor, 'dark'));
  } finally {
    await closeAll([alice, bob]);
  }
});

test('a commenter can select and copy but not type @integration', async ({ browser }) => {
  test.setTimeout(60_000);
  const project = await seedProject({ owner: 'alice', name: 'Editor read-only e2e', files: { 'main.tex': TEXT } });
  // carol joins as commenter: a role without file.write (ARCH §4.3).
  const db = openDb(join(E2E_PATHS.data, 'labtex.db'));
  try {
    addProjectMember(db, project.id, seededUsers().carol.id, 'commenter', seededUsers().alice.id);
  } finally {
    db.close();
  }
  const carol = await signIn(browser, 'carol');
  try {
    await openPaper(carol.page, project.id, 'Alpha line.');
    await cursorToEndOf(carol.page, 'Alpha line.');
    await carol.page.keyboard.type(' nope');
    await carol.page.keyboard.press('Backspace');
    expect(await editorText(carol.page)).toContain('Alpha line.\nBeta line.');
    // Selecting works (to quote it to the channel or comment on it).
    await carol.page.keyboard.press('Shift+Home');
    const selected = await carol.page.evaluate(() => document.getSelection()?.toString() ?? '');
    expect(selected).toBe('Alpha line.');
  } finally {
    await closeAll([carol]);
  }
});
