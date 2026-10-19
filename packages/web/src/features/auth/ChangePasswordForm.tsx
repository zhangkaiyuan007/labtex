// Changing one's password (POST /api/me/password, ARCH §4.4 #6). Used in two places:
//   - right after signing in with a temporary password from an admin (mustChangePassword, ARCH §4.2 item 8):
//     the old password is the one just typed, so its field is hidden;
//   - the 修改密码 dialog of /settings (DESIGN §2.9 密码).
// On success every other device of the user is signed out by the server.

import { PASSWORD_MIN_LENGTH } from '@labtex/shared';
import { useId, useState, type FormEvent } from 'react';
import { api } from '../../app/api.ts';
import { Button } from '../../app/ui/index.ts';
import { FieldError, PasswordInput } from './shared/controls.tsx';
import { fieldErrorsOf, messageOf, type FieldErrors } from './shared/errors.ts';
import './shared/auth.css';
import './ChangePasswordForm.css';

export interface ChangePasswordFormProps {
  /** Known current password (the temporary one just used to sign in): its field is not shown. */
  oldPassword?: string;
  /** Runs after the server accepted the new password; the submit button keeps spinning while it is pending. */
  onDone: () => void | Promise<void>;
  onCancel?: () => void;
  submitLabel?: string;
  /** Input height: 40 on the sign-in card, 32 in dialogs. */
  size?: 'md' | 'lg';
}

export function ChangePasswordForm({ oldPassword, onDone, onCancel, submitLabel = '修改密码', size = 'md' }: ChangePasswordFormProps) {
  const id = useId();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const old = oldPassword ?? current;
    const errs: FieldErrors = {};
    if (oldPassword === undefined && current === '') errs.oldPassword = '请输入当前密码';
    if (next.length < PASSWORD_MIN_LENGTH) errs.newPassword = `密码至少 ${PASSWORD_MIN_LENGTH} 个字符`;
    else if (next === old) errs.newPassword = '新密码不能和当前密码相同';
    if (confirm !== next) errs.confirm = '两次输入的新密码不一样';
    setErrors(errs);
    setAlert(null);
    if (Object.keys(errs).length > 0) return;
    setPending(true);
    try {
      await api('POST /api/me/password', {}, { oldPassword: old, newPassword: next });
    } catch (err) {
      const fields = fieldErrorsOf(err);
      if (Object.keys(fields).length > 0) setErrors(fields);
      else setAlert(messageOf(err));
      if (fields.oldPassword && oldPassword !== undefined) setAlert(fields.oldPassword);
      setPending(false);
      return;
    }
    // Outside the try: a failing onDone is not the server rejecting the password.
    try {
      await onDone();
    } finally {
      setPending(false);
    }
  };

  return (
    <form className="lt-pwform" onSubmit={submit} noValidate>
      {alert && <p className="lt-auth-alert" role="alert">{alert}</p>}
      {oldPassword === undefined && (
        <div className="lt-auth-field">
          <label className="lt-auth-label" htmlFor={`${id}-old`}>当前密码</label>
          <PasswordInput
            id={`${id}-old`}
            size={size}
            autoComplete="current-password"
            value={current}
            invalid={!!errors.oldPassword}
            onChange={e => setCurrent(e.target.value)}
          />
          {errors.oldPassword && <FieldError>{errors.oldPassword}</FieldError>}
        </div>
      )}
      <div className="lt-auth-field">
        <label className="lt-auth-label" htmlFor={`${id}-new`}>新密码</label>
        <PasswordInput
          id={`${id}-new`}
          size={size}
          autoComplete="new-password"
          value={next}
          invalid={!!errors.newPassword}
          onChange={e => setNext(e.target.value)}
        />
        {errors.newPassword ? <FieldError>{errors.newPassword}</FieldError> : <p className="lt-auth-hint">至少 {PASSWORD_MIN_LENGTH} 位</p>}
      </div>
      <div className="lt-auth-field">
        <label className="lt-auth-label" htmlFor={`${id}-confirm`}>确认新密码</label>
        <PasswordInput
          id={`${id}-confirm`}
          size={size}
          autoComplete="new-password"
          value={confirm}
          invalid={!!errors.confirm}
          onChange={e => setConfirm(e.target.value)}
        />
        {errors.confirm && <FieldError>{errors.confirm}</FieldError>}
      </div>
      <div className="lt-pwform-actions">
        {onCancel && <Button variant="secondary" size={size === 'lg' ? 'lg' : 'md'} onClick={onCancel}>取消</Button>}
        <Button type="submit" variant="primary" size={size === 'lg' ? 'lg' : 'md'} block={size === 'lg'} loading={pending}>
          {submitLabel}
        </Button>
      </div>
      <p className="lt-auth-hint">改好以后，你在其他设备上的登录会被退出。</p>
    </form>
  );
}
