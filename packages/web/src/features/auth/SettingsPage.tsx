// /settings (DESIGN §2.9 个人设置; ARCH §8.1): each person's own account and preferences, in DESIGN's
// sections — 资料 · 密码 · 登录设备 · 访问令牌 · 外观 · 编辑器 · 编译 · 聊天 · 通知. Behind the session gate, so `me` is
// there (from the server or the session snapshot).

import { usePageTitle } from '../../app/notify.ts';
import { useMe } from '../../app/stores/session.ts';
import { Skeleton } from '../../app/ui/index.ts';
import { NotifySection } from './settings/NotifySection.tsx';
import { PreferenceSections } from './settings/PreferenceSections.tsx';
import { PasswordSection, ProfileSection } from './settings/ProfileSection.tsx';
import { SessionsSection } from './settings/SessionsSection.tsx';
import { TokensSection } from './settings/TokensSection.tsx';
import { PageHeader } from './shared/PageShell.tsx';
import './settings/settings.css';
import './shared/PageShell.css';

export function SettingsPage() {
  usePageTitle('个人设置 · labtex');
  const me = useMe();
  return (
    <div className="lt-pageshell">
      <PageHeader title="个人设置" />
      <main className="lt-pageshell-content">
        {me === null ? (
          <Skeleton lines={6} label="正在加载" />
        ) : (
          <>
            <ProfileSection me={me} />
            <PasswordSection />
            <SessionsSection />
            <TokensSection />
            <PreferenceSections me={me} />
            <NotifySection />
          </>
        )}
      </main>
    </div>
  );
}
