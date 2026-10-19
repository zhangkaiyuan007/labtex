// WP3 browser e2e (ARCH §9.6 projects/*): a paper's life in the list — create from a template in the new
// paper dialog, delete it (name typed to confirm), find it in the recycle bin with the days left, restore
// it — and the phone layout of /p/:id: only the PDF and discussion tabs (DESIGN §2.10).
//
// @integration: runs from the integration phase on (§11.0); the channel page and the paper topic are WP2's.

import { expect, test } from '@playwright/test';
import type { Channel, ProjectSummary } from '@labtex/shared';
import { T } from '../../packages/web/src/app/testids.ts';
import { api, seedProject } from '../harness/data.ts';
import { storageStatePath } from '../harness/env.ts';

test('new paper from a template, delete it, restore it from the recycle bin @integration', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: storageStatePath('bob') });
  try {
    const page = await ctx.newPage();
    const slug = `wp3-${Date.now().toString(36)}`;
    const { channel } = await api<{ channel: Channel }>(page.request, 'POST', '/api/channels', { name: slug, slug, visibility: 'private' });

    await page.goto('/projects');
    await page.getByTestId(T.projectNew).click();
    const dialog = page.getByRole('dialog', { name: '新建论文' });
    await dialog.getByTestId(T.projectName).fill('回收站测试');
    await dialog.getByLabel('所属频道').selectOption(String(channel.id));
    await dialog.getByRole('radio', { name: /中文文章/ }).check();
    await dialog.getByRole('button', { name: '创建' }).click();
    await page.waitForURL(/\/p\/\d+$/);
    const projectId = Number(new URL(page.url()).pathname.split('/').pop());
    await expect(page.getByTestId(T.editor).locator('.cm-line', { hasText: '\\usepackage[UTF8]{ctex}' })).toBeVisible({ timeout: 20_000 });

    await page.goto('/projects');
    const row = page.getByTestId(`project-row-${projectId}`);
    await row.getByRole('button', { name: '回收站测试 的操作' }).click();
    await page.getByRole('menuitem', { name: '删除' }).click();
    const confirm = page.getByRole('dialog', { name: '删除论文' });
    await confirm.getByLabel('论文名称').fill('回收站测试');
    await confirm.getByRole('button', { name: '删除' }).click();
    await expect(row).toHaveCount(0);

    await page.getByRole('tab', { name: '回收站' }).click();
    await expect(page.getByTestId(`project-row-${projectId}`)).toContainText('剩 7 天');
    await page.getByTestId(`project-row-${projectId}`).getByRole('button', { name: '恢复' }).click();
    await page.getByRole('tab', { name: '全部' }).click();
    await expect(page.getByTestId(`project-row-${projectId}`)).toBeVisible();
    const list = await api<{ projects: ProjectSummary[] }>(page.request, 'GET', '/api/projects');
    expect(list.projects.find(p => p.id === projectId)?.deletedAt).toBeNull();
  } finally {
    await ctx.close();
  }
});

test('390×844: /p/:id has only the PDF and discussion tabs @integration', async ({ browser }) => {
  const project = await seedProject({ owner: 'carol', name: 'Phone e2e', files: { 'main.tex': '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n' } });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, storageState: storageStatePath('carol') });
  try {
    const page = await ctx.newPage();
    await page.goto(`/p/${project.id}`);
    await expect(page.getByTestId('workspace-mobile')).toBeVisible({ timeout: 20_000 });
    const tabs = page.getByRole('radiogroup', { name: '阅读或讨论' }).getByRole('radio');
    await expect(tabs).toHaveText(['PDF', '讨论']);
    await expect(page.getByTestId(T.editor)).toHaveCount(0);
    await expect(page.getByTestId(T.fileItem('main.tex'))).toHaveCount(0);
    await page.getByRole('radio', { name: '讨论' }).click();
    await expect(page.getByTestId(T.chatPanel)).toBeVisible({ timeout: 10_000 });
  } finally {
    await ctx.close();
  }
});
