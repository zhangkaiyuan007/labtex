// ProjectSettingsDialog (DESIGN §2.12; ARCH §4.4 #52, #53): every field of ProjectSettings and the paper's
// name, channel, channel role and archive state, each editable only with its permission (§4.3) — read-only
// text otherwise, never a disabled control. Save sends the changed fields only; everyone online sees them
// through `project.settings`. An archived paper is read-only except for "取消归档".

import {
  can, HttpError,
  type ChannelProjectRole, type Compiler, type PatchProject, type ProjectDetail, type ShellEscape,
} from '@labtex/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { api } from '../../../app/api.ts';
import type { ProjectDialogProps } from '../../../app/contracts.ts';
import { links, navigate } from '../../../app/links.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Button, Dialog, Input, SegmentedControl, Spinner, Switch, toast } from '../../../app/ui/index.ts';
import { channelsQuery, postableChannels, putProject, useProject } from '../data.ts';
import { errorText } from '../hooks.ts';
import { Field, ReadOnlyValue, RolePicker, Select, type RoleOption } from './fields.tsx';

/** What the channel's members get by default, with what each allows (DESIGN §2.8, last row). */
export const CHANNEL_ROLE_OPTIONS: ReadonlyArray<RoleOption<ChannelProjectRole>> = [
  { value: 'none', label: '无', desc: '频道成员看不到这篇论文，只能看到在编辑的人数' },
  { value: 'viewer', label: '查看', desc: '能看正文、PDF 和批注' },
  { value: 'commenter', label: '评论', desc: '还能加批注' },
  { value: 'editor', label: '编辑', desc: '还能改正文和文件、编译' },
];

const SHELL_LABEL: Record<ShellEscape, string> = { off: '关', restricted: '受限', full: '完整' };

export function ProjectSettingsDialog({ projectId, onClose }: ProjectDialogProps) {
  const project = useProject(projectId);
  return project.data ? (
    <SettingsForm project={project.data} onClose={onClose} />
  ) : (
    <Dialog open onClose={onClose} title="论文设置" size="md">
      {project.isError ? <p className="lt-pfield-error">{errorText(project.error, '论文打不开')}</p> : <Spinner size={20} />}
    </Dialog>
  );
}

function SettingsForm({ project: p, onClose }: { project: ProjectDetail; onClose: () => void }) {
  const qc = useQueryClient();
  const ids = useId();
  const me = useSession(s => s.me);
  const site = useSession(s => s.publicSettings);
  const users = useSession(s => s.users);
  const channels = useQuery(channelsQuery());
  const [draft, setDraft] = useState<PatchProject>({});
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const ctx = { archived: p.archived };
  // An archived paper: only "取消归档" stays (DESIGN §2.12), although project.admin itself is still allowed.
  const isAdmin = can(p.myRole, 'project.admin', ctx) && !p.archived;
  const canCompile = can(p.myRole, 'settings.compile', ctx);
  const canFullShell = can(p.myRole, 'shell.full', ctx) && (site?.compile.allowFullShellEscape ?? false);
  const readOnly = !isAdmin && !canCompile;
  const v = { ...p.settings, name: p.name, channelId: p.channelId, ...draft };
  const set = (patch: PatchProject) => setDraft(d => ({ ...d, ...patch }));
  const changed = Object.keys(draft).length > 0;

  const channelOptions = useMemo(() => {
    const list = postableChannels(channels.data ?? [], me?.siteRole);
    return list.some(c => c.id === p.channelId) ? list : [...(channels.data ?? []).filter(c => c.id === p.channelId), ...list];
  }, [channels.data, me?.siteRole, p.channelId]);
  const channelName = (channels.data ?? []).find(c => c.id === v.channelId)?.name ?? `#${v.channelId}`;
  const texFiles = p.files.filter(f => f.kind === 'text' && /\.tex$/i.test(f.path));
  const mainPath = p.files.find(f => f.id === v.mainFileId)?.path ?? '未设置';
  const compilers: readonly Compiler[] = site?.compile.allowedCompilers ?? ['pdflatex', 'xelatex', 'lualatex'];
  const siteTimeout = Math.round((site?.compile.fullTimeoutMs ?? 180_000) / 1000);
  const maxTimeout = Math.round((site?.compile.maxProjectTimeoutMs ?? 600_000) / 1000);
  const timeoutS = v.compileTimeoutMs == null ? null : Math.round(v.compileTimeoutMs / 1000);
  const timeoutInvalid = timeoutS !== null && (!Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > maxTimeout);
  const includeOnly = v.includeOnly && v.includeOnly.length > 0
    ? `${v.includeOnly.join('、')}${v.includeOnlyBy ? `（${users.get(v.includeOnlyBy)?.displayName ?? '有人'}设置）` : ''}`
    : '全文';

  const save = async (patch: PatchProject = draft) => {
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    setBusy(true);
    setError(null);
    setConflicts(null);
    try {
      const { project } = await api('PATCH /api/projects/:projectId', { projectId: p.id }, patch);
      putProject(qc, project);
      setDraft({});
      onClose();
    } catch (e) {
      if (e instanceof HttpError && e.code === 'conflict' && Array.isArray((e.details as { files?: unknown } | null)?.files)) {
        setConflicts((e.details as { files: string[] }).files);
      }
      setError(errorText(e, '没有保存成功，请重试'));
    } finally {
      setBusy(false);
    }
  };

  const toggleArchive = async () => {
    setBusy(true);
    try {
      const { project } = await api('PATCH /api/projects/:projectId', { projectId: p.id }, { archived: !p.archived });
      putProject(qc, project);
      toast({ kind: 'success', message: project.archived ? '论文已归档，现在只读' : '论文已取消归档' });
    } catch (e) {
      toast({ kind: 'error', message: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const ro = (text: ReactNode) => <ReadOnlyValue>{text}</ReadOnlyValue>;

  return (
    <>
      <Dialog
        open={!deleting}
        onClose={onClose}
        title="论文设置"
        size="md"
        data-testid="project-settings-dialog"
        confirmClose={() => !changed || window.confirm('放弃没保存的修改？')}
        footer={
          readOnly || (p.archived && !changed) ? (
            <Button onClick={onClose}>关闭</Button>
          ) : (
            <>
              {error && <span className="lt-pfield-error" role="alert">{error}</span>}
              <Button onClick={onClose}>取消</Button>
              <Button variant="primary" loading={busy} disabled={!changed || timeoutInvalid} onClick={() => void save()}>保存</Button>
            </>
          )
        }
      >
        <section className="lt-psection">
          <h3 className="lt-psection-title">基本</h3>
          <Field label="名称" htmlFor={`${ids}-name`} readOnly={!isAdmin}>
            {isAdmin ? <Input id={`${ids}-name`} value={v.name ?? ''} maxLength={200} onChange={e => set({ name: e.currentTarget.value })} /> : ro(p.name)}
          </Field>
          <Field
            label="所属频道"
            htmlFor={`${ids}-channel`}
            readOnly={!isAdmin}
            hint={isAdmin && draft.channelId !== undefined && draft.channelId !== p.channelId ? '论文话题和里面的讨论会一起移过去，两个频道各留一条记录' : undefined}
          >
            {isAdmin ? (
              <Select id={`${ids}-channel`} value={v.channelId} onChange={e => set({ channelId: Number(e.currentTarget.value) })}>
                {channelOptions.map(c => <option key={c.id} value={c.id}># {c.name}</option>)}
              </Select>
            ) : ro(`# ${channelName}`)}
          </Field>
          <Field label="主文件" htmlFor={`${ids}-main`} readOnly={!canCompile} error={conflicts ? `新主文件所在目录里有保留的文件名：${conflicts.join('、')}` : undefined}>
            {canCompile ? (
              <Select id={`${ids}-main`} value={v.mainFileId ?? ''} onChange={e => set({ mainFileId: Number(e.currentTarget.value) })}>
                {v.mainFileId === null && <option value="">未设置</option>}
                {texFiles.map(f => <option key={f.id} value={f.id}>{f.path}</option>)}
              </Select>
            ) : ro(mainPath)}
          </Field>
        </section>

        <section className="lt-psection">
          <h3 className="lt-psection-title">编译</h3>
          <Field label="引擎" htmlFor={`${ids}-compiler`} readOnly={!canCompile}>
            {canCompile ? (
              <Select id={`${ids}-compiler`} value={v.compiler} onChange={e => set({ compiler: e.currentTarget.value as Compiler })}>
                {[...new Set([...compilers, p.settings.compiler])].map(c => <option key={c} value={c}>{c}</option>)}
              </Select>
            ) : ro(v.compiler)}
          </Field>
          <SwitchRow label="自动编译" checked={v.autoCompile} editable={canCompile} onChange={autoCompile => set({ autoCompile })} />
          <SwitchRow label="两档编译" hint="先单遍预览，再完整编译" checked={v.fastPass} editable={canCompile} onChange={fastPass => set({ fastPass })} />
          <SwitchRow
            label="预编译导言区"
            checked={v.formatCache}
            editable={canCompile && v.compiler !== 'lualatex'}
            hint={v.compiler === 'lualatex' ? 'lualatex 不支持' : undefined}
            onChange={formatCache => set({ formatCache })}
          />
          <SwitchRow
            label="TikZ 缓存"
            checked={v.memoize}
            editable={canCompile && (site?.compile.memoize ?? true)}
            hint={site && !site.compile.memoize ? '管理员已关闭' : '开发环境的 tectonic 不支持'}
            onChange={memoize => set({ memoize })}
          />
          <Field label="快速预览范围" readOnly>
            {ro(includeOnly)}
          </Field>
          <Field
            label="编译超时"
            htmlFor={`${ids}-timeout`}
            readOnly={!canCompile}
            error={timeoutInvalid ? `填 1 到 ${maxTimeout} 之间的整数（秒）` : undefined}
          >
            {canCompile ? (
              <div className="lt-pinline">
                <Input
                  id={`${ids}-timeout`}
                  inputMode="numeric"
                  disabled={v.compileTimeoutMs == null}
                  value={timeoutS === null ? String(siteTimeout) : String(timeoutS)}
                  onChange={e => {
                    const n = Number(e.currentTarget.value);
                    set({ compileTimeoutMs: Number.isFinite(n) ? n * 1000 : NaN });
                  }}
                  aria-label="编译超时（秒）"
                />
                <label className="lt-pinline">
                  <input
                    type="checkbox"
                    checked={v.compileTimeoutMs == null}
                    onChange={e => set({ compileTimeoutMs: e.currentTarget.checked ? null : siteTimeout * 1000 })}
                  />
                  用站点默认
                </label>
              </div>
            ) : ro(timeoutS === null ? `站点默认（${siteTimeout} 秒）` : `${timeoutS} 秒`)}
          </Field>
          <Field label="shell-escape" readOnly={!canCompile}>
            {canCompile ? (
              <>
                <SegmentedControl<ShellEscape>
                  label="shell-escape"
                  value={v.shellEscape}
                  onChange={shellEscape => set({ shellEscape })}
                  options={(['off', 'restricted', ...(canFullShell || p.settings.shellEscape === 'full' ? ['full' as const] : [])] as ShellEscape[])
                    .map(s => ({ value: s, label: SHELL_LABEL[s] }))}
                />
                {v.shellEscape === 'full' && <p className="lt-pwarn">编译时可以执行任意命令</p>}
              </>
            ) : ro(SHELL_LABEL[v.shellEscape])}
          </Field>
        </section>

        <section className="lt-psection">
          <h3 className="lt-psection-title">编辑</h3>
          <Field label="拼写检查" htmlFor={`${ids}-spell`} readOnly={!canCompile}>
            {canCompile ? (
              <Select id={`${ids}-spell`} value={v.spellLang} onChange={e => set({ spellLang: e.currentTarget.value as 'en' | 'off' })}>
                <option value="en">英文</option>
                <option value="off">关闭</option>
              </Select>
            ) : ro(v.spellLang === 'en' ? '英文' : '关闭')}
          </Field>
        </section>

        <section className="lt-psection">
          <h3 className="lt-psection-title">权限</h3>
          <Field label="频道成员" htmlFor={`${ids}-crole`} readOnly={!isAdmin} hint={CHANNEL_ROLE_OPTIONS.find(o => o.value === v.channelRole)?.desc}>
            {isAdmin ? (
              <RolePicker
                id={`${ids}-crole`}
                label="频道成员的默认权限"
                value={v.channelRole}
                options={CHANNEL_ROLE_OPTIONS}
                onChange={channelRole => set({ channelRole })}
              />
            ) : ro(CHANNEL_ROLE_OPTIONS.find(o => o.value === v.channelRole)?.label ?? v.channelRole)}
          </Field>
        </section>

        {can(p.myRole, 'project.admin') && (
          <section className="lt-psection">
            <h3 className="lt-psection-title">危险操作</h3>
            <div className="lt-danger-row">
              <span>{p.archived ? '论文已归档：只读，还能编译和查看' : '归档后论文只读（还能编译和看）'}</span>
              <Button size="sm" loading={busy} onClick={() => void toggleArchive()}>{p.archived ? '取消归档' : '归档'}</Button>
            </div>
            <div className="lt-danger-row">
              <span>删除后进回收站，7 天内可以在论文列表里恢复</span>
              <Button size="sm" variant="danger" onClick={() => setDeleting(true)}>删除论文</Button>
            </div>
          </section>
        )}
      </Dialog>
      {deleting && <DeleteProjectDialog project={p} onClose={() => setDeleting(false)} onDeleted={onClose} />}
    </>
  );
}

function SwitchRow({ label, hint, checked, editable, onChange }: {
  label: string; hint?: string; checked: boolean; editable: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <Field label={label} readOnly={!editable} hint={hint}>
      {editable ? <Switch checked={checked} onChange={onChange} aria-label={label} /> : <ReadOnlyValue>{checked ? '开' : '关'}</ReadOnlyValue>}
    </Field>
  );
}

/** Deleting asks for the paper's name (DESIGN §2.11, §2.12); the paper goes to the recycle bin. */
export function DeleteProjectDialog({ project, onClose, onDeleted }: {
  project: Pick<ProjectDetail, 'id' | 'name'>; onClose: () => void; onDeleted?: () => void;
}) {
  const qc = useQueryClient();
  const ids = useId();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ok = typed.trim() === project.name;
  const run = async () => {
    setBusy(true);
    try {
      await api('DELETE /api/projects/:projectId', { projectId: project.id }, { confirmName: typed.trim() });
      void qc.invalidateQueries({ queryKey: ['projects'] });
      toast({ kind: 'success', message: `已删除《${project.name}》，7 天内可以在回收站恢复` });
      onClose();
      onDeleted?.();
      if (location.pathname.startsWith(`/p/${project.id}`)) navigate(links.projects());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title="删除论文"
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="danger" loading={busy} disabled={!ok} onClick={() => void run()}>删除</Button>
        </>
      }
    >
      <p className="lt-pnote">输入论文名称《{project.name}》确认删除。删除后进回收站，7 天后彻底删除。</p>
      <Input id={`${ids}-confirm`} aria-label="论文名称" value={typed} onChange={e => setTyped(e.currentTarget.value)} invalid={error !== null} />
      {error && <p className="lt-pfield-error" role="alert">{error}</p>}
    </Dialog>
  );
}
