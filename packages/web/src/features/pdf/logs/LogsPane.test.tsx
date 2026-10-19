// The log panel (DESIGN §2.6, §4.13; ARCH §8.6): entries from the summary log, ⌖ → EditorBus.openFile at the
// line with a flash, tabs by level, problems of the whole build, downloads of the files the build has.

import type { LogEntry, ParsedLog } from '@labtex/shared';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorBus } from '../../../app/contracts.ts';
import { T } from '../../../app/testids.ts';
import { build, PROJECT_ID, projectDetail } from '../test-fixtures.ts';
import { resetLogStoreForTests } from './log-data.ts';
import { buildProblem, LogsPane } from './LogsPane.tsx';

// The rule ids are the server's (shared/latex/log-rules.ts), as in a real log.json.
const entry = (over: Partial<LogEntry>): LogEntry => ({
  level: 'error', source: 'latex', message: 'Undefined control sequence.', path: 'main.tex', fileId: 101, line: 12,
  content: 'l.12 \\foo\n', raw: '', ruleId: 'hint_undefined_control_sequence', ...over,
});

const LOG: ParsedLog = {
  entries: [
    entry({}),
    entry({ message: 'Missing $ inserted.', path: 'sections/method.tex', fileId: 102, line: 214, ruleId: 'hint_missing_inserted' }),
    entry({ level: 'warning', message: "Citation `x' on page 1 undefined on input line 20.", line: 20, ruleId: 'hint_citation_on_page_undefined_on_input_line' }),
    entry({ level: 'warning', message: 'Font shape `OT1/cmr/m/n` undefined', path: '/usr/share/texmf/tex/latex/base/omsenc.def', fileId: null, line: 3, ruleId: undefined }),
    entry({ level: 'typesetting', message: 'Overfull \\hbox (1.2pt too wide) in paragraph at lines 3--4', line: 3, ruleId: undefined }),
    entry({ level: 'info', source: 'labtex', message: '预编译导言区已失效，本次未使用', path: null, fileId: null, line: null, ruleId: undefined }),
  ],
  errors: 2, warnings: 2, typesetting: 1, truncated: false, rawBytes: 4096,
};

function fakeBus(): EditorBus & { openFile: ReturnType<typeof vi.fn> } {
  return {
    openFile: vi.fn(), getCursor: () => null, onCursor: () => () => {}, getView: () => null, getSelection: () => null, sectionAt: () => null,
    requestCompile: vi.fn(), showInPdf: vi.fn(),
  } as EditorBus & { openFile: ReturnType<typeof vi.fn> };
}

let requests: string[];
beforeEach(() => {
  resetLogStoreForTests();
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      requests.push(url);
      const m = /entry=(\d+)/.exec(url);
      const body = m ? { ...LOG.entries[Number(m[1])]!, raw: `! raw text of entry ${m[1]}` } : LOG;
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function renderPane(over: { build?: ReturnType<typeof build>; bus?: EditorBus | null } = {}) {
  const b = over.build ?? build({ outcome: 'errors', errors: 2, warnings: 2 });
  const bus = over.bus === undefined ? fakeBus() : over.bus;
  render(
    <LogsPane projectId={PROJECT_ID} build={b} project={projectDetail()} bus={bus} pdfError={null} onRetryPdf={() => {}} canClearCache />,
  );
  return { b, bus };
}

describe('entries', () => {
  it('fetches the summary view and jumps to the line through the editor bus', async () => {
    const { b, bus } = renderPane();
    const first = await screen.findByTestId(T.logEntry(0));
    expect(requests[0]).toBe(`/api/projects/${PROJECT_ID}/builds/${b.buildId}/files/log.json?view=summary`);
    fireEvent.click(within(first).getByRole('button', { name: '跳到代码' }));
    expect(bus!.openFile).toHaveBeenCalledWith(101, { line: 12, flash: true });

    fireEvent.click(within(screen.getByTestId(T.logEntry(1))).getByRole('button', { name: '跳到代码' }));
    expect(bus!.openFile).toHaveBeenLastCalledWith(102, { line: 214, flash: true });
  });

  it('a click on the location line jumps too (as in Overleaf), without folding the card', async () => {
    const { bus } = renderPane();
    const first = await screen.findByTestId(T.logEntry(0));
    const toggle = within(first).getByRole('button', { expanded: true });
    fireEvent.click(within(first).getByText('main.tex，第 12 行', { exact: false }));
    expect(bus!.openFile).toHaveBeenCalledWith(101, { line: 12, flash: true });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('offers no jump for files outside the project or without a bus', async () => {
    renderPane();
    const pkg = await screen.findByTestId(T.logEntry(3));
    expect(within(pkg).queryByRole('button', { name: '跳到代码' })).toBeNull();
    // Its location line only toggles the card.
    const toggle = within(pkg).getByRole('button', { expanded: false });
    fireEvent.click(within(pkg).getByText('omsenc.def', { exact: false }));
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('has no jumps on the read-only page without an editor', async () => {
    renderPane({ bus: null });
    const first = await screen.findByTestId(T.logEntry(0));
    expect(within(first).queryByRole('button', { name: '跳到代码' })).toBeNull();
  });

  it('opens the first entry, loads an entry in full when it is expanded and shows the Chinese hint', async () => {
    const { b } = renderPane();
    const first = await screen.findByTestId(T.logEntry(0));
    expect(within(first).getByRole('button', { expanded: true })).toBeTruthy();
    expect(first.textContent).toContain('编译器不认识你用的某个命令');
    await waitFor(() => expect(requests).toContain(`/api/projects/${PROJECT_ID}/builds/${b.buildId}/files/log.json?entry=0`));
    await waitFor(() => expect(first.textContent).toContain('! raw text of entry 0'));

    const second = screen.getByTestId(T.logEntry(1));
    expect(requests.some(u => u.endsWith('entry=1'))).toBe(false);
    fireEvent.click(within(second).getByRole('button', { expanded: false }));
    await waitFor(() => expect(requests.some(u => u.endsWith('entry=1'))).toBe(true));
  });

  it('shows the path from the left edge with the line number', async () => {
    renderPane();
    const second = await screen.findByTestId(T.logEntry(1));
    expect(second.textContent).toContain('sections/method.tex，第 214 行');
  });
});

describe('tabs', () => {
  it('filters by level and counts each level', async () => {
    renderPane();
    await screen.findByTestId(T.logEntry(0));
    const tabs = screen.getByRole('tablist', { name: '日志分类' });
    expect(within(tabs).getByRole('tab', { name: /错误/ }).textContent).toContain('2');
    fireEvent.click(within(tabs).getByRole('tab', { name: /警告/ }));
    expect(screen.queryByTestId(T.logEntry(0))).toBeNull();
    expect(screen.getByTestId(T.logEntry(2))).toBeTruthy();
    expect(screen.getByTestId(T.logEntry(3))).toBeTruthy();
    fireEvent.click(within(tabs).getByRole('tab', { name: /排版/ }));
    expect(screen.getByTestId(T.logEntry(4))).toBeTruthy();
    expect(screen.queryByTestId(T.logEntry(2))).toBeNull();
  });

  it("puts labtex's own hints first in 全部", async () => {
    renderPane();
    await screen.findByTestId(T.logEntry(0));
    const body = screen.getByRole('tabpanel');
    expect(body.firstElementChild!.textContent).toContain('预编译导言区已失效，本次未使用');
  });
});

describe('whole-build problems and files', () => {
  it('words timeouts with the limit that was applied', () => {
    expect(buildProblem(build({ outcome: 'timeout', timeoutMs: 180_000, stage: 'full' }), projectDetail())).toBe('编译超过 180 秒被终止（管理员设置）');
    expect(buildProblem(build({ outcome: 'timeout', timeoutMs: 600_000, stage: 'full' }), projectDetail({}, { compileTimeoutMs: 600_000 }))).toBe(
      '编译超过 600 秒被终止（论文设置）',
    );
    expect(buildProblem(build({ outcome: 'failed', outcomeReason: 'oom', hasPdf: false }), projectDetail())).toBe('编译用的内存超过了上限，被终止了（管理员设置）');
    expect(buildProblem(build({ outcome: 'ok' }), projectDetail())).toBeNull();
  });

  it('shows a timeout above the entries', async () => {
    renderPane({ build: build({ outcome: 'timeout', hasPdf: false, timeoutMs: 60_000, stage: 'fast', errors: 0, warnings: 0 }) });
    expect(await screen.findByText('编译超过 60 秒被终止（管理员设置）')).toBeTruthy();
  });

  it('offers only the files the build has for download', async () => {
    renderPane({ build: build({ outcome: 'errors', errors: 2, artifacts: ['output.pdf', 'output.log', 'log.json', 'output.bbl'] }) });
    await screen.findByTestId(T.logEntry(0));
    fireEvent.click(screen.getByRole('button', { name: /下载输出文件/ }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitem').map(i => i.textContent)).toEqual(['PDF', '编译日志（.log）', '参考文献（.bbl）']);
  });
});
