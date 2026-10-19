// /login (DESIGN §2.1): the group name from GET /api/public/info, username and password (Enter submits, focus
// starts in the username), wrong credentials at the top of the card, field errors under the fields. No
// "remember me": sessions slide for 30 days (ARCH §4.2).
//
// After signing in: GET /api/auth/me refreshes the session store, then the user goes to `?next` (same-origin
// paths only). An account whose password an admin reset (mustChangePassword) first sets a new one here.
// The page is outside the session gate: a restored session snapshot (verified = false) is not trusted —
// only a confirmed session redirects away (ARCH §8.3). The session check and GET /api/public/info go out
// together (shared/sessionCheck.ts).

import { useQuery } from '@tanstack/react-query';
import { Moon, Sun } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Redirect, useLocation, useSearch } from 'wouter';
import { api, apiWith } from '../../app/api.ts';
import { safeNext } from '../../app/links.ts';
import { usePageTitle } from '../../app/notify.ts';
import { qk } from '../../app/query.ts';
import { loadSession, loadUsers, useMe, useSession } from '../../app/stores/session.ts';
import { T } from '../../app/testids.ts';
import { applyAppearance, effectiveTheme, readStoredAppearance } from '../../app/theme.ts';
import { Button, IconButton, Input } from '../../app/ui/index.ts';
import { ChangePasswordForm } from './ChangePasswordForm.tsx';
import { FieldError, PasswordInput } from './shared/controls.tsx';
import { fieldErrorsOf, messageOf, type FieldErrors } from './shared/errors.ts';
import { useSessionCheck, type SessionCheck } from './shared/sessionCheck.ts';
import './shared/auth.css';

/** GET /api/public/info: the group name and version under the card. */
export const publicInfoRequest = (signal?: AbortSignal) => apiWith('GET /api/public/info', {}, { signal });

/** The public info query of a page outside the gate; it starts once the page's session check has settled. */
export function usePublicInfo(check: SessionCheck<{ info: typeof publicInfoRequest }>) {
  return useQuery({
    queryKey: qk.publicInfo(),
    queryFn: ({ signal }) => check.fetch('info', signal),
    staleTime: 5 * 60_000,
    enabled: check.settled,
  });
}

export function LoginPage() {
  usePageTitle('登录 · labtex');
  const search = useSearch();
  const next = safeNext(new URLSearchParams(search).get('next'));
  const [, navigate] = useLocation();
  const status = useSession(s => s.status);
  const verified = useSession(s => s.verified);
  const me = useMe();
  // Offline, the check fails and the form stays.
  const info = usePublicInfo(useSessionCheck({ info: publicInfoRequest }));
  /** The temporary password just used, while the forced change is on screen. */
  const [changing, setChanging] = useState<{ old: string | undefined } | null>(null);

  const signedIn = status === 'authenticated' && verified;
  const mustChange = changing !== null || (signedIn && me?.mustChangePassword === true);
  if (signedIn && !mustChange) return <Redirect to={next} replace />;

  const done = async () => {
    // The server's password gate answered 403 to the GET /api/users that loadSession() sent while the change
    // was due, and nothing else reloads it (the SSE hello carries the same epoch): fill the users map now,
    // before the first page that names people renders.
    await loadUsers();
    const current = useSession.getState().me;
    if (current) useSession.getState().setMe({ ...current, mustChangePassword: false });
    navigate(next, { replace: true });
  };

  return (
    <main className="lt-auth-page">
      <div className="lt-auth-card">
        <h1 className="lt-auth-wordmark">labtex</h1>
        {/* The default group name is the wordmark itself: "labtex / labtex" says nothing. */}
        <p className="lt-auth-subtitle">{info.data && info.data.groupName !== 'labtex' ? info.data.groupName : ' '}</p>
        {mustChange ? (
          <div className="lt-auth-form">
            <h2 className="lt-auth-heading">设置新密码</h2>
            <p className="lt-auth-hint">管理员重置了你的密码。先设置一个只有你知道的新密码。</p>
            <ChangePasswordForm oldPassword={changing?.old} onDone={done} submitLabel="保存并继续" size="lg" />
          </div>
        ) : (
          <LoginForm
            onSignedIn={(password, mustChangePassword) => {
              if (mustChangePassword) setChanging({ old: password });
              else navigate(next, { replace: true });
            }}
          />
        )}
        <hr className="lt-auth-divider" />
        <p className="lt-auth-foot">没有账号？请向管理员索取邀请链接</p>
      </div>
      <AuthMeta version={info.data?.version ?? null} />
    </main>
  );
}

function LoginForm({ onSignedIn }: { onSignedIn: (password: string, mustChangePassword: boolean) => void }) {
  const id = useId();
  const userRef = useRef<HTMLInputElement | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    userRef.current?.focus();
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const errs: FieldErrors = {};
    if (username.trim() === '') errs.username = '请输入用户名';
    if (password === '') errs.password = '请输入密码';
    setErrors(errs);
    setAlert(null);
    if (Object.keys(errs).length > 0) return;
    setPending(true);
    try {
      const { user } = await api('POST /api/auth/login', {}, { username: username.trim(), password });
      await loadSession({ force: true }).catch(() => {});
      onSignedIn(password, user.mustChangePassword);
    } catch (err) {
      const fields = fieldErrorsOf(err);
      if (Object.keys(fields).length > 0) setErrors(fields);
      else setAlert(messageOf(err));
      setPending(false);
    }
  };

  return (
    <form className="lt-auth-form" onSubmit={submit} noValidate>
      {alert && <p className="lt-auth-alert" role="alert">{alert}</p>}
      <div className="lt-auth-field">
        <label className="lt-auth-label" htmlFor={`${id}-user`}>用户名</label>
        <Input
          ref={userRef}
          id={`${id}-user`}
          size="lg"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={username}
          invalid={!!errors.username}
          data-testid={T.loginUser}
          onChange={e => setUsername(e.target.value)}
        />
        {errors.username && <FieldError>{errors.username}</FieldError>}
      </div>
      <div className="lt-auth-field">
        <label className="lt-auth-label" htmlFor={`${id}-pw`}>密码</label>
        <PasswordInput
          id={`${id}-pw`}
          size="lg"
          autoComplete="current-password"
          value={password}
          invalid={!!errors.password}
          data-testid={T.loginPassword}
          onChange={e => setPassword(e.target.value)}
        />
        {errors.password && <FieldError>{errors.password}</FieldError>}
      </div>
      <Button type="submit" variant="primary" size="lg" block loading={pending} className="lt-auth-submit" data-testid={T.loginSubmit}>
        登录
      </Button>
    </form>
  );
}

/** "主题 ☀ / ☾ · v0.1" under the card (DESIGN §2.1). */
export function AuthMeta({ version }: { version: string | null }) {
  const [theme, setTheme] = useState(() => effectiveTheme());
  const pick = (t: 'light' | 'dark') => {
    applyAppearance({ theme: t, motion: readStoredAppearance().motion });
    setTheme(t);
  };
  return (
    <div className="lt-auth-meta">
      <span>主题</span>
      <IconButton size="xs" label="亮色主题" icon={<Sun />} pressed={theme === 'light'} onClick={() => pick('light')} />
      <span aria-hidden="true">/</span>
      <IconButton size="xs" label="暗色主题" icon={<Moon />} pressed={theme === 'dark'} onClick={() => pick('dark')} />
      {version && <span>· v{version}</span>}
    </div>
  );
}
