import type { FileDiff } from '@labtex/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DiffView } from './DiffView.tsx';
import type { DiffMode } from './store.ts';
import { commit, projectDetail, sha, stubHistoryServer, textDiff } from './test-fixtures.ts';

const P = 7;
const OLD = 'line one\nwith a single seed.\nend\n';
const NEW = 'line one\nwith three random seeds.\nend\n';

function renderDiff(file: FileDiff, mode: DiffMode = 'unified', files: Record<string, string> = {}) {
  const server = stubHistoryServer({
    project: projectDetail(P), commits: [commit(2), commit(1)], dirtySince: null, diffs: {},
    files: { [`${sha(1)}:method.tex`]: OLD, [`${sha(2)}:method.tex`]: NEW, ...files },
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = render(
    <QueryClientProvider client={qc}>
      <DiffView projectId={P} from={sha(1)} to={sha(2)} file={file} mode={mode} />
    </QueryClientProvider>,
  );
  return { ...ui, server };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DiffView', () => {
  test('unified: the new text with the deleted line inline, and chunk navigation', async () => {
    const { container, server } = renderDiff(textDiff('method.tex'));
    await waitFor(() => expect(container.querySelector('.cm-editor')).not.toBeNull());
    const editor = container.querySelector('.cm-editor')!;
    expect(editor.classList.contains('cm-merge-b')).toBe(true);
    expect(editor.querySelector('.cm-content')!.textContent).toContain('with three random seeds.');
    expect(editor.querySelector('.cm-deletedChunk')!.textContent).toContain('with a single seed.');
    expect(screen.getByRole('button', { name: '上一处' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '下一处' })).toBeTruthy();
    expect(screen.getByText('+1 −1')).toBeTruthy();
    // A named textbox whose LaTeX reads as English (DESIGN §6.4).
    const content = editor.querySelector('.cm-content')!;
    expect(content.getAttribute('lang')).toBe('en');
    expect(content.getAttribute('aria-label')).toBe('method.tex 的改动（新版本，删除的行在原处标出）');
    // Both sides came from GET …/history/file of the two snapshots.
    const fetched = server.requests.filter(r => r.url.pathname.endsWith('/history/file')).map(r => r.url.searchParams.get('sha'));
    expect(fetched.sort()).toEqual([sha(1), sha(2)]);
  });

  test('side by side: two editors, old on the left', async () => {
    const { container } = renderDiff(textDiff('method.tex'), 'split');
    await waitFor(() => expect(container.querySelector('.cm-mergeView')).not.toBeNull());
    expect(container.querySelector('.cm-merge-a .cm-content')!.textContent).toContain('with a single seed.');
    expect(container.querySelector('.cm-merge-b .cm-content')!.textContent).toContain('with three random seeds.');
    const label = (side: 'a' | 'b') => container.querySelector(`.cm-merge-${side} .cm-content`)!;
    expect([label('a').getAttribute('aria-label'), label('b').getAttribute('aria-label')]).toEqual(['method.tex 的旧版本', 'method.tex 的新版本']);
    expect([label('a').getAttribute('lang'), label('b').getAttribute('lang')]).toEqual(['en', 'en']);
  });

  test.each(['unified', 'split'] as const)('%s: a collapsed unchanged stretch is labelled in Chinese', async mode => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const old = `${lines.join('\n')}\n`;
    const changed = `${lines.map((l, i) => (i === 10 ? 'changed' : l)).join('\n')}\n`;
    const { container } = renderDiff(textDiff('long.tex'), mode, { [`${sha(1)}:long.tex`]: old, [`${sha(2)}:long.tex`]: changed });
    await waitFor(() => expect(container.querySelector('.cm-collapsedLines')).not.toBeNull());
    const texts = [...container.querySelectorAll('.cm-collapsedLines')].map(e => e.textContent);
    expect(texts).toContain('7 行未改动');
    expect(texts.join(' ')).not.toMatch(/unchanged/);
  });

  test('an added file has no old side to fetch', async () => {
    const { container, server } = renderDiff(textDiff('method.tex', { status: 'A' }));
    await waitFor(() => expect(container.querySelector('.cm-editor')).not.toBeNull());
    expect(server.requests.filter(r => r.url.pathname.endsWith('/history/file')).map(r => r.url.searchParams.get('sha'))).toEqual([sha(2)]);
    // A pure insertion: @codemirror/merge still places an (empty) deletion widget, but no deleted text.
    expect(container.querySelector('.cm-deletedChunk')?.textContent ?? '').toBe('');
  });

  test('a renamed file reads its old side under the old name; same content says so', async () => {
    const { server } = renderDiff(textDiff('new.tex', { status: 'R', oldPath: 'method.tex', hunks: [] }), 'unified', { [`${sha(2)}:new.tex`]: OLD });
    expect(await screen.findByText('内容相同，只改了文件名')).toBeTruthy();
    expect(server.requests.some(r => r.url.searchParams.get('path') === 'method.tex' && r.url.searchParams.get('sha') === sha(1))).toBe(true);
    expect(screen.getByText('method.tex → new.tex')).toBeTruthy();
  });

  test('binary and oversized files show sizes instead of lines, without fetching', () => {
    const { server, unmount } = renderDiff(textDiff('fig.png', { binary: true, hunks: [], oldSize: 124 * 1024, newSize: 131 * 1024 }));
    expect(screen.getByText('已修改（124 KB → 131 KB）')).toBeTruthy();
    unmount();
    renderDiff(textDiff('data.csv', { tooLarge: true, hunks: [], oldSize: 2 * 1024 * 1024, newSize: 3 * 1024 * 1024 }));
    expect(screen.getByText('文件太大，不显示逐行差异 · 已修改（2.0 MB → 3.0 MB）')).toBeTruthy();
    expect(server.requests.filter(r => r.url.pathname.endsWith('/history/file'))).toEqual([]);
  });
});
