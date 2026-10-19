// /admin/invites (邀请, DESIGN §2.9): site invites with the share dialog's link block (DESIGN §2.8) — roles
// 管理员 / 成员, the URL shown once right after generating, active links that can only be revoked or
// regenerated.

import { InviteLinks } from '../invites/InviteLinks.tsx';
import { PageSection } from '../shared/PageShell.tsx';
import { inviteRoleOptions } from '../shared/roles.ts';

export function AdminInvites() {
  return (
    <PageSection title="邀请" description="站点邀请：用链接注册的人直接成为组员（或管理员）。论文和频道的邀请在各自的共享对话框里。">
      <InviteLinks
        kind="site"
        targetId={null}
        roles={inviteRoleOptions('site')}
        defaultRole="member"
        createBlocked={null}
        canManageAll
        placement="page"
      />
    </PageSection>
  );
}
