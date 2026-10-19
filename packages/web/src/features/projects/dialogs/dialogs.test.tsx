// The projects dialogs (DESIGN §2.8, §2.11, §2.12): new paper from a template or a zip, the settings with
// their per-field permissions (only changed fields are sent; read-only text without the permission), and
// sharing — what owners, editors and viewers each get.

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { qk } from '../../../app/query.ts';
import { T } from '../../../app/testids.ts';
import { channel } from '../../../app/testing/fixtures.ts';
import { clearToasts } from '../../../app/ui/index.ts';
import { apiError, detail, newQueryClient, renderUi, signIn, stubApi } from '../test-helpers.tsx';
import { NewProjectDialog } from './NewProjectDialog.tsx';
import { ProjectSettingsDialog } from './ProjectSettingsDialog.tsx';
import { ShareDialog } from './ShareDialog.tsx';

vi.mock('../../auth/index.ts', () => ({
  InviteLinkSection: ({ kind, targetId }: { kind: string; targetId: number }) => <div data-testid="invite-links">{`${kind}:${targetId}`}</div>,
}));

const P = 7;
const CHANNELS = [channel(10, 'acl-2027'), channel(11, 'reading', { myRole: null }), channel(12, 'old', { archived: true })];

beforeEach(() => signIn());
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => clearToasts());
});

function withProject(over: Parameters<typeof detail>[1] = {}) {
  const qc = newQueryClient();
  qc.setQueryData(qk.project(P), detail(P, over));
  qc.setQueryData(qk.channels(), CHANNELS);
  return qc;
}

describe('NewProjectDialog', () => {
  test('a template into a channel I can post in, then into the new paper', async () => {
    const api = stubApi({ 'GET /api/channels': { channels: CHANNELS }, 'POST /api/projects': { project: detail(42, { name: '主稿' }) } });
    const onClose = vi.fn();
    const { loc } = renderUi(<NewProjectDialog defaultChannelId={null} onClose={onClose} />);
    const channelSelect = await screen.findByLabelText('所属频道');
    await waitFor(() => expect([...channelSelect.querySelectorAll('option')].map(o => o.textContent)).toEqual(['# acl-2027']));
    expect((screen.getByRole('radio', { name: /英文文章/ }) as HTMLInputElement).checked).toBe(true);
    const create = screen.getByRole('button', { name: '创建' });
    expect(create.hasAttribute('disabled')).toBe(true);   // no name yet
    fireEvent.change(screen.getByTestId(T.projectName), { target: { value: '  主稿 ' } });
    fireEvent.click(screen.getByRole('radio', { name: /中文文章/ }));
    fireEvent.click(create);
    await waitFor(() => expect(loc.history?.at(-1)).toBe('/p/42'));
    expect(api.calls.find(c => c.key === 'POST /api/projects')!.json).toEqual({ name: '主稿', channelId: 10, template: 'article-zh' });
    expect(onClose).toHaveBeenCalled();
  });

  test('the project limit disables [创建] and says why', async () => {
    stubApi({ 'GET /api/channels': { channels: CHANNELS }, 'POST /api/projects': apiError(403, 'limit_reached', '已达管理员设定的上限（3 个）', { limit: 3 }) });
    renderUi(<NewProjectDialog defaultChannelId={10} onClose={() => {}} />);
    fireEvent.change(await screen.findByTestId(T.projectName), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByText('已达管理员设定的上限（3 个）')).toBeTruthy();
    expect(screen.getByRole('button', { name: '创建' }).hasAttribute('disabled')).toBe(true);
  });

  test('a zip: named after the archive, templates off, sent as a form; the server\'s refusal under the drop zone', async () => {
    const api = stubApi({
      'GET /api/channels': { channels: CHANNELS },
      'POST /api/projects/import': apiError(422, 'invalid', '压缩包里有符号链接：link', { problem: 'symlink' }),
    });
    renderUi(<NewProjectDialog defaultChannelId={10} onClose={() => {}} />);
    await screen.findByTestId(T.projectName);
    const zip = new File([new Uint8Array([0x50, 0x4b, 3, 4])], '会议论文.zip', { type: 'application/zip' });
    fireEvent.change(screen.getByTestId('import-zip-input'), { target: { files: [zip] } });
    expect((screen.getByTestId(T.projectName) as HTMLInputElement).value).toBe('会议论文');
    expect(screen.getByRole('group', { name: '模板' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('会议论文.zip')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByText('压缩包里有符号链接：link')).toBeTruthy();
    const form = api.calls.find(c => c.key === 'POST /api/projects/import')!.form!;
    expect([form.get('name'), form.get('channelId'), (form.get('file') as File).name]).toEqual(['会议论文', '10', '会议论文.zip']);
  });

  test('only .zip files are taken; guests cannot create papers', async () => {
    stubApi({ 'GET /api/channels': { channels: CHANNELS } });
    const { unmount } = renderUi(<NewProjectDialog defaultChannelId={10} onClose={() => {}} />);
    await screen.findByTestId(T.projectName);
    fireEvent.change(screen.getByTestId('import-zip-input'), { target: { files: [new File(['x'], 'paper.tar.gz')] } });
    expect(screen.getByText('只能导入 .zip 压缩包')).toBeTruthy();
    unmount();
    signIn({ siteRole: 'guest' });
    renderUi(<NewProjectDialog defaultChannelId={10} onClose={() => {}} />);
    expect(await screen.findByText('访客不能新建论文。')).toBeTruthy();
  });
});

describe('ProjectSettingsDialog', () => {
  test('an editor changes compile settings; only the changed fields go out; name and channel are read-only text', async () => {
    const api = stubApi({ [`PATCH /api/projects/${P}`]: ({ json }: { json: object }) => ({ project: { ...detail(P, { myRole: 'editor' }), settings: { ...detail(P).settings, ...json } } }) });
    const onClose = vi.fn();
    renderUi(<ProjectSettingsDialog projectId={P} onClose={onClose} />, { qc: withProject({ myRole: 'editor' }) });
    const dialog = await screen.findByRole('dialog', { name: '论文设置' });
    expect(within(dialog).queryByLabelText('名称')).toBeNull();
    expect(within(dialog).getByText(`论文 ${P}`)).toBeTruthy();
    expect(within(dialog).getByText('# acl-2027')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('引擎'), { target: { value: 'xelatex' } });
    fireEvent.click(within(dialog).getByRole('switch', { name: '自动编译' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.calls.map(c => [c.key, c.json])).toEqual([[`PATCH /api/projects/${P}`, { compiler: 'xelatex', autoCompile: false }]]);
    expect(within(dialog).queryByText('危险操作')).toBeNull();
  });

  test('the owner picks the channel members\' default from the two-line role menu', async () => {
    const api = stubApi({ [`PATCH /api/projects/${P}`]: ({ json }: { json: object }) => ({ project: { ...detail(P), settings: { ...detail(P).settings, ...json } } }) });
    const onClose = vi.fn();
    renderUi(<ProjectSettingsDialog projectId={P} onClose={onClose} />, { qc: withProject() });
    const dialog = await screen.findByRole('dialog', { name: '论文设置' });
    fireEvent.click(within(dialog).getByRole('button', { name: '频道成员的默认权限：编辑' }));
    const menu = await screen.findByRole('menu', { name: '频道成员的默认权限' });
    expect(within(menu).getAllByRole('menuitemcheckbox').map(i => i.textContent)).toEqual([
      '无频道成员看不到这篇论文，只能看到在编辑的人数', '查看能看正文、PDF 和批注', '评论还能加批注', '编辑还能改正文和文件、编译',
    ]);
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: /^评论/ }));
    expect(within(dialog).getByText('还能加批注')).toBeTruthy();   // the hint follows the choice
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.calls.map(c => c.json)).toEqual([{ channelRole: 'commenter' }]);
  });

  test('viewers see text only and a [关闭]', async () => {
    renderUi(<ProjectSettingsDialog projectId={P} onClose={() => {}} />, { qc: withProject({ myRole: 'viewer' }) });
    const dialog = await screen.findByRole('dialog', { name: '论文设置' });
    expect(within(dialog).queryAllByRole('combobox')).toHaveLength(0);
    expect(within(dialog).queryAllByRole('switch')).toHaveLength(0);
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    expect(within(dialog).getAllByRole('button', { name: '关闭' }).map(b => b.textContent)).toContain('关闭');   // the footer's, besides ✕
    expect(within(dialog).queryByRole('button', { name: '保存' })).toBeNull();
  });

  test('the owner moves the main file into a directory with output.*: the conflicting files are listed', async () => {
    stubApi({ [`PATCH /api/projects/${P}`]: apiError(409, 'conflict', '新主文件所在目录里有保留的文件名（编译输出会覆盖它们）', { files: ['sections/output.pdf'] }) });
    renderUi(<ProjectSettingsDialog projectId={P} onClose={() => {}} />, { qc: withProject() });
    const dialog = await screen.findByRole('dialog', { name: '论文设置' });
    fireEvent.change(within(dialog).getByLabelText('主文件'), { target: { value: '3' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await within(dialog).findByText('新主文件所在目录里有保留的文件名：sections/output.pdf')).toBeTruthy();
  });

  test('an archived paper: everything read-only, [取消归档] still works', async () => {
    const api = stubApi({ [`PATCH /api/projects/${P}`]: { project: detail(P) } });
    renderUi(<ProjectSettingsDialog projectId={P} onClose={() => {}} />, { qc: withProject({ archived: true }) });
    const dialog = await screen.findByRole('dialog', { name: '论文设置' });
    expect(within(dialog).queryAllByRole('combobox')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消归档' }));
    await waitFor(() => expect(api.calls[0]?.json).toEqual({ archived: false }));
  });
});

describe('ShareDialog', () => {
  const members = [
    { userId: 1, role: 'owner' as const, source: 'explicit' as const },
    { userId: 3, role: 'commenter' as const, source: 'explicit' as const },
  ];

  test('the owner: add a person from the group, invite links, roles, the channel default', async () => {
    const api = stubApi({
      [`PUT /api/projects/${P}/members/2`]: { member: { userId: 2, role: 'commenter', source: 'explicit' } },
      [`GET /api/projects/${P}`]: { project: detail(P, { members: [...members, { userId: 2, role: 'commenter', source: 'explicit' }] }) },
      [`PATCH /api/projects/${P}`]: { project: detail(P, { members }) },
    });
    renderUi(<ShareDialog projectId={P} onClose={() => {}} />, { qc: withProject({ members }) });
    const dialog = await screen.findByRole('dialog', { name: `共享《论文 ${P}》` });
    expect(within(dialog).getByText('添加组内成员')).toBeTruthy();
    expect(await within(dialog).findByTestId('invite-links')).toHaveProperty('textContent', `project:${P}`);
    // The invite section (WP1) brings its own "邀请链接（发给组外的人）" heading: the dialog adds none.
    expect(within(dialog).queryByText('邀请链接（发给组外的人）')).toBeNull();
    const who = within(dialog).getByRole('combobox', { name: '输入名字或用户名' });
    fireEvent.change(who, { target: { value: '张' } });
    fireEvent.mouseDown(await within(dialog).findByRole('option', { name: /张三/ }));
    // The role menu (DESIGN §2.8): two-line items with what each role allows, the current one checked.
    fireEvent.click(within(dialog).getByRole('button', { name: '角色：编辑者' }));
    const roles = await screen.findByRole('menu', { name: '角色' });
    expect(within(roles).getAllByRole('menuitemcheckbox').map(i => [i.textContent, i.getAttribute('aria-checked')])).toEqual([
      ['编辑者修改正文和文件、编译、解决批注、恢复历史版本', 'true'],
      ['评论者正文只读；可以加批注、回复批注', 'false'],
      ['查看者只能看正文、PDF 和批注', 'false'],
    ]);
    fireEvent.click(within(roles).getByRole('menuitemcheckbox', { name: /^评论者/ }));
    expect(within(dialog).getByRole('button', { name: '角色：评论者' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }));
    await waitFor(() => expect(api.calls.find(c => c.key === `PUT /api/projects/${P}/members/2`)?.json).toEqual({ role: 'commenter' }));
    expect(within(dialog).getByTestId('member-3').querySelector('.lt-member-sub')!.textContent).toContain(' · 访客');
    // A member's role and the channel default use the same picker.
    expect(within(dialog).getByRole('button', { name: `李四 的角色：评论者` })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '频道成员的默认权限：编辑' }));
    const channelRoles = await screen.findByRole('menu', { name: '频道成员的默认权限' });
    expect(within(channelRoles).getByText('频道成员看不到这篇论文，只能看到在编辑的人数')).toBeTruthy();
    fireEvent.click(within(channelRoles).getByRole('menuitemcheckbox', { name: /^查看/ }));
    await waitFor(() => expect(api.calls.find(c => c.key === `PATCH /api/projects/${P}`)?.json).toEqual({ channelRole: 'viewer' }));
  });

  test('an editor: invite links but no adding and no role changes; a viewer: the member list only', async () => {
    stubApi({});
    const { unmount } = renderUi(<ShareDialog projectId={P} onClose={() => {}} />, { qc: withProject({ myRole: 'editor', members }) });
    let dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByTestId('invite-links')).toBeTruthy();
    expect(within(dialog).queryByText('添加组内成员')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /的角色：/ })).toBeNull();
    unmount();
    renderUi(<ShareDialog projectId={P} onClose={() => {}} />, { qc: withProject({ myRole: 'viewer', members }) });
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByTestId('invite-links')).toBeNull();
    expect(within(dialog).getByText('成员（2）')).toBeTruthy();
    expect(within(dialog).queryAllByRole('combobox')).toHaveLength(0);
  });

  test('the collaborator limit disables adding and links', async () => {
    signIn();
    const { useSession } = await import('../../../app/stores/session.ts');
    const s = useSession.getState();
    useSession.setState({ publicSettings: { ...s.publicSettings!, limits: { ...s.publicSettings!.limits, maxCollaboratorsPerProject: 1 } } });
    stubApi({});
    renderUi(<ShareDialog projectId={P} onClose={() => {}} />, { qc: withProject({ members }) });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('1 / 1 位协作者（不含频道成员）')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '添加' }).hasAttribute('disabled')).toBe(true);
    expect(within(dialog).queryByTestId('invite-links')).toBeNull();
    expect(within(dialog).getAllByText('邀请链接（发给组外的人）')).toHaveLength(1);
  });
});
