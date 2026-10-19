// The admin "运行参数" form (DESIGN §2.9): generated from SETTINGS_META, ranges checked while typing, a save bar
// that collects the changes, the patch in stored units, "不限", server 422s back on the fields, boot facts.

import { type BootInfo, type DeepPartial, DEFAULT_RUNTIME_SETTINGS, mergeSettings, type RuntimeSettings, SETTINGS_META, type WorkerHealth } from '@labtex/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { apiError, fakeServer, findToast, renderWithApp, signIn, teardown } from '../test-support.tsx';
import { AdminSettings } from './AdminSettings.tsx';

const WORKER: WorkerHealth = {
  protocol: 1, workerId: 'w1', version: '0.1.0', startedAt: 0, engine: 'texlive', engineImpl: 'texlive-2026', rcHash: 'abc',
  compilers: ['pdflatex', 'xelatex', 'lualatex'], formatDump: ['pdflatex', 'xelatex'], slots: 6, busy: 0, formatBusy: 0,
  sandbox: 'bwrap', limiter: 'rlimit', warmProjects: 2, workRootFreeMb: 7000, maxWarmProjects: 32, maxProjectWorkMb: 512,
};
const boot = (worker: WorkerHealth | null = WORKER): BootInfo => ({
  workerUrl: 'http://127.0.0.1:3101', worker, dataDir: '/var/lib/labtex', nodeVersion: '24.16.0', sqliteVersion: '3.50.4',
  gitVersion: '2.51.0', version: '0.1.0',
});

let stored: RuntimeSettings;

function serve(worker: WorkerHealth | null = WORKER) {
  return fakeServer({
    'GET /api/admin/settings': () => ({ settings: stored, boot: boot(worker) }),
    'PATCH /api/admin/settings': ({ body }) => {
      stored = mergeSettings(stored, body as DeepPartial<RuntimeSettings>);
      return { settings: stored };
    },
  });
}

/** The control of a setting row, found through its label. */
const control = (label: string) => screen.getByLabelText(label);

beforeEach(() => {
  stored = structuredClone(DEFAULT_RUNTIME_SETTINGS) as RuntimeSettings;
  signIn({ siteRole: 'admin' });
});
afterEach(() => {
  teardown();
});

describe('AdminSettings', () => {
  test('one row per SETTINGS_META key, in four groups with anchors; values in display units', async () => {
    serve();
    renderWithApp(<AdminSettings />);
    await screen.findByRole('heading', { name: '编译' });
    for (const id of ['compile', 'limits', 'history', 'site']) expect(document.getElementById(`settings-${id}`)).toBeTruthy();
    for (const meta of Object.values(SETTINGS_META)) expect(screen.getByText(meta.label)).toBeTruthy();
    expect((control('预览编译超时') as HTMLInputElement).value).toBe('60');
    expect((control('持续编辑时最长快照间隔') as HTMLInputElement).value).toBe('10');
    expect(screen.getByText('改动从下一次编译开始生效。')).toBeTruthy();
    expect(screen.queryByRole('region', { name: '保存改动' })).toBeNull();
  });

  test('typing out of range shows the range and blocks saving; fixing it shows the change count', async () => {
    serve();
    renderWithApp(<AdminSettings />);
    const box = (await screen.findByLabelText('预览编译超时')) as HTMLInputElement;
    fireEvent.change(box, { target: { value: '0.2' } });
    expect(screen.getByText('范围 0.5–86 400 秒')).toBeTruthy();
    const bar = screen.getByRole('region', { name: '保存改动' });
    expect(within(bar).getByText('有 1 项超出范围，改好才能保存')).toBeTruthy();
    expect((within(bar).getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(box, { target: { value: '30' } });
    expect(screen.queryByText('范围 0.5–86 400 秒')).toBeNull();
    fireEvent.click(control('TikZ 缓存（memoize）'));
    expect(within(bar).getByText('有 2 项改动没保存')).toBeTruthy();
  });

  test('[保存] sends only the changes in stored units, then toasts and clears the bar', async () => {
    const server = serve();
    renderWithApp(<AdminSettings />);
    fireEvent.change(await screen.findByLabelText('预览编译超时'), { target: { value: '30' } });
    fireEvent.change(control('课题组名称'), { target: { value: ' 张老师课题组 ' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'lualatex' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await findToast('已保存 · 下一次编译生效');
    expect(server.callsTo('PATCH /api/admin/settings').map(c => c.body)).toEqual([
      { compile: { fastTimeoutMs: 30_000, allowedCompilers: ['pdflatex', 'xelatex'] }, site: { groupName: '张老师课题组' } },
    ]);
    expect(screen.queryByRole('region', { name: '保存改动' })).toBeNull();
    expect((control('预览编译超时') as HTMLInputElement).value).toBe('30');
  });

  test('[放弃] restores the stored values', async () => {
    serve();
    renderWithApp(<AdminSettings />);
    const box = (await screen.findByLabelText('完整编译超时')) as HTMLInputElement;
    fireEvent.change(box, { target: { value: '200' } });
    fireEvent.click(screen.getByRole('button', { name: '放弃' }));
    expect(box.value).toBe('180');
    expect(screen.queryByRole('region', { name: '保存改动' })).toBeNull();
  });

  test('"不限" submits 0 and disables the number box; unticking brings back a number to fill in', async () => {
    const server = serve();
    stored.limits.maxCollaboratorsPerProject = 10;
    renderWithApp(<AdminSettings />);
    const box = (await screen.findByLabelText('每个项目的协作者数')) as HTMLInputElement;
    const row = box.closest('.lt-setting-row') as HTMLElement;
    const unlimited = within(row).getByRole('checkbox', { name: '不限' }) as HTMLInputElement;
    expect(unlimited.checked).toBe(false);
    fireEvent.click(unlimited);
    expect(box.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await findToast('已保存 · 下一次编译生效');
    expect(server.callsTo('PATCH /api/admin/settings')[0]!.body).toEqual({ limits: { maxCollaboratorsPerProject: 0 } });

    const projects = (screen.getByLabelText('每人可创建的项目数') as HTMLInputElement);
    const projectsUnlimited = within(projects.closest('.lt-setting-row') as HTMLElement).getByRole('checkbox', { name: '不限' }) as HTMLInputElement;
    expect(projectsUnlimited.checked).toBe(true);
    fireEvent.click(projectsUnlimited);
    expect(projects.disabled).toBe(false);
    expect(projects.value).toBe('');
    expect(screen.getByText('请输入数字')).toBeTruthy();
  });

  test('the default compiler must be allowed; the select only offers allowed ones', async () => {
    serve();
    renderWithApp(<AdminSettings />);
    await screen.findByLabelText('新建论文的默认引擎');
    fireEvent.click(screen.getByRole('checkbox', { name: 'pdflatex' }));
    expect(screen.getByText('默认引擎必须在可用引擎里')).toBeTruthy();
    const select = control('新建论文的默认引擎') as HTMLSelectElement;
    expect([...select.options].map(o => o.textContent)).toEqual(['pdflatex（不可用）', 'xelatex', 'lualatex']);
    fireEvent.change(select, { target: { value: 'xelatex' } });
    expect(screen.queryByText('默认引擎必须在可用引擎里')).toBeNull();
  });

  test('a 422 from the server lands on the field', async () => {
    const server = serve();
    server.on('PATCH /api/admin/settings', apiError(422, 'invalid', '设置不合法', [{ path: ['compile', 'autoIdleMs'], message: '太短了' }]));
    renderWithApp(<AdminSettings />);
    fireEvent.change(await screen.findByLabelText('自动编译：空闲触发'), { target: { value: '200' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('太短了');
    await findToast('设置不合法');
  });

  test('read-only facts: the compile service (rlimit warned), the reported slots, "关于"', async () => {
    serve();
    renderWithApp(<AdminSettings />);
    const facts = await screen.findByTestId('admin-worker-facts');
    expect(within(facts).getByText('texlive-2026')).toBeTruthy();
    expect(within(facts).getByText('rlimit · 没有按作业的进程数和内存精确限制').getAttribute('data-tone')).toBe('warning');
    expect(within(facts).getByText('512 MB')).toBeTruthy();
    expect(within(facts).getByText('6.8 GB')).toBeTruthy();
    expect(screen.getByText('编译服务上报 6 个')).toBeTruthy();
    const about = screen.getByTestId('admin-about');
    expect(within(about).getByText('24.16.0')).toBeTruthy();
    expect(within(about).getByText('/var/lib/labtex')).toBeTruthy();
  });

  test('worker offline: "编译服务不在线"', async () => {
    serve(null);
    renderWithApp(<AdminSettings />);
    const facts = await screen.findByTestId('admin-worker-facts');
    expect(within(facts).getByText('编译服务不在线')).toBeTruthy();
    expect(screen.queryByText(/^编译服务上报 \d+ 个$/)).toBeNull();
  });

  test('load errors offer a retry', async () => {
    const server = fakeServer({ 'GET /api/admin/settings': apiError(500, 'internal', '服务器内部错误') });
    renderWithApp(<AdminSettings />);
    await screen.findByText('服务器内部错误');
    server.on('GET /api/admin/settings', () => ({ settings: stored, boot: boot() }));
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: '编译' })).toBeTruthy());
  });
});
