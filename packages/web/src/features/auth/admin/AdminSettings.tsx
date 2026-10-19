// /admin (运行参数, DESIGN §2.9): the RuntimeSettings form generated from SETTINGS_META (ARCH §10.5), in four
// groups — 编译 / 配额 / 历史与事件 / 站点 — that the navigation reaches as anchors (#compile …). Each key is
// one setting row: label and help from the metadata, the control on the right (number box with its unit,
// "不限" for zero-means-unlimited keys, switch, select, multi-select, text). Ranges are checked as you type
// ("范围 0.5–86 400 秒"); changes collect in a save bar stuck to the bottom ("有 2 项改动没保存 [放弃] [保存]"),
// never saved on blur — they change the whole group's compile resources. After saving: toast
// "已保存 · 下一次编译生效".
//
// Read-only, from GET /api/admin/settings `boot`: the compile service's start-up configuration at the end of
// 编译, and "关于" (versions, data directory) at the end of 站点.

import { getSetting, HttpError, type BootInfo, type RuntimeSettings, type SettingPath, type SettingsGroup, type WorkerHealth } from '@labtex/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, apiWith } from '../../../app/api.ts';
import { qk } from '../../../app/query.ts';
import { Button, Input, Skeleton, Switch, toast } from '../../../app/ui/index.ts';
import { Select, SettingRow } from '../shared/controls.tsx';
import { messageOf } from '../shared/errors.ts';
import { PageSection } from '../shared/PageShell.tsx';
import {
  draftOf, evaluate, fieldsOf, parseDraft, serverFieldErrors, SETTINGS_GROUPS, toDisplay, type DraftValue, type Drafts, type FieldModel,
} from './settingsForm.ts';

type AdminSettingsData = { settings: RuntimeSettings; boot: BootInfo };

const groupElementId = (group: SettingsGroup) => `settings-${group}`;

/** Scrolls the settings page to a group; false when the page is not showing it (yet). */
export function scrollToSettingsGroup(group: SettingsGroup): boolean {
  const el = document.getElementById(groupElementId(group));
  if (!el) return false;
  el.scrollIntoView?.({ block: 'start' });
  return true;
}

export function AdminSettings() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: qk.adminSettings(),
    queryFn: ({ signal }): Promise<AdminSettingsData> => apiWith('GET /api/admin/settings', {}, { signal }),
  });
  if (query.isPending) return <Skeleton lines={8} label="正在加载运行参数" />;
  if (query.isError) {
    return (
      <div className="lt-adminpage-error" role="alert">
        <span>{messageOf(query.error)}</span>
        <Button size="sm" onClick={() => void query.refetch()}>重试</Button>
      </div>
    );
  }
  return <SettingsForm data={query.data} onSaved={settings => qc.setQueryData<AdminSettingsData>(qk.adminSettings(), d => (d ? { ...d, settings } : d))} />;
}

function SettingsForm({ data, onSaved }: { data: AdminSettingsData; onSaved: (s: RuntimeSettings) => void }) {
  const { settings, boot } = data;
  const [drafts, setDrafts] = useState<Drafts>({});
  const [serverErrors, setServerErrors] = useState<Partial<Record<SettingPath, string>>>({});

  const groups = useMemo(() => SETTINGS_GROUPS.map(g => ({ ...g, fields: fieldsOf(g.id, settings) })), [settings]);
  const fields = useMemo(() => groups.flatMap(g => g.fields), [groups]);
  const form = evaluate(fields, drafts, settings);
  const errors = { ...serverErrors, ...form.errors };
  const errorCount = Object.keys(form.errors).length;
  const dirty = form.changed.length > 0 || errorCount > 0;

  // Opened through a group anchor from another section: scroll there once the form exists.
  const scrolled = useRef(false);
  useEffect(() => {
    if (scrolled.current) return;
    scrolled.current = true;
    const group = location.hash.slice(1);
    if (SETTINGS_GROUPS.some(g => g.id === group)) scrollToSettingsGroup(group as SettingsGroup);
  }, []);

  // Leaving the page with unsaved changes asks first (the browser's own dialog).
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [dirty]);

  const setDraft = (path: SettingPath, value: DraftValue) => {
    setDrafts(d => ({ ...d, [path]: value }));
    setServerErrors(e => {
      if (!(path in e)) return e;
      const { [path]: _drop, ...rest } = e;
      return rest;
    });
  };

  const save = useMutation({
    mutationFn: () => api('PATCH /api/admin/settings', {}, form.patch!),
    onSuccess: res => {
      onSaved(res.settings);
      setDrafts({});
      setServerErrors({});
      toast({ message: '已保存 · 下一次编译生效', kind: 'success' });
    },
    onError: err => {
      if (err instanceof HttpError && err.code === 'invalid') setServerErrors(serverFieldErrors(err.details));
      toast({ message: messageOf(err), kind: 'error' });
    },
  });

  const draftValue = (f: FieldModel): DraftValue => drafts[f.path] ?? draftOf(f, settings);
  const allowedCompilers = (drafts['compile.allowedCompilers'] ?? settings.compile.allowedCompilers) as readonly string[];

  return (
    <form
      className="lt-adminpage-settings"
      onSubmit={e => {
        e.preventDefault();
        if (form.patch) save.mutate();
      }}
      noValidate
    >
      {groups.map(g => (
        <div key={g.id} id={groupElementId(g.id)} className="lt-adminpage-group">
          <PageSection title={g.title} description={g.description}>
            <div className="lt-adminpage-rows">
              {g.fields.map(f => (
                <SettingRow key={f.path} label={f.meta.label} help={f.meta.help} error={errors[f.path] ?? null}>
                  {ids => (
                    <FieldControl
                      field={f}
                      value={draftValue(f)}
                      stored={settings}
                      allowedCompilers={allowedCompilers}
                      worker={boot.worker}
                      invalid={errors[f.path] !== undefined}
                      onChange={v => setDraft(f.path, v)}
                      controlId={ids.controlId}
                      describedBy={ids.describedBy}
                    />
                  )}
                </SettingRow>
              ))}
            </div>
            {g.id === 'compile' && <WorkerFacts worker={boot.worker} />}
            {g.id === 'site' && <AboutFacts boot={boot} />}
          </PageSection>
        </div>
      ))}
      {dirty ? (
        <div className="lt-adminpage-savebar" role="region" aria-label="保存改动">
          <span className="lt-adminpage-savebar-text" data-tone={errorCount > 0 ? 'danger' : undefined} aria-live="polite">
            {errorCount > 0 ? `有 ${errorCount} 项超出范围，改好才能保存` : `有 ${form.changed.length} 项改动没保存`}
          </span>
          <Button variant="ghost" onClick={() => { setDrafts({}); setServerErrors({}); }} disabled={save.isPending}>放弃</Button>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={form.patch === null}>保存</Button>
        </div>
      ) : (
        <div className="lt-adminpage-section-end" />
      )}
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------------------------------------------

interface FieldControlProps {
  field: FieldModel;
  value: DraftValue;
  stored: RuntimeSettings;
  /** compile.allowedCompilers as the form currently has it. */
  allowedCompilers: readonly string[];
  worker: WorkerHealth | null;
  invalid: boolean;
  onChange: (v: DraftValue) => void;
  controlId: string;
  describedBy: string | undefined;
}

function FieldControl({ field, value, stored, allowedCompilers, worker, invalid, onChange, controlId, describedBy }: FieldControlProps) {
  const a11y = { id: controlId, 'aria-describedby': describedBy };
  switch (field.kind) {
    case 'boolean':
      return <Switch {...a11y} checked={value === true} onChange={onChange} />;
    case 'text':
      return (
        <Input {...a11y} className="lt-adminpage-text" value={String(value)} invalid={invalid} maxLength={field.meta.max}
          onChange={e => onChange(e.target.value)} />
      );
    case 'select': {
      // DESIGN §2.9: the default compiler lists only the allowed ones (as ticked in the form right now); a
      // default that is no longer allowed stays visible, marked, until it is changed.
      const options = (field.options ?? []).filter(o => allowedCompilers.includes(o.value) || o.value === value);
      return (
        <Select {...a11y} className="lt-adminpage-select" value={String(value)} invalid={invalid}
          options={options.map(o => (allowedCompilers.includes(o.value) ? o : { ...o, label: `${o.label}（不可用）` }))}
          onChange={v => onChange(v)} />
      );
    }
    case 'multi': {
      const list = value as readonly string[];
      return (
        <div className="lt-adminpage-multi" role="group" id={controlId} aria-label={field.meta.label} aria-describedby={describedBy}>
          {(field.options ?? []).map(o => (
            <label key={o.value} className="lt-adminpage-check">
              <input
                type="checkbox"
                checked={list.includes(o.value)}
                onChange={e => onChange(e.target.checked ? [...list, o.value] : list.filter(v => v !== o.value))}
              />
              {o.label}
            </label>
          ))}
        </div>
      );
    }
    case 'number':
      return <NumberControl field={field} value={String(value)} stored={stored} worker={worker} invalid={invalid} onChange={onChange} a11y={a11y} />;
  }
}

function NumberControl({ field, value, stored, worker, invalid, onChange, a11y }: {
  field: FieldModel; value: string; stored: RuntimeSettings; worker: WorkerHealth | null; invalid: boolean;
  onChange: (v: string) => void; a11y: { id: string; 'aria-describedby': string | undefined };
}) {
  const unlimitable = field.meta.zeroMeansUnlimited === true;
  const parsed = parseDraft(field, value);
  const unlimited = unlimitable && parsed.ok && parsed.value === 0;
  const box = (
    <Input
      {...a11y}
      className="lt-adminpage-number-box"
      inputMode="decimal"
      value={unlimited ? '' : value}
      placeholder={unlimited ? '不限' : undefined}
      disabled={unlimited}
      invalid={invalid}
      trailing={field.unitLabel ? <span className="lt-adminpage-unit">{field.unitLabel}</span> : undefined}
      onChange={e => onChange(e.target.value)}
    />
  );
  return (
    <span className="lt-adminpage-number">
      {field.path === 'compile.slots' && worker && <span className="lt-adminpage-reported">编译服务上报 {worker.slots} 个</span>}
      {box}
      {unlimitable && (
        <label className="lt-adminpage-check">
          <input
            type="checkbox"
            checked={unlimited}
            onChange={e => {
              if (e.target.checked) onChange('0');
              else {
                // Back to a number: the stored one when it is a limit, else an empty box to fill in.
                const current = getSetting(stored, field.path) as number;
                onChange(current > 0 ? toDisplay(current, field.factor) : '');
              }
            }}
          />
          不限
        </label>
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Read-only facts
// ---------------------------------------------------------------------------------------------------------------

const LIMITER_TEXT: Record<WorkerHealth['limiter'], string> = {
  cgroup: 'cgroup',
  'systemd-run': 'systemd-run',
  rlimit: 'rlimit · 没有按作业的进程数和内存精确限制',
};

function formatMb(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
}

/** End of 编译 (DESIGN §2.9 只读信息): the compile service's start-up configuration. */
function WorkerFacts({ worker }: { worker: WorkerHealth | null }) {
  return (
    <div className="lt-adminpage-facts" data-testid="admin-worker-facts">
      <h3 className="lt-adminpage-facts-title">编译服务</h3>
      <p className="lt-adminpage-facts-note">这些是编译服务的启动配置，改了要重启编译服务。</p>
      {worker ? (
        <dl>
          <dt>引擎</dt><dd>{worker.engineImpl}</dd>
          <dt>沙箱</dt><dd>{worker.sandbox}</dd>
          <dt>限制器</dt><dd data-tone={worker.limiter === 'rlimit' ? 'warning' : undefined}>{LIMITER_TEXT[worker.limiter]}</dd>
          <dt>自动算出的槽位</dt><dd>{worker.slots}</dd>
          <dt>热项目上限</dt><dd>{worker.maxWarmProjects}</dd>
          <dt>单项目工作目录上限</dt><dd>{formatMb(worker.maxProjectWorkMb)}</dd>
          <dt>工作目录剩余空间</dt><dd>{formatMb(worker.workRootFreeMb)}</dd>
        </dl>
      ) : (
        <p className="lt-adminpage-dialog-text">编译服务不在线</p>
      )}
      <ul>
        <li>每个项目最多 1 个在跑 + 1 个排队。</li>
        <li>手动编译优先于自动编译。</li>
      </ul>
    </div>
  );
}

/** End of 站点: "关于". */
function AboutFacts({ boot }: { boot: AdminSettingsData['boot'] }) {
  return (
    <div className="lt-adminpage-facts" data-testid="admin-about">
      <h3 className="lt-adminpage-facts-title">关于</h3>
      <dl>
        <dt>labtex</dt><dd>{boot.version}</dd>
        <dt>Node</dt><dd>{boot.nodeVersion}</dd>
        <dt>SQLite</dt><dd>{boot.sqliteVersion}</dd>
        <dt>git</dt><dd>{boot.gitVersion}</dd>
        <dt>数据目录</dt><dd className="lt-adminpage-mono">{boot.dataDir}</dd>
      </dl>
    </div>
  );
}
