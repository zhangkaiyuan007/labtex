// /invite/:token (DESIGN §2.1 邀请接受; ARCH §4.2 item 6): GET /api/invites/lookup/:token, then
//   (A) signed in        → [接受邀请] [拒绝], with "你当前以 李四 登录 · 切换账号" on top;
//   (B) not signed in    → register on the spot (显示名, 用户名, 密码, 你的颜色) → [注册并加入];
//   already a member     → "你已经是这篇论文的编辑者" + [打开论文] — only when the current role already includes
//                          the invited one; a lower role gets (A) with "你现在是…的查看者，接受后成为编辑者。";
//   expired / revoked / used up → one sentence + "请联系 张老师" (the server sends nothing else);
//   unknown token        → "邀请链接无效".
// [拒绝] only leaves for `/`. Project and channel invites register guests, said above the register button.
// Every field comes from InviteLookup (ARCH §4.7); after registering or accepting, the session is reloaded
// and the user lands where the server's `redirect` says. The lookup and the public info are sent together
// with the session check and enter the query cache once it has settled (shared/sessionCheck.ts).

import { PASSWORD_MIN_LENGTH, type ColorIndex, type InviteKind, type InviteLookup, type ProjectRole } from '@labtex/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'wouter';
import { api, apiWith } from '../../app/api.ts';
import type { InvitePageProps } from '../../app/contracts.ts';
import { links } from '../../app/links.ts';
import { usePageTitle } from '../../app/notify.ts';
import { loadSession, signOut, useMe, useUser } from '../../app/stores/session.ts';
import { T } from '../../app/testids.ts';
import { Avatar, avatarInitials, Button, Input, RoleBadge, Skeleton } from '../../app/ui/index.ts';
import { authKeys } from './local-types.ts';
import { AuthMeta, publicInfoRequest, usePublicInfo } from './LoginPage.tsx';
import { ColorPicker } from './shared/ColorPicker.tsx';
import { FieldError, PasswordInput } from './shared/controls.tsx';
import { fieldErrorsOf, isHttpStatus, messageOf, type FieldErrors } from './shared/errors.ts';
import { formatExpiry } from './shared/format.ts';
import { alreadyMemberText, roleCovers, roleDescription, roleLabel, upgradeText } from './shared/roles.ts';
import { useSessionCheck } from './shared/sessionCheck.ts';
import { TargetTile } from './shared/TargetTile.tsx';
import './shared/auth.css';
import './InvitePage.css';

const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]*$/;

const GONE_TEXT = {
  expired: '这个邀请链接已经过期了。',
  revoked: '这个邀请链接已经失效了。',
  used_up: '这个邀请链接的使用次数已经用完了。',
} as const;

export function InvitePage({ token }: InvitePageProps) {
  // The requests sent with the session check are read on mount: another token is another page.
  return <InviteScreen key={token} token={token} />;
}

function InviteScreen({ token }: InvitePageProps) {
  usePageTitle('邀请 · labtex');
  const me = useMe();
  const check = useSessionCheck({
    info: publicInfoRequest,
    lookup: (signal?: AbortSignal): Promise<InviteLookup> => apiWith('GET /api/invites/lookup/:token', { token }, { signal }),
  });
  const info = usePublicInfo(check);
  const lookup = useQuery({
    // The answer depends on who asks; the key settles with the session check, before the query starts.
    queryKey: authKeys.inviteLookup(token, me?.id ?? null),
    queryFn: ({ signal }) => check.fetch('lookup', signal),
    staleTime: 0,
    enabled: check.settled,
  });

  return (
    <main className="lt-auth-page">
      <div className="lt-auth-card" data-width="wide">
        {lookup.isPending ? (
          <Skeleton lines={4} label="正在打开邀请" />
        ) : lookup.isError ? (
          <div className="lt-invite-message">
            <p className="lt-auth-heading">{messageOf(lookup.error)}</p>
            <Button variant="primary" onClick={() => void lookup.refetch()}>重试</Button>
          </div>
        ) : (
          <InviteCard token={token} lookup={lookup.data} groupName={info.data?.groupName ?? 'labtex'} onGone={() => void lookup.refetch()} />
        )}
      </div>
      <AuthMeta version={info.data?.version ?? null} />
    </main>
  );
}

function InviteCard({ token, lookup: l, groupName, onGone }: {
  token: string; lookup: InviteLookup; groupName: string; onGone: () => void;
}) {
  const me = useMe();
  if (!l.valid) {
    if (l.reason === 'unknown' || l.reason === undefined) {
      return <div className="lt-invite-message"><p className="lt-auth-heading">邀请链接无效</p></div>;
    }
    return (
      <div className="lt-invite-message">
        <p className="lt-auth-heading">{GONE_TEXT[l.reason]}</p>
        {l.inviterName && <p className="lt-auth-subtitle">请联系 {l.inviterName}</p>}
      </div>
    );
  }

  const isGuestInvite = l.kind !== 'site';
  const targetName = l.kind === 'site' ? groupName : (l.targetName ?? '');
  const left = l.maxUses === null ? null : l.maxUses - l.useCount;
  const meta = [formatExpiry(l.expiresAt), left === null ? null : `还能用 ${left} 次`].filter(Boolean).join(' · ');

  return (
    <div className="lt-invite">
      {l.loggedIn && me && <SignedInAs name={me.displayName} />}
      <div className="lt-invite-head">
        <InviterAvatar id={l.inviterId} name={l.inviterName} />
        <h1 className="lt-auth-heading">{l.inviterName} 邀请你加入</h1>
      </div>
      <div className="lt-invite-target">
        <TargetTile kind={l.kind} id={l.targetId} name={targetName} />
        <div className="lt-invite-target-text">
          <span className="lt-invite-target-name">{l.kind === 'channel' ? `# ${targetName}` : targetName}</span>
          <span className="lt-invite-target-sub">{targetSubline(l)}</span>
        </div>
      </div>
      <div className="lt-invite-role">
        <span className="lt-invite-role-label">角色</span>
        {l.kind === 'project'
          ? <RoleBadge role={l.role as ProjectRole} size="lg" />
          : <span className="lt-invite-role-chip">{roleLabel(l.role)}</span>}
      </div>
      <p className="lt-invite-role-text">{roleDescription(l.kind, l.role)}</p>
      <p className="lt-auth-hint">{meta}</p>
      <hr className="lt-auth-divider" />
      {l.myCurrentRole !== null && roleCovers(l.kind, l.myCurrentRole, l.role) ? (
        <AlreadyMember kind={l.kind} role={l.myCurrentRole} targetId={l.targetId} />
      ) : l.loggedIn ? (
        <AcceptBlock
          token={token}
          onGone={onGone}
          upgrade={l.myCurrentRole === null ? null : upgradeText(l.kind, l.myCurrentRole, l.role)}
        />
      ) : (
        <RegisterBlock token={token} guestKind={isGuestInvite ? l.kind : null} suggestedColor={l.suggestedColorIndex} onGone={onGone} />
      )}
    </div>
  );
}

function targetSubline(l: InviteLookup): string {
  const count = l.memberCount === null ? null : `${l.memberCount} 位成员`;
  if (l.kind === 'project') return [l.channelName ? `# ${l.channelName}` : null, count].filter(Boolean).join(' · ');
  return count ?? '';
}

/**
 * The inviter's avatar. InviteLookup has no colour index, so an anonymous visitor (no users list) gets a
 * neutral circle instead of a guessed user colour (DESIGN §1.1: a colour always means that person).
 */
function InviterAvatar({ id, name }: { id: number; name: string }) {
  const known = useUser(id > 0 ? id : null);
  if (known) return <Avatar user={{ name: known.displayName, colorIndex: known.colorIndex }} size={40} decorative />;
  return <span className="lt-invite-avatar" aria-hidden="true">{avatarInitials(name || '?', 2)}</span>;
}

function SignedInAs({ name }: { name: string }) {
  const qc = useQueryClient();
  return (
    <p className="lt-invite-signed-in">
      你当前以 <strong>{name}</strong> 登录 ·{' '}
      <button
        type="button"
        className="lt-auth-link"
        onClick={async () => {
          await signOut().catch(() => {});
          await qc.invalidateQueries({ queryKey: ['auth', 'inviteLookup'] });
        }}
      >
        切换账号
      </button>
    </p>
  );
}

function AlreadyMember({ kind, role, targetId }: { kind: InviteKind; role: string; targetId: number | null }) {
  const [, navigate] = useLocation();
  const href = kind === 'project' && targetId !== null ? links.project(targetId)
    : kind === 'channel' && targetId !== null ? links.channel(targetId)
    : links.home();
  const label = kind === 'project' ? '打开论文' : kind === 'channel' ? '打开频道' : '进入';
  return (
    <div className="lt-invite-actions" data-layout="column">
      <p className="lt-invite-already">{alreadyMemberText(kind, role)}</p>
      <Button variant="primary" size="lg" block onClick={() => navigate(href)}>{label}</Button>
    </div>
  );
}

function AcceptBlock({ token, onGone, upgrade }: { token: string; onGone: () => void; upgrade: string | null }) {
  const [, navigate] = useLocation();
  const [pending, setPending] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  const accept = async () => {
    setPending(true);
    setAlert(null);
    try {
      const { redirect } = await api('POST /api/invites/accept/:token', { token });
      await loadSession({ force: true }).catch(() => {});
      navigate(redirect);
    } catch (err) {
      setPending(false);
      if (isHttpStatus(err, 410)) onGone();
      else setAlert(messageOf(err));
    }
  };
  return (
    <div className="lt-invite-actions">
      {alert && <p className="lt-auth-alert" role="alert">{alert}</p>}
      {upgrade && <p className="lt-auth-hint lt-invite-upgrade">{upgrade}</p>}
      <Button variant="primary" size="lg" loading={pending} onClick={accept} data-testid={T.inviteAccept}>接受邀请</Button>
      <Button variant="ghost" size="lg" onClick={() => navigate(links.home())}>拒绝</Button>
    </div>
  );
}

/**
 * The new-account form. The colour starts on the server's suggestion (DESIGN §2.1: the colour the fewest people
 * of the group use, the rule registration applies when none is sent); without one, none is preselected.
 */
function RegisterBlock({ token, guestKind, suggestedColor, onGone }: {
  token: string; guestKind: InviteKind | null; suggestedColor: ColorIndex | null; onGone: () => void;
}) {
  const id = useId();
  const [, navigate] = useLocation();
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [colorIndex, setColorIndex] = useState<ColorIndex | null>(suggestedColor);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const errs: FieldErrors = {};
    if (displayName.trim() === '') errs.displayName = '请输入显示名';
    else if (displayName.trim().length > 64) errs.displayName = '显示名最多 64 个字';
    if (username.length < 2 || username.length > 32) errs.username = '用户名要 2–32 个字符';
    else if (!USERNAME_RE.test(username)) errs.username = '只能用小写字母、数字和 _ . -，并以字母或数字开头';
    if (password.length < PASSWORD_MIN_LENGTH) errs.password = `密码至少 ${PASSWORD_MIN_LENGTH} 个字符`;
    setErrors(errs);
    setAlert(null);
    if (Object.keys(errs).length > 0) return;
    setPending(true);
    try {
      const { redirect } = await api('POST /api/auth/register', {}, {
        inviteToken: token, username, displayName: displayName.trim(), password, ...(colorIndex === null ? {} : { colorIndex }),
      });
      await loadSession({ force: true }).catch(() => {});
      navigate(redirect);
    } catch (err) {
      setPending(false);
      if (isHttpStatus(err, 410) || isHttpStatus(err, 404)) {
        onGone();
        return;
      }
      const fields = fieldErrorsOf(err);
      if (Object.keys(fields).length > 0) setErrors(fields);
      else setAlert(messageOf(err));
    }
  };

  return (
    <form className="lt-invite-form" onSubmit={submit} noValidate>
      {alert && <p className="lt-auth-alert" role="alert">{alert}</p>}
      <div className="lt-invite-row">
        <label className="lt-auth-label" htmlFor={`${id}-name`}>显示名</label>
        <div className="lt-invite-control">
          <Input id={`${id}-name`} size="lg" autoComplete="name" value={displayName} invalid={!!errors.displayName}
            data-testid={T.inviteDisplayName} onChange={e => setDisplayName(e.target.value)} />
          {errors.displayName && <FieldError>{errors.displayName}</FieldError>}
        </div>
      </div>
      <div className="lt-invite-row">
        <label className="lt-auth-label" htmlFor={`${id}-user`}>用户名</label>
        <div className="lt-invite-control">
          <Input id={`${id}-user`} size="lg" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username}
            invalid={!!errors.username} data-testid={T.inviteUsername} onChange={e => setUsername(e.target.value.toLowerCase())} />
          {errors.username ? <FieldError>{errors.username}</FieldError> : <p className="lt-auth-hint">a–z 0–9 _ . -</p>}
        </div>
      </div>
      <div className="lt-invite-row">
        <label className="lt-auth-label" htmlFor={`${id}-pw`}>密码</label>
        <div className="lt-invite-control">
          <PasswordInput id={`${id}-pw`} size="lg" autoComplete="new-password" value={password} invalid={!!errors.password}
            data-testid={T.invitePassword} onChange={e => setPassword(e.target.value)} />
          {errors.password ? <FieldError>{errors.password}</FieldError> : <p className="lt-auth-hint">至少 {PASSWORD_MIN_LENGTH} 位</p>}
        </div>
      </div>
      <div className="lt-invite-row">
        <span className="lt-auth-label">你的颜色</span>
        <div className="lt-invite-control">
          <ColorPicker value={colorIndex} onChange={setColorIndex} name={displayName} />
          {colorIndex === null && <p className="lt-auth-hint">不选的话，自动分配组里用得最少的颜色。</p>}
          {errors.colorIndex && <FieldError>{errors.colorIndex}</FieldError>}
        </div>
      </div>
      {guestKind && (
        <p className="lt-auth-hint lt-invite-guest">
          你将以访客身份加入：只能看到受邀的{guestKind === 'project' ? '这篇论文' : '这个频道'}，不能自己加入其他频道。
        </p>
      )}
      <Button type="submit" variant="primary" size="lg" block loading={pending} data-testid={T.inviteAccept}>注册并加入</Button>
      <p className="lt-auth-foot">
        已有账号？<Link href={links.login(links.invite(token))} className="lt-auth-link">登录后再接受</Link>
      </p>
    </form>
  );
}
