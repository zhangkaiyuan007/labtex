// /admin/:section? (DESIGN §2.9 管理设置; ARCH §8.1): header "← 返回 │ 管理", a 220-wide navigation and the
// section's content (at most 720 wide). Navigation, in ADMIN_SECTIONS order:
//   运行参数 (settings, with the four SETTINGS_META groups as in-page anchors /admin/settings#compile …)
//   成员 (users) · 邀请 (invites) · 编译队列 (compile, WP9's AdminCompilePanel) · 网络 (net) · 审计 (audit)
// Only site admins get in; everyone else sees a short refusal (the endpoints answer 403 anyway).

import type { SettingsGroup } from '@labtex/shared';
import type { MouseEvent } from 'react';
import { Link, useLocation } from 'wouter';
import type { AdminPageProps, AdminSection } from '../../app/contracts.ts';
import { links } from '../../app/links.ts';
import { usePageTitle } from '../../app/notify.ts';
import { useMe } from '../../app/stores/session.ts';
import { Button } from '../../app/ui/index.ts';
import { AdminAudit } from './admin/AdminAudit.tsx';
import { AdminCompile } from './admin/AdminCompile.tsx';
import { AdminInvites } from './admin/AdminInvites.tsx';
import { AdminNet } from './admin/AdminNet.tsx';
import { AdminSettings, scrollToSettingsGroup } from './admin/AdminSettings.tsx';
import { AdminUsers } from './admin/AdminUsers.tsx';
import { SETTINGS_GROUPS } from './admin/settingsForm.ts';
import { PageHeader } from './shared/PageShell.tsx';
import './admin/admin.css';
import './shared/PageShell.css';

/** Navigation labels (DESIGN §2.9). */
export const ADMIN_SECTION_LABELS: Readonly<Record<AdminSection, string>> = {
  settings: '运行参数',
  users: '成员',
  invites: '邀请',
  compile: '编译队列',
  net: '网络',
  audit: '审计',
};

const ORDER: readonly AdminSection[] = ['settings', 'users', 'invites', 'compile', 'net', 'audit'];

export function AdminPage({ section }: AdminPageProps) {
  usePageTitle(`${ADMIN_SECTION_LABELS[section]} · 管理`);
  const me = useMe();
  const [, navigate] = useLocation();
  if (me?.siteRole !== 'admin') {
    return (
      <div className="lt-pageshell">
        <PageHeader title="管理" />
        <main className="lt-pageshell-content">
          <div className="lt-adminpage-forbidden">
            <p className="lt-adminpage-forbidden-text">只有管理员能进入管理页。</p>
            <Button variant="secondary" onClick={() => navigate(links.home())}>回到首页</Button>
          </div>
        </main>
      </div>
    );
  }
  return (
    <div className="lt-pageshell">
      <PageHeader title="管理" />
      <div className="lt-adminpage-body">
        <AdminNav section={section} />
        <main className="lt-adminpage-content" aria-label={ADMIN_SECTION_LABELS[section]}>
          {section === 'settings' && <AdminSettings />}
          {section === 'users' && <AdminUsers />}
          {section === 'invites' && <AdminInvites />}
          {section === 'compile' && <AdminCompile />}
          {section === 'net' && <AdminNet />}
          {section === 'audit' && <AdminAudit />}
        </main>
      </div>
    </div>
  );
}

function AdminNav({ section }: { section: AdminSection }) {
  const [, navigate] = useLocation();
  /** A group anchor: scroll on the settings page itself, otherwise open it with the hash. */
  const openGroup = (e: MouseEvent, group: SettingsGroup) => {
    e.preventDefault();
    if (section === 'settings' && scrollToSettingsGroup(group)) {
      history.replaceState(history.state, '', `${links.admin('settings')}#${group}`);
      return;
    }
    navigate(`${links.admin('settings')}#${group}`);
  };
  return (
    <nav className="lt-adminpage-nav" aria-label="管理">
      <ul className="lt-adminpage-nav-list">
        {ORDER.map(s => (
          <li key={s}>
            <Link
              href={links.admin(s)}
              className="lt-adminpage-nav-item"
              aria-current={s === section ? 'page' : undefined}
              data-testid={`admin-nav-${s}`}
            >
              {ADMIN_SECTION_LABELS[s]}
            </Link>
            {s === 'settings' && (
              <ul className="lt-adminpage-nav-sub">
                {SETTINGS_GROUPS.map(g => (
                  <li key={g.id}>
                    <a
                      href={`${links.admin('settings')}#${g.id}`}
                      className="lt-adminpage-nav-item"
                      data-sub=""
                      onClick={e => openGroup(e, g.id)}
                    >
                      {g.title}
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </nav>
  );
}
