// The quick-preview range (DESIGN §2.6; ARCH §8.6): the banner everyone sees while ProjectSettings.includeOnly
// is set, updated live by project.settings, and the \include checklist that sets it.

import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { qk, queryClient } from '../../../app/query.ts';
import { dispatchServerEvent } from '../../../app/sse.ts';
import { resetSessionForTests } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { stubJsonFetch } from '../../../app/testing/fixtures.ts';
import { installCompileEvents, resetCompileEventsForTests } from '../compile/data.ts';
import { resetPdfStoreForTests } from '../store.ts';
import { job, PROJECT_ID, projectDetail, signIn } from '../test-fixtures.ts';
import { IncludeOnlyBanner, IncludeOnlyDialog, parseIncludes } from './IncludeOnly.tsx';
import { useProjectDetail } from './hooks.ts';

beforeEach(() => {
  resetCompileEventsForTests();
  resetPdfStoreForTests();
  resetSessionForTests();
  queryClient.clear();
  installCompileEvents();
  signIn();
});
afterEach(() => vi.unstubAllGlobals());

describe('parseIncludes', () => {
  it('lists the \\include arguments in order, once, outside comments', () => {
    const src = [
      '\\documentclass{book}',
      '\\includeonly{ch2}   % set by hand',
      '\\begin{document}',
      '\\include{chapters/ch1}',
      '% \\include{old}',
      '\\include {ch2} \\include{ch3}',
      '50\\% done \\include{ch4}',
      '\\include{ch2}',
      '\\input{preamble}',
      '\\end{document}',
    ].join('\n');
    expect(parseIncludes(src)).toEqual(['chapters/ch1', 'ch2', 'ch3', 'ch4']);
  });
});

/** The banner as the workspace renders it: from the cached project, which project.settings patches. */
function LiveBanner() {
  const project = useProjectDetail(PROJECT_ID);
  return project ? <IncludeOnlyBanner projectId={PROJECT_ID} project={project} collab={null} /> : null;
}

describe('IncludeOnlyBanner', () => {
  it('appears for everyone when someone sets a range, and goes when it is cleared', async () => {
    queryClient.setQueryData(qk.project(PROJECT_ID), projectDetail());
    render(
      <QueryClientProvider client={queryClient}>
        <LiveBanner />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId(T.includeOnlyBanner)).toBeNull();

    const settings = { ...projectDetail().settings, includeOnly: ['ch2', 'ch3'], includeOnlyBy: 3 };
    act(() => dispatchServerEvent({ type: 'project.settings', projectId: PROJECT_ID, settings, by: 3 }));
    const banner = await screen.findByTestId(T.includeOnlyBanner);
    expect(banner.textContent).toContain('快速预览只含 ch2、ch3 · Bob设置');

    act(() => dispatchServerEvent({ type: 'project.settings', projectId: PROJECT_ID, settings: { ...settings, includeOnly: null, includeOnlyBy: null }, by: 3 }));
    await waitFor(() => expect(screen.queryByTestId(T.includeOnlyBanner)).toBeNull());
  });

  it('[编全文] compiles only the full build', async () => {
    const { fn, calls } = stubJsonFetch({ [`POST /api/projects/${PROJECT_ID}/compile`]: { status: 'queued', job: job({ stage: 'full' }) } });
    render(<IncludeOnlyBanner projectId={PROJECT_ID} project={projectDetail({}, { includeOnly: ['ch2'], includeOnlyBy: 1 })} collab={null} />);
    expect(screen.getByTestId(T.includeOnlyBanner).textContent).toContain('快速预览只含 ch2 · 我设置');
    fireEvent.click(screen.getByRole('button', { name: '编全文' }));
    await waitFor(() => expect(calls).toEqual([`POST /api/projects/${PROJECT_ID}/compile`]));
    expect(JSON.parse(String(fn.mock.calls[0]![1]!.body))).toEqual({ mode: 'full' });
  });
});

describe('IncludeOnlyDialog', () => {
  const MAIN = '\\begin{document}\n\\include{ch1}\n%\\include{old}\n\\include{ch2}\n\\include{ch3}\n\\end{document}';

  function open(settings = {}, canEdit = true) {
    const collab = new FakeCollabSession(PROJECT_ID, { files: { 101: MAIN } });
    const onClose = vi.fn();
    const fetch = stubJsonFetch({ [`PATCH /api/projects/${PROJECT_ID}`]: { project: projectDetail() } });
    render(<IncludeOnlyDialog project={projectDetail({}, settings)} collab={collab} canEdit={canEdit} onClose={onClose} />);
    return { ...fetch, onClose };
  }

  it('lists the chapters of the main file from the live document and saves the ones checked', async () => {
    const { fn, calls, onClose } = open();
    const dialog = await screen.findByRole('dialog', { name: '快速预览只编这些章节' });
    const list = await within(dialog).findByRole('list', { name: '章节' });
    expect(within(list).getAllByRole('checkbox').map(c => c.closest('label')!.textContent)).toEqual(['ch1', 'ch2', 'ch3']);
    fireEvent.click(within(list).getByRole('checkbox', { name: 'ch3' }));
    fireEvent.click(within(list).getByRole('checkbox', { name: 'ch2' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls).toEqual([`PATCH /api/projects/${PROJECT_ID}`]));
    expect(JSON.parse(String(fn.mock.calls[0]![1]!.body))).toEqual({ includeOnly: ['ch2', 'ch3'] });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('clears the range when nothing is checked', async () => {
    const { fn, calls } = open({ includeOnly: ['ch1'] });
    const dialog = await screen.findByRole('dialog');
    const ch1 = await within(dialog).findByRole('checkbox', { name: 'ch1' });
    expect((ch1 as HTMLInputElement).checked).toBe(true);
    fireEvent.click(ch1);
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(JSON.parse(String(fn.mock.calls[0]![1]!.body))).toEqual({ includeOnly: null });
  });

  it('keeps a chosen chapter that is no longer \\include-d, so saving does not drop it silently', async () => {
    open({ includeOnly: ['appendix'] });
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('checkbox', { name: 'ch1' });
    expect((within(dialog).getByRole('checkbox', { name: 'appendix' }) as HTMLInputElement).checked).toBe(true);
  });

  it('is read-only below editor', async () => {
    open({}, false);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('checkbox', { name: 'ch1' });
    expect(dialog.textContent).toContain('需要编辑者及以上权限才能修改');
    expect((within(dialog).getByRole('checkbox', { name: 'ch1' }) as HTMLInputElement).disabled).toBe(true);
    expect(within(dialog).getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(true);
  });
});
