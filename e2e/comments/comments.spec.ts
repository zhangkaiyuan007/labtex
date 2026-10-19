// Comments e2e (ARCH §9.6 comments/*, WP8): a commenter adds a comment and an editor resolves it; deleting the
// whole quoted text sends the card to the detached group and an undo brings it back (also on the server, §8.7);
// "发到频道讨论" puts a quote message with the "批注线程 · N 条回复" pill into the paper topic; a quote message of
// the channel is turned into a comment ("转成批注", §3.4).
//
// @integration: needs the paper page (WP3 layout and CollabSession, WP7 editor) and the channel page (WP2), so it
// runs from integration on (§11.0). Papers are seeded straight into the database (harness/data.ts conventions).

import { join } from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { YDOC_TEXT, type CommentThread, type Message } from '@labtex/shared';
import * as Y from 'yjs';
import { openDb } from '../../packages/server/src/db/db.ts';
import { addProjectMember } from '../../packages/server/src/testing/factories.ts';
import { T } from '../../packages/web/src/app/testids.ts';
import { DRAFT_SUBMIT_TESTID } from '../../packages/web/src/features/comments/selectors.ts';
import { api, seedProject, type SeededProject } from '../harness/data.ts';
import { E2E_PATHS, seededUsers, storageStatePath, type SeedName } from '../harness/env.ts';

const WIDE = { viewport: { width: 1600, height: 1000 } };
const QUOTED = 'retrieval';
const TEXT = [
  '\\documentclass{article}',
  '\\begin{document}',
  '\\section{Related work}',
  'Prior work on retrieval focuses on single-hop settings.',
  'A second paragraph about evaluation protocols.',
  '\\end{document}',
  '',
].join('\n');

/** A paper owned by alice, with bob as editor and carol as commenter. */
async function seedPaper(name: string): Promise<SeededProject & { mainFileId: number }> {
  const project = await seedProject({ owner: 'alice', editors: ['bob'], name, files: { 'main.tex': TEXT } });
  const db = openDb(join(E2E_PATHS.data, 'labtex.db'));
  try {
    addProjectMember(db, project.id, seededUsers().carol.id, 'commenter', seededUsers().alice.id);
  } finally {
    db.close();
  }
  return { ...project, mainFileId: project.files.find(f => f.path === 'main.tex')!.id };
}

async function open(browser: Browser, who: SeedName): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ ...WIDE, storageState: storageStatePath(who) });
  return { ctx, page: await ctx.newPage() };
}

async function openPaper(page: Page, projectId: number): Promise<void> {
  await page.goto(`/p/${projectId}`);
  await expect(page.getByTestId(T.editor).locator('.cm-line', { hasText: 'Prior work on' })).toBeVisible({ timeout: 20_000 });
}

/** Drags the mouse across the first occurrence of `text` in the editor, as a person selects; the floating bar
 *  appears after the mouse is released. */
async function selectText(page: Page, text: string): Promise<void> {
  const box = await page.getByTestId(T.editor).locator('.cm-content').evaluate((content, needle) => {
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const at = n.textContent!.indexOf(needle);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(n, at);
      range.setEnd(n, at + needle.length);
      const r = range.getBoundingClientRect();
      return { left: r.left, right: r.right, y: r.top + r.height / 2 };
    }
    throw new Error(`"${needle}" is not in the editor`);
  }, text);
  await page.mouse.move(box.left + 1, box.y);
  await page.mouse.down();
  await page.mouse.move(box.right - 1, box.y, { steps: 5 });
  await page.mouse.up();
}

async function threads(page: Page, projectId: number): Promise<CommentThread[]> {
  return (await api<{ threads: CommentThread[] }>(page.request, 'GET', `/api/projects/${projectId}/threads?status=all`)).threads;
}

/** A comment on `quote` made through the UI: floating bar → draft card → [批注]. */
async function addComment(page: Page, quote: string, body: string): Promise<void> {
  await selectText(page, quote);
  await page.getByTestId(T.addComment).click();
  const draft = page.getByTestId(T.reviewPanel).locator('[data-variant="draft"]');
  await expect(draft.locator('textarea')).toBeFocused();
  await draft.locator('textarea').fill(body);
  await draft.getByTestId(DRAFT_SUBMIT_TESTID).click();
}

test('a commenter comments, an editor resolves @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const paper = await seedPaper('Comments e2e A');
  const carol = await open(browser, 'carol');
  const bob = await open(browser, 'bob');
  try {
    await Promise.all([openPaper(carol.page, paper.id), openPaper(bob.page, paper.id)]);
    await addComment(carol.page, QUOTED, 'Which retrieval setting exactly?');
    await expect.poll(async () => (await threads(carol.page, paper.id)).length).toBe(1);
    const [t] = await threads(carol.page, paper.id);
    expect(t!.quotedText).toBe(QUOTED);
    expect(t!.snapshotSha).toMatch(/^[0-9a-f]{40}$/);

    // The highlight and the card reach the editor in real time (thread.upsert, project audience).
    const card = bob.page.getByTestId(T.thread(t!.id));
    await bob.page.getByTestId(T.editor).locator('.cm-line', { hasText: 'second paragraph' }).click();
    await bob.page.keyboard.press('Control+j');   // open the review panel (Mod+J)
    await expect(card).toContainText('Which retrieval setting exactly?');
    await expect(bob.page.locator(`.lt-comment-hl[data-thread="${t!.id}"]`)).toHaveText(QUOTED);

    // Moderation: the editor resolves the commenter's thread.
    await card.getByTestId(T.threadResolve).click();
    await expect(card).toBeHidden();
    await expect.poll(async () => (await threads(bob.page, paper.id))[0]!.resolvedAt).not.toBeNull();
    await expect(carol.page.getByTestId(T.thread(t!.id))).toBeHidden();
    await expect(carol.page.locator(`.lt-comment-hl[data-thread="${t!.id}"]`)).toHaveCount(0);

    // The paper topic got one digest line per person and action (comments_digest, not unread).
    const topic = await api<{ messages: Message[] }>(bob.page.request, 'GET', `/api/topics/${paper.topicId}/messages`);
    const digests = topic.messages.filter(m => m.system?.type === 'comments_digest').map(m => m.system);
    expect(digests).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'added', count: 1 }),
      expect.objectContaining({ action: 'resolved', count: 1 }),
    ]));
  } finally {
    await Promise.all([carol.ctx.close(), bob.ctx.close()]);
  }
});

test('deleting the quoted text detaches the comment; undo brings it back @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const paper = await seedPaper('Comments e2e B');
  const alice = await open(browser, 'alice');
  try {
    await openPaper(alice.page, paper.id);
    await addComment(alice.page, 'evaluation', 'Name the protocol.');
    await expect.poll(async () => (await threads(alice.page, paper.id)).length).toBe(1);
    const [t] = await threads(alice.page, paper.id);
    const card = alice.page.getByTestId(T.thread(t!.id));
    await expect(card).toBeVisible();

    await selectText(alice.page, 'evaluation');
    await alice.page.keyboard.press('Backspace');
    const detached = alice.page.getByTestId(T.threadsDetached);
    await expect(detached.getByTestId(T.thread(t!.id))).toBeVisible();
    await expect(detached).toContainText('游离');
    // The server decides it too, after the store (debounce 2 s).
    await expect.poll(async () => (await threads(alice.page, paper.id))[0]!.detachedAt, { timeout: 15_000 }).not.toBeNull();

    await alice.page.keyboard.press('Control+z');
    await expect(detached).toBeHidden();
    await expect(alice.page.locator(`.lt-comment-hl[data-thread="${t!.id}"]`)).toHaveText('evaluation');
    await expect.poll(async () => (await threads(alice.page, paper.id))[0]!.detachedAt, { timeout: 15_000 }).toBeNull();
  } finally {
    await alice.ctx.close();
  }
});

test('发到频道讨论 puts a quote with the thread pill into the paper topic @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const paper = await seedPaper('Comments e2e C');
  const alice = await open(browser, 'alice');
  try {
    await openPaper(alice.page, paper.id);
    await addComment(alice.page, 'single-hop', 'Is multi-hop out of scope?');
    await expect.poll(async () => (await threads(alice.page, paper.id)).length).toBe(1);
    const [t] = await threads(alice.page, paper.id);
    const card = alice.page.getByTestId(T.thread(t!.id));
    await card.getByTestId(T.threadReply).fill('I think so.');
    await card.getByTestId(T.threadReply).press('Enter');
    await expect(card).toContainText('I think so.');

    await card.getByRole('button', { name: '更多操作' }).click();
    await alice.page.getByRole('menuitem', { name: '发到频道讨论' }).click();
    const dialog = alice.page.getByRole('dialog', { name: '发到频道讨论' });
    await dialog.getByLabel('附一句话（可选）').fill('Please weigh in');
    await dialog.getByRole('button', { name: '发到频道' }).click();
    await expect(card.locator('.lt-comment-promoted')).toContainText('已发到');

    const promotedId = (await threads(alice.page, paper.id))[0]!.promotedMessageId!;
    await alice.page.goto(`/c/${paper.channelId}/t/${paper.topicId}`);
    const msg = alice.page.getByTestId(T.message(promotedId));
    await expect(msg).toContainText('Please weigh in');
    await expect(msg.getByTestId(T.promotedThreadPill)).toContainText('批注线程');
    await expect(msg.getByTestId(T.promotedThreadPill)).toContainText('1 条回复');
    // The pill leads back to the card.
    await msg.getByTestId(T.promotedThreadPill).click();
    await expect(alice.page).toHaveURL(new RegExp(`/p/${paper.id}\\?thread=${t!.id}$`));
    const back = alice.page.getByTestId(T.thread(t!.id));
    await expect(back).toHaveAttribute('data-active', 'true');

    // The same link followed again focuses the card again: from the topic after leaving the paper, and
    // from the workspace's discussion column while the URL already names the thread.
    const moveOn = async () => {
      await alice.page.getByTestId(T.editor).locator('.cm-line').first().click();
      await expect(back).not.toHaveAttribute('data-active', 'true');
    };
    await moveOn();
    await alice.page.goBack();
    await msg.getByTestId(T.promotedThreadPill).click();
    await expect(back).toHaveAttribute('data-active', 'true');
    await moveOn();
    await alice.page.getByTestId(T.chatPanel).getByTestId(T.promotedThreadPill).click();
    await expect(back).toHaveAttribute('data-active', 'true');
  } finally {
    await alice.ctx.close();
  }
});

/** base64 relative positions of the first occurrence of `quote` in the stored document of a file. */
function anchorFromStoredDoc(fileId: number, quote: string): { from: string; to: string; lineHint: number } {
  const db = openDb(join(E2E_PATHS.data, 'labtex.db'));
  try {
    const row = db.get<{ ystate: Uint8Array }>(`SELECT ystate FROM doc_state WHERE file_id = ?`, fileId)!;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, row.ystate);
    const text = doc.getText(YDOC_TEXT);
    const at = text.toString().indexOf(quote);
    const b64 = (rel: Y.RelativePosition) => Buffer.from(Y.encodeRelativePosition(rel)).toString('base64');
    return {
      from: b64(Y.createRelativePositionFromTypeIndex(text, at, 0)),
      to: b64(Y.createRelativePositionFromTypeIndex(text, at + quote.length, -1)),
      lineHint: text.toString().slice(0, at).split('\n').length,
    };
  } finally {
    db.close();
  }
}

test('a quote message of the channel becomes a comment (转成批注) @integration', async ({ browser }) => {
  test.setTimeout(90_000);
  const paper = await seedPaper('Comments e2e D');
  const alice = await open(browser, 'alice');
  try {
    const a = anchorFromStoredDoc(paper.mainFileId, 'second paragraph');
    const { message } = await api<{ message: Message }>(alice.page.request, 'POST', `/api/topics/${paper.topicId}/messages`, {
      body: 'This paragraph needs work', clientNonce: `e2e-${Date.now()}`,
      quote: { projectId: paper.id, fileId: paper.mainFileId, pathHint: 'main.tex', lineHint: a.lineHint, lineEnd: a.lineHint,
        from: a.from, to: a.to, quotedText: 'second paragraph', section: null },
    });

    await alice.page.goto(`/c/${paper.channelId}/t/${paper.topicId}`);
    const msg = alice.page.getByTestId(T.message(message.id));
    await msg.hover();
    await alice.page.getByRole('button', { name: '转成批注' }).click();
    // The message left the topic; a chip stays in its place.
    await expect(msg).toBeHidden();
    await expect(alice.page.getByText('把一条消息转为批注')).toBeVisible();

    await expect.poll(async () => (await threads(alice.page, paper.id)).length).toBe(1);
    const [t] = await threads(alice.page, paper.id);
    expect(t!.originMessageId).toBe(message.id);
    expect(t!.messages.map(m => m.id)).toEqual([message.id]);

    await alice.page.goto(`/p/${paper.id}?thread=${t!.id}`);
    const card = alice.page.getByTestId(T.thread(t!.id));
    await expect(card).toContainText('This paragraph needs work');
    await expect(alice.page.locator(`.lt-comment-hl[data-thread="${t!.id}"]`)).toHaveText('second paragraph');
  } finally {
    await alice.ctx.close();
  }
});
