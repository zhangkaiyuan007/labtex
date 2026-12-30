// DESIGN §2.2, §2.4, §2.11. Long names should yield space to the controls around them.
import { expect, test } from '@playwright/test';
import { T } from '../../packages/web/src/app/testids.ts';
import { seedProject } from '../harness/data.ts';
import { storageStatePath } from '../harness/env.ts';

test.use({ storageState: storageStatePath('alice') });

function longPaper() {
  return seedProject({
    owner: 'alice',
    name: 'Retrieval Budgets for Long-Document QA',
    files: { 'main.tex': '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n' },
  });
}

test('tablet home opens the channel drawer and the paper list stays usable down to 320px @integration', async ({ page }) => {
  const project = await longPaper();
  await page.setViewportSize({ width: 600, height: 820 });
  await page.goto('/');
  await page.getByRole('button', { name: '频道列表' }).click();
  await expect(page.getByTestId(T.channel(project.channelId))).toBeVisible();
  await page.getByRole('button', { name: '收起侧栏' }).click();
  await page.getByRole('link', { name: '全部论文' }).click();
  const row = page.getByTestId(`project-row-${project.id}`);
  await expect(row).toBeVisible();
  for (const width of [600, 390, 320]) {
    await page.setViewportSize({ width, height: 820 });
    await expect(page.getByTestId(T.projectNew)).toBeInViewport({ ratio: 1 });
    await expect(row.getByRole('button', { name: /的操作$/ })).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    const heading = page.getByRole('heading', { name: '论文' });
    expect(await heading.evaluate(h => h.clientHeight <= parseFloat(getComputedStyle(h).lineHeight))).toBe(true);
  }
  await row.getByRole('link', { name: /^Retrieval Budgets/ }).click();
  await expect(page.getByTestId('workspace-mobile')).toBeVisible();
});

test('workspace keeps the title, menus, format tools and discussion actions separate @integration', async ({ page }) => {
  const project = await longPaper();
  await page.setViewportSize({ width: 600, height: 820 });
  await page.goto(`/p/${project.id}`);
  const top = page.locator('.lt-ws-top');
  await expect(top.locator('.lt-ws-title')).toBeVisible();
  await expect(top.getByRole('radiogroup', { name: '编辑或 PDF' })).toBeVisible();
  for (const width of [600, 768, 899, 900, 1200, 1600]) {
    await page.setViewportSize({ width, height: 820 });
    await expect(top.locator('.lt-menubar')).toHaveCount(width < 900 ? 0 : 1);
    await expect.poll(() => top.evaluate(bar => {
      const left = bar.querySelector('.lt-ws-top-left')!;
      const labels = bar.querySelectorAll('.lt-menubar-trigger');
      return left.scrollWidth <= left.clientWidth + 1 &&
        [...labels].every(label => label.scrollHeight <= label.clientHeight + 1);
    }), { message: `title and menus fit at ${width}px` }).toBe(true);

    const format = page.getByRole('toolbar', { name: '格式' });
    await expect(format).toBeVisible();
    await expect.poll(() => format.evaluate(bar => {
      const end = bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight);
      return bar.lastElementChild!.getBoundingClientRect().right <= end + 1;
    }), { message: `format buttons fit inside the padding at ${width}px` }).toBe(true);
  }

  const chat = page.getByTestId(T.chatPanel);
  await expect(chat.getByRole('button', { name: '成员' })).toBeVisible();
  await expect(chat.getByRole('button', { name: '在频道中打开' })).toBeVisible();
  expect(await chat.locator('.lt-chat-head').evaluate(head => {
    const title = head.querySelector('h2')!.getBoundingClientRect();
    return [...head.querySelectorAll('button')].every(button => {
      const rect = button.getBoundingClientRect();
      return rect.right <= title.left || rect.left >= title.right;
    });
  })).toBe(true);
});
