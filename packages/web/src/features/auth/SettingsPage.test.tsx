// /settings (DESIGN §2.9 个人设置): profile, colour, password, devices, every EditorPrefs field, the personal
// dictionary, notifications.

import {
  claudeMcpCommand, codexMcpCommands, DEFAULT_EDITOR_PREFS, gitCloneCommand, type AccessTokenView, type EditorPrefs, type Me, type SessionView,
} from '@labtex/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useSession } from '../../app/stores/session.ts';
import { channel } from '../../app/testing/fixtures.ts';
import { SettingsPage } from './SettingsPage.tsx';
import { apiError, fakeServer, findToast, renderWithApp, signIn, teardown } from './test-support.tsx';

const NOW = new Date(2026, 9, 15, 15, 0).getTime();
const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

let user: Me;
let words: string[];
let sessions: SessionView[];
let tokens: AccessTokenView[];

function serve() {
  return fakeServer({
    'PATCH /api/me': ({ body }) => {
      const b = body as Partial<Me> & { editorPrefs?: Partial<EditorPrefs> };
      user = { ...user, ...b, editorPrefs: { ...user.editorPrefs, ...b.editorPrefs } } as Me;
      return { user };
    },
    'GET /api/me/sessions': () => ({ sessions }),
    'DELETE /api/me/sessions/:sessionId': ({ params }) => {
      sessions = sessions.filter(s => s.id !== Number(params.sessionId));
      return { ok: true };
    },
    'POST /api/me/password': { ok: true },
    'GET /api/me/tokens': () => ({ tokens }),
    'POST /api/me/tokens': ({ body }) => {
      const b = body as { name: string; scopes: AccessTokenView['scopes'] };
      const token: AccessTokenView = { id: 31, name: b.name, scopes: b.scopes, createdAt: NOW, lastUsedAt: null };
      tokens = [token, ...tokens];
      return { token, secret: `ltx_${'s'.repeat(43)}` };
    },
    'DELETE /api/me/tokens/:tokenId': ({ params }) => {
      tokens = tokens.filter(t => t.id !== Number(params.tokenId));
      return { ok: true };
    },
    'GET /api/me/dictionary': () => ({ words }),
    'PUT /api/me/dictionary/:word': ({ params }) => {
      if (!words.includes(params.word!)) words = [...words, params.word!].sort();
      return { ok: true };
    },
    'DELETE /api/me/dictionary/:word': ({ params }) => {
      words = words.filter(w => w !== params.word);
      return { ok: true };
    },
    'GET /api/channels': {
      channels: [
        channel(3, 'acl-2027', { notify: 'all' }), channel(4, 'reading', { notify: 'mentions' }), channel(5, 'public-not-joined', { myRole: null }),
      ],
    },
    'PATCH /api/channels/:channelId/notify': { ok: true },
  });
}

const row = (label: string) => screen.getByText(label, { selector: '.lt-setting-label' }).closest('.lt-setting-row') as HTMLElement;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  words = ['labtex', 'overleaf'];
  sessions = [
    { id: 11, current: true, userAgent: CHROME, ip: '203.0.113.7', createdAt: NOW - 86_400_000, lastUsedAt: NOW - 30_000 },
    { id: 12, current: false, userAgent: IPHONE, ip: '198.51.100.20', createdAt: NOW - 5 * 86_400_000, lastUsedAt: NOW - 3 * 3_600_000 },
  ];
  tokens = [{ id: 30, name: '台式机', scopes: ['git:read', 'git:write'], createdAt: NOW - 86_400_000, lastUsedAt: null }];
  user = signIn({ displayName: '张三', email: 'zhang@example.org', colorIndex: 2, editorPrefs: { ...DEFAULT_EDITOR_PREFS } });
});
afterEach(() => {
  vi.useRealTimers();
  teardown();
});

describe('SettingsPage', () => {
  test('all of DESIGN’s sections', async () => {
    serve();
    renderWithApp(<SettingsPage />);
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent))
      .toEqual(['资料', '密码', '登录设备', '访问令牌', '外观', '编辑器', '编译', '聊天', '通知']);
    await screen.findByText('2 个词');
  });

  test('access tokens: listed without secrets; a new one shows its secret once with git, Claude Code and Codex lines; revoke', async () => {
    const server = serve();
    renderWithApp(<SettingsPage />);
    const table = await screen.findByTestId('settings-tokens');
    // git:write includes git:read: one name, not two.
    expect(within(table).getByTestId('token-30').textContent).toContain('Git 推送');
    expect(within(table).getByTestId('token-30').textContent).not.toContain('Git 拉取');
    expect(within(table).getByText('从未')).toBeTruthy();

    fireEvent.click(screen.getByTestId('tokens-new'));
    const dialog = await screen.findByTestId('token-new-dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '创建' }));
    expect(within(dialog).getByRole('alert').textContent).toContain('起个名字');
    fireEvent.change(within(dialog).getByPlaceholderText('比如：我的笔记本'), { target: { value: '笔记本' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '创建' }));
    const created = await screen.findByTestId('token-created');
    expect(server.callsTo('POST /api/me/tokens').map(c => c.body)).toEqual([{ name: '笔记本', scopes: ['git:write', 'mcp'] }]);
    expect(within(created).getByTestId('token-secret').textContent).toBe(`ltx_${'s'.repeat(43)}`);
    const text = created.textContent ?? '';
    const secret = `ltx_${'s'.repeat(43)}`;
    expect(text).toContain(gitCloneCommand(location.origin, '<论文编号>'));
    expect(text).toContain(claudeMcpCommand(location.origin, secret));
    for (const line of codexMcpCommands(location.origin, secret)) expect(text).toContain(line);
    fireEvent.click(within(created).getByRole('button', { name: '完成' }));
    await waitFor(() => expect(screen.queryByTestId('token-created')).toBeNull());

    fireEvent.click(within(screen.getByTestId('token-30')).getByRole('button', { name: '吊销' }));
    await findToast('已吊销「台式机」');
    expect(server.callsTo('DELETE /api/me/tokens/:tokenId').map(c => c.path)).toEqual(['/api/me/tokens/30']);
    expect(screen.queryByTestId('token-30')).toBeNull();
    expect(screen.getByTestId('token-31')).toBeTruthy();
  });

  test('profile: name and e-mail are saved with [保存]; an empty e-mail is sent as null', async () => {
    const server = serve();
    renderWithApp(<SettingsPage />);
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    fireEvent.change(screen.getByLabelText('显示名'), { target: { value: ' 张三丰 ' } });
    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await findToast('已保存');
    expect(server.callsTo('PATCH /api/me').map(c => c.body)).toEqual([{ displayName: '张三丰', email: null }]);
    expect(useSession.getState().me).toMatchObject({ displayName: '张三丰', email: null });
    await waitFor(() => expect(screen.queryByRole('button', { name: '保存' })).toBeNull());
  });

  test('profile: a bad e-mail stays local', async () => {
    const server = serve();
    renderWithApp(<SettingsPage />);
    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'not-an-address' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.getByText('邮箱格式不对')).toBeTruthy();
    expect(server.callsTo('PATCH /api/me')).toEqual([]);
  });

  test('my colour applies on pick', async () => {
    const server = serve();
    renderWithApp(<SettingsPage />);
    const group = screen.getByRole('radiogroup', { name: '我的颜色' });
    expect(within(group).getByRole('radio', { name: '琥珀' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(group).getByRole('radio', { name: '紫' }));
    expect(useSession.getState().me?.colorIndex).toBe(6);
    await waitFor(() => expect(server.callsTo('PATCH /api/me').map(c => c.body)).toEqual([{ colorIndex: 6 }]));
  });

  test('preferences: one field per request, applied before the answer, every EditorPrefs field reachable', async () => {
    const server = serve();
    renderWithApp(<SettingsPage />);
    fireEvent.click(within(row('主题')).getByRole('radio', { name: '暗' }));
    expect(useSession.getState().me?.editorPrefs.theme).toBe('dark');
    fireEvent.click(within(row('减少动效')).getByRole('radio', { name: '减少' }));
    fireEvent.change(screen.getByLabelText('编辑器配色'), { target: { value: 'light' } });
    fireEvent.change(screen.getByLabelText('字号'), { target: { value: '16' } });
    fireEvent.change(screen.getByLabelText('行高'), { target: { value: 'wide' } });
    // D9: no Vim option (no CodeMirror Vim package is installed).
    expect([...(screen.getByLabelText('键位') as HTMLSelectElement).options].map(o => [o.value, o.text])).toEqual([['default', '默认'], ['emacs', 'Emacs']]);
    fireEvent.change(screen.getByLabelText('键位'), { target: { value: 'emacs' } });
    fireEvent.change(screen.getByLabelText('拼写检查'), { target: { value: 'off' } });
    fireEvent.click(screen.getByLabelText('显示别人最近插入的文字淡色底'));
    fireEvent.click(screen.getByLabelText('我开着 PDF 时触发自动编译'));
    fireEvent.change(screen.getByLabelText('发送键'), { target: { value: 'mod' } });
    await waitFor(() => expect(server.callsTo('PATCH /api/me')).toHaveLength(10));
    expect(server.callsTo('PATCH /api/me').map(c => c.body)).toEqual([
      { editorPrefs: { theme: 'dark' } }, { editorPrefs: { motion: 'reduce' } }, { editorPrefs: { editorTheme: 'light' } },
      { editorPrefs: { fontSize: 16 } }, { editorPrefs: { lineHeight: 'wide' } }, { editorPrefs: { keymap: 'emacs' } },
      { editorPrefs: { spellLang: 'off' } }, { editorPrefs: { showRecentEdits: false } }, { editorPrefs: { autoCompileTrigger: false } },
      { editorPrefs: { sendOnEnter: false } },
    ]);
    await waitFor(() => expect(useSession.getState().me?.editorPrefs).toEqual({
      fontSize: 16, lineHeight: 'wide', keymap: 'emacs', spellLang: 'off', theme: 'dark', editorTheme: 'light', motion: 'reduce',
      showRecentEdits: false, autoCompileTrigger: false, sendOnEnter: false,
    } satisfies EditorPrefs));
  });

  test('a failed preference is put back', async () => {
    const server = serve();
    server.on('PATCH /api/me', apiError(500, 'internal', '服务器内部错误'));
    renderWithApp(<SettingsPage />);
    fireEvent.change(screen.getByLabelText('字号'), { target: { value: '20' } });
    expect(useSession.getState().me?.editorPrefs.fontSize).toBe(20);
    await findToast('服务器内部错误');
    expect(useSession.getState().me?.editorPrefs.fontSize).toBe(14);
  });

  test('devices: this one is 本机 without [退出]; another can be signed out', async () => {
    const server = serve();
    renderWithApp(<SettingsPage />);
    const table = await screen.findByTestId('settings-sessions');
    const cells = (id: number) => within(within(table).getByTestId(`session-${id}`)).getAllByRole('cell').map(c => c.textContent);
    expect(cells(11)).toEqual(['Chrome · Linux', '203.0.113.7', '2026-10-14 15:00', '刚刚', '本机']);
    expect(cells(12)).toEqual(['Safari · iOS', '198.51.100.20', '2026-10-10 15:00', '3 小时前', '退出']);
    fireEvent.click(within(within(table).getByTestId('session-12')).getByRole('button', { name: '退出' }));
    await findToast('已退出 Safari · iOS');
    expect(server.callsTo('DELETE /api/me/sessions/:sessionId').map(c => c.path)).toEqual(['/api/me/sessions/12']);
    expect(within(table).queryByTestId('session-12')).toBeNull();
  });

  test('password: the dialog changes it and refreshes the devices', async () => {
    const server = serve();
    renderWithApp(<SettingsPage />);
    await screen.findByTestId('settings-sessions');
    fireEvent.click(screen.getByRole('button', { name: '修改密码' }));
    const dialog = await screen.findByRole('dialog', { name: '修改密码' });
    fireEvent.change(within(dialog).getByLabelText('当前密码'), { target: { value: 'old password 1' } });
    fireEvent.change(within(dialog).getByLabelText('新密码'), { target: { value: 'new password 22' } });
    fireEvent.change(within(dialog).getByLabelText('确认新密码'), { target: { value: 'new password 22' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '修改密码' }));
    await findToast('密码已修改，其他设备上的登录已退出');
    expect(server.callsTo('POST /api/me/password')[0]!.body).toEqual({ oldPassword: 'old password 1', newPassword: 'new password 22' });
    await waitFor(() => expect(server.callsTo('GET /api/me/sessions')).toHaveLength(2));
  });

  test('dictionary: add (announced to the editors), remove, refuse spaces', async () => {
    const server = serve();
    const posted: unknown[] = [];
    vi.stubGlobal('BroadcastChannel', class {
      readonly name: string;
      constructor(name: string) { this.name = name; }
      postMessage(m: unknown) { posted.push([this.name, m]); }
      close() {}
    });
    renderWithApp(<SettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: '管理' }));
    const dialog = await screen.findByRole('dialog', { name: '个人词典' });
    expect(within(dialog).getAllByRole('listitem').map(li => li.textContent)).toEqual(['labtex', 'overleaf']);

    fireEvent.change(within(dialog).getByLabelText('添加单词'), { target: { value: 'two words' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }));
    expect(within(dialog).getByText('一次加一个词，不能有空格')).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText('添加单词'), { target: { value: 'hocuspocus' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }));
    await within(dialog).findByText('hocuspocus');
    expect(posted).toEqual([['lt-spelling', { type: 'learned', word: 'hocuspocus' }]]);

    fireEvent.click(within(dialog).getByRole('button', { name: '删除 labtex' }));
    await waitFor(() => expect(within(dialog).queryByText('labtex')).toBeNull());
    expect(server.calls.filter(c => c.method !== 'GET').map(c => [c.method, c.path]))
      .toEqual([['PUT', '/api/me/dictionary/hocuspocus'], ['DELETE', '/api/me/dictionary/labtex']]);
    expect(screen.getByText('2 个词')).toBeTruthy();
  });

  test('notifications: the permission state and one level per joined channel', async () => {
    const server = serve();
    vi.stubGlobal('Notification', Object.assign(function Notification() {}, { permission: 'denied' }));
    renderWithApp(<SettingsPage />);
    expect(within(row('桌面通知')).getByText('已拒绝')).toBeTruthy();
    expect(within(row('桌面通知')).getByText('请在浏览器的站点设置里打开')).toBeTruthy();
    const level = (await screen.findByLabelText('# acl-2027')) as HTMLSelectElement;
    expect(level.value).toBe('all');
    expect(screen.queryByLabelText('# public-not-joined')).toBeNull();
    fireEvent.change(screen.getByLabelText('# reading'), { target: { value: 'none' } });
    await waitFor(() => expect(server.callsTo('PATCH /api/channels/:channelId/notify')).toHaveLength(1));
    expect(server.callsTo('PATCH /api/channels/:channelId/notify').map(c => [c.path, c.body])).toEqual([['/api/channels/4/notify', { notify: 'none' }]]);
    expect((screen.getByLabelText('# reading') as HTMLSelectElement).value).toBe('none');
  });

  test('notifications: undecided offers [开启]', async () => {
    serve();
    const requestPermission = vi.fn(async () => 'granted' as const);
    vi.stubGlobal('Notification', Object.assign(function Notification() {}, { permission: 'default', requestPermission }));
    renderWithApp(<SettingsPage />);
    fireEvent.click(within(row('桌面通知')).getByRole('button', { name: '开启' }));
    await waitFor(() => expect(within(row('桌面通知')).getByText('已开启')).toBeTruthy());
    expect(requestPermission).toHaveBeenCalled();
  });
});
