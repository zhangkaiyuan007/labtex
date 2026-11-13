// 访问令牌 of /settings (DESIGN §2.9; ARCH §4.4 #104–106, §7.6, §7.7): personal access tokens for git over
// HTTPS and for MCP clients (Claude Code, Codex). The table lists the live ones — 名称 / 权限 / 创建 / 最后使用 /
// [吊销]; [新建令牌] opens a dialog: a name and the scopes, then the secret, shown this once, with what to paste
// where (git, Claude Code, Codex).

import { claudeMcpCommand, codexMcpCommands, gitCloneCommand, type AccessTokenView, type TokenScope } from '@labtex/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, apiWith } from '../../../app/api.ts';
import { qk } from '../../../app/query.ts';
import { Button, Dialog, IconButton, Input, Skeleton, toast, Tooltip } from '../../../app/ui/index.ts';
import { copyText, messageOf } from '../shared/errors.ts';
import { formatDateTime, formatRelative } from '../shared/format.ts';
import { PageSection } from '../shared/PageShell.tsx';

export const SCOPE_LABELS: Readonly<Record<TokenScope, { name: string; help: string }>> = {
  'git:read': { name: 'Git 拉取', help: 'git clone、git pull' },
  'git:write': { name: 'Git 推送', help: 'git push，包含拉取' },
  mcp: { name: 'MCP', help: '让 Claude Code、Codex 读写你能访问的论文' },
};
const SCOPES: readonly TokenScope[] = ['git:read', 'git:write', 'mcp'];

function scopeNames(scopes: readonly TokenScope[]): string {
  // git:write includes git:read; listing both would read as two different things.
  const shown = scopes.includes('git:write') ? scopes.filter(s => s !== 'git:read') : scopes;
  return shown.map(s => SCOPE_LABELS[s].name).join('、');
}

export function TokensSection() {
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const query = useQuery({
    queryKey: qk.tokens(),
    queryFn: async ({ signal }): Promise<AccessTokenView[]> => (await apiWith('GET /api/me/tokens', {}, { signal })).tokens,
  });
  const revoke = useMutation({
    mutationFn: (t: AccessTokenView) => api('DELETE /api/me/tokens/:tokenId', { tokenId: t.id }),
    onSuccess: (_res, t) => {
      qc.setQueryData<AccessTokenView[]>(qk.tokens(), list => list?.filter(x => x.id !== t.id));
      toast({ message: `已吊销「${t.name}」` });
    },
    onError: err => toast({ message: messageOf(err), kind: 'error' }),
  });

  return (
    <PageSection
      id="tokens"
      title="访问令牌"
      description="在自己电脑上用 git 拉取、推送论文，或者让 Claude Code、Codex 直接读写论文时，用令牌代替密码。令牌的权限不会超过你自己。"
      actions={<Button size="sm" onClick={() => setCreating(true)} data-testid="tokens-new">新建令牌</Button>}
    >
      {query.isPending ? (
        <Skeleton lines={2} label="正在加载访问令牌" />
      ) : query.isError ? (
        <p className="lt-pageshell-note" role="alert">{messageOf(query.error)}</p>
      ) : query.data.length === 0 ? (
        <p className="lt-pageshell-note">还没有令牌。</p>
      ) : (
        <div className="lt-table-scroll">
          <table className="lt-table" data-testid="settings-tokens">
            <thead>
              <tr>
                <th scope="col">名称</th>
                <th scope="col">权限</th>
                <th scope="col">创建时间</th>
                <th scope="col">最后使用</th>
                <th scope="col"><span className="lt-visually-hidden">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {query.data.map(t => (
                <tr key={t.id} data-testid={`token-${t.id}`}>
                  <td>{t.name}</td>
                  <td>{scopeNames(t.scopes)}</td>
                  <td className="lt-tabular">{formatDateTime(t.createdAt).slice(0, 16)}</td>
                  <td>
                    {t.lastUsedAt === null ? '从未' : (
                      <Tooltip content={formatDateTime(t.lastUsedAt)}>
                        <span tabIndex={0}>{formatRelative(t.lastUsedAt)}</span>
                      </Tooltip>
                    )}
                  </td>
                  <td>
                    <Button size="sm" variant="ghost" loading={revoke.isPending && revoke.variables?.id === t.id} onClick={() => revoke.mutate(t)}>
                      吊销
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creating && <NewTokenDialog onClose={() => setCreating(false)} />}
    </PageSection>
  );
}

function NewTokenDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ReadonlySet<TokenScope>>(new Set(['git:write', 'mcp']));
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ token: AccessTokenView; secret: string } | null>(null);
  const create = useMutation({
    mutationFn: () => api('POST /api/me/tokens', {}, { name: name.trim(), scopes: SCOPES.filter(s => scopes.has(s)) }),
    onSuccess: res => {
      qc.setQueryData<AccessTokenView[]>(qk.tokens(), list => [res.token, ...(list ?? [])]);
      setCreated(res);
    },
    onError: err => setError(messageOf(err)),
  });

  const toggle = (s: TokenScope) => setScopes(prev => {
    const next = new Set(prev);
    if (next.has(s)) next.delete(s);
    else next.add(s);
    return next;
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() === '') return setError('给令牌起个名字，比如"实验室台式机"');
    if (scopes.size === 0) return setError('至少选一项权限');
    setError(null);
    create.mutate();
  };

  if (created) {
    return (
      <Dialog open onClose={onClose} title={`令牌「${created.token.name}」`} size="md" data-testid="token-created"
        footer={<Button variant="primary" onClick={onClose}>完成</Button>}>
        <p className="lt-token-warning">令牌只显示这一次，关掉后就看不到了。请现在复制保存。</p>
        <Snippet label="令牌" text={created.secret} testId="token-secret" />
        <TokenUsage secret={created.secret} scopes={created.token.scopes} />
      </Dialog>
    );
  }

  return (
    <Dialog open onClose={onClose} title="新建访问令牌" size="sm" data-testid="token-new-dialog"
      footer={(
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" type="submit" form="lt-token-form" loading={create.isPending}>创建</Button>
        </>
      )}>
      <form id="lt-token-form" className="lt-token-form" onSubmit={submit} noValidate>
        <label className="lt-token-field">
          <span>名称</span>
          <Input value={name} maxLength={64} autoFocus placeholder="比如：我的笔记本" onChange={e => setName(e.target.value)} />
        </label>
        <fieldset className="lt-token-scopes">
          <legend>权限</legend>
          {SCOPES.map(s => (
            <label key={s} className="lt-token-scope">
              <input type="checkbox" checked={scopes.has(s) || (s === 'git:read' && scopes.has('git:write'))}
                disabled={s === 'git:read' && scopes.has('git:write')} onChange={() => toggle(s)} />
              <span className="lt-token-scope-name">{SCOPE_LABELS[s].name}</span>
              <span className="lt-token-scope-help">{SCOPE_LABELS[s].help}</span>
            </label>
          ))}
        </fieldset>
        {error && <p className="lt-token-error" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}

/** What to paste where, for the scopes the token has. */
function TokenUsage({ secret, scopes }: { secret: string; scopes: readonly TokenScope[] }) {
  const origin = location.origin;
  const git = scopes.includes('git:read') || scopes.includes('git:write');
  return (
    <div className="lt-token-usage">
      {git && (
        <section>
          <h3>Git</h3>
          <p>每篇论文的地址在论文菜单「Git」里。克隆时用户名随便填，密码填这个令牌：</p>
          <Snippet label="Git" text={gitCloneCommand(origin, '<论文编号>')} />
        </section>
      )}
      {scopes.includes('mcp') && (
        <>
          <section>
            <h3>Claude Code</h3>
            <Snippet label="Claude Code" text={claudeMcpCommand(origin, secret)} />
          </section>
          <section>
            <h3>Codex</h3>
            <p>先把令牌放进环境变量（写进 shell 配置文件），再添加：</p>
            <Snippet label="Codex 环境变量" text={codexMcpCommands(origin, secret)[0]} />
            <Snippet label="Codex" text={codexMcpCommands(origin, secret)[1]} />
            <p>Codex 每次改论文前会请你确认；想免确认，在 <code>~/.codex/config.toml</code> 的 <code>[mcp_servers.labtex]</code> 下加一行 <code>default_tools_approval_mode = "approve"</code>。</p>
          </section>
        </>
      )}
    </div>
  );
}

function Snippet({ label, text, testId }: { label: string; text: string; testId?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (await copyText(text)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } else {
      toast({ message: '复制失败，请手动选中复制', kind: 'error' });
    }
  };
  return (
    <div className="lt-token-snippet">
      <code data-testid={testId}>{text}</code>
      <IconButton size="sm" label={copied ? '已复制' : `复制${label}`} icon={copied ? <Check /> : <Copy />} onClick={() => void copy()} />
    </div>
  );
}
