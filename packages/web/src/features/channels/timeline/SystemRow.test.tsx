// The compile-failure card (DESIGN §4.8, ARCH §6.13): its two buttons are deep links into the workspace,
// [查看日志] with `?logs=1` (the PDF pane opens its log panel) and [跳到第 N 行] with the file and line.

import type { Message, SystemEvent } from '@labtex/shared';
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { message, renderInApp, setupChannelsTest, teardownChannelsTest } from '../testing/harness.tsx';
import { SystemRow } from './SystemRow.tsx';

const NOW = Date.UTC(2026, 9, 18, 12, 0);

function failing(over: Partial<Extract<SystemEvent, { type: 'compile_failed' }>> = {}): Message {
  const system: SystemEvent = {
    type: 'compile_failed', projectId: 7, state: 'failing', since: NOW - 120_000, until: null, buildId: 'b1', mainPath: 'main.tex',
    compiler: 'pdflatex', firstError: { path: 'intro.tex', fileId: 12, line: 40, message: 'Undefined control sequence.' }, errors: 1,
    lastEditorId: 2, recoveredBy: null, rev: 1, ...over,
  };
  return message(1, 3, { kind: 'system', authorId: null, body: '', system });
}

beforeEach(() => setupChannelsTest());
afterEach(teardownChannelsTest);

describe('compile-failure card', () => {
  it('[查看日志] opens the paper with the log panel', () => {
    const { history } = renderInApp(<SystemRow message={failing()} merged={[]} now={NOW} />, { path: '/c/1/t/3' });
    expect(screen.getByText('编译失败 · intro.tex:40')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看日志' }));
    expect(history.at(-1)).toBe('/p/7?logs=1');
  });

  it('[跳到第 N 行] opens the file at the line', () => {
    const { history } = renderInApp(<SystemRow message={failing()} merged={[]} now={NOW} />, { path: '/c/1/t/3' });
    fireEvent.click(screen.getByRole('button', { name: '跳到第 40 行' }));
    expect(history.at(-1)).toBe('/p/7?file=12&line=40');
  });

  it('without a known file there is only the log link', () => {
    renderInApp(<SystemRow message={failing({ firstError: null })} merged={[]} now={NOW} />, { path: '/c/1/t/3' });
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['查看日志']);
  });
});

describe('chips and cards in words, not ids or wireframe brackets', () => {
  it('the comment digest links 查看 (no brackets, also in its accessible name)', () => {
    const system = { type: 'comments_digest', projectId: 7, userId: 2, action: 'added', count: 1, threadIds: [5], sections: ['1 Method'], rev: 1 } as unknown as SystemEvent;
    renderInApp(<SystemRow message={message(2, 3, { kind: 'system', authorId: null, body: '', system })} merged={[]} now={NOW} />);
    expect(screen.getByRole('link', { name: '查看' })).toBeTruthy();
    expect(screen.queryByText(/\[查看\]/)).toBeNull();
    expect(document.body.textContent).toContain('§1 Method');
  });

  it('a new paper names its template as the new-paper dialog does', () => {
    const system: SystemEvent = { type: 'project_created', projectId: 7, by: 2, template: 'article-zh' };
    renderInApp(<SystemRow message={message(3, 3, { kind: 'system', authorId: null, body: '', system })} merged={[]} topicTitle="综述" now={NOW} />);
    expect(screen.getByText(/模板 中文文章 · Bob 创建/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('article-zh');
  });
});
