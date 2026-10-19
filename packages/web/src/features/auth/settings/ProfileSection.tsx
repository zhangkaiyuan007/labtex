// 资料 and 密码 of /settings (DESIGN §2.9 个人设置): display name and e-mail (saved with [保存], the address is
// only the git author's), my colour (8 swatches with the preview line of DESIGN §2.1; saved on pick), and
// [修改密码], which opens the change-password form in a small dialog (every other device is signed out).

import type { ColorIndex, Me } from '@labtex/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { qk } from '../../../app/query.ts';
import { Button, Dialog, Input, toast } from '../../../app/ui/index.ts';
import { ChangePasswordForm } from '../ChangePasswordForm.tsx';
import { ColorPicker } from '../shared/ColorPicker.tsx';
import { SettingRow } from '../shared/controls.tsx';
import { PageSection } from '../shared/PageShell.tsx';
import { useUpdateMe } from './useUpdateMe.ts';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function ProfileSection({ me }: { me: Me }) {
  const [name, setName] = useState(me.displayName);
  const [email, setEmail] = useState(me.email ?? '');
  const [errors, setErrors] = useState<{ name?: string; email?: string }>({});
  const update = useUpdateMe({ successMessage: '已保存' });
  const color = useUpdateMe();

  const dirty = name.trim() !== me.displayName || email.trim() !== (me.email ?? '');

  const save = (e: FormEvent) => {
    e.preventDefault();
    const errs: typeof errors = {};
    const n = name.trim();
    const m = email.trim();
    if (n === '') errs.name = '请输入显示名';
    else if (n.length > 64) errs.name = '显示名最多 64 个字';
    if (m !== '' && (!EMAIL_RE.test(m) || m.length > 254)) errs.email = '邮箱格式不对';
    setErrors(errs);
    if (Object.keys(errs).length > 0 || !dirty) return;
    update.mutate({ displayName: n, email: m === '' ? null : m });
  };

  return (
    <PageSection title="资料">
      <form onSubmit={save} noValidate>
        <SettingRow label="显示名" error={errors.name}>
          {ids => (
            <Input id={ids.controlId} aria-describedby={ids.describedBy} value={name} maxLength={64} invalid={!!errors.name}
              autoComplete="name" onChange={e => setName(e.target.value)} />
          )}
        </SettingRow>
        <SettingRow label="邮箱" help="邮箱只用于 git 作者" error={errors.email}>
          {ids => (
            <Input id={ids.controlId} aria-describedby={ids.describedBy} type="email" value={email} invalid={!!errors.email}
              autoComplete="email" placeholder="可以不填" onChange={e => setEmail(e.target.value)} />
          )}
        </SettingRow>
        {dirty && (
          <div className="lt-settings-actions">
            <Button onClick={() => { setName(me.displayName); setEmail(me.email ?? ''); setErrors({}); }}>取消</Button>
            <Button type="submit" variant="primary" loading={update.isPending}>保存</Button>
          </div>
        )}
      </form>
      <div className="lt-settings-color">
        <span className="lt-setting-label">我的颜色</span>
        <ColorPicker
          label="我的颜色"
          value={me.colorIndex}
          name={me.displayName}
          onChange={(c: ColorIndex) => {
            if (c !== me.colorIndex) color.mutate({ colorIndex: c });
          }}
        />
      </div>
    </PageSection>
  );
}

export function PasswordSection() {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  return (
    <PageSection title="密码">
      <SettingRow label="改密码" help="成功后其他登录设备被退出">
        {ids => <Button aria-describedby={ids.describedBy} onClick={() => setOpen(true)}>修改密码</Button>}
      </SettingRow>
      {open && (
        <Dialog open size="sm" title="修改密码" onClose={() => setOpen(false)}>
          <ChangePasswordForm
            onCancel={() => setOpen(false)}
            onDone={() => {
              setOpen(false);
              toast({ message: '密码已修改，其他设备上的登录已退出', kind: 'success' });
              void qc.invalidateQueries({ queryKey: qk.sessions() });
            }}
          />
        </Dialog>
      )}
    </PageSection>
  );
}
