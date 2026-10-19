// WP1 entry (ARCH §8.4, AuthModule in app/contracts.ts): the sign-in, invite, personal settings and admin pages,
// and the invite UI other features embed.
//
//   LoginPage            /login (outside the session gate)
//   InvitePage           /invite/:token (outside the session gate): lookup → register or accept → redirect
//   SettingsPage         /settings
//   AdminPage            /admin/:section? — settings / users / invites / compile / net / audit
//   InviteDialog         channel invites (WP2's channel info column) and site invites
//   InviteLinkSection    the paper's invite links, embedded in WP3's ShareDialog

export { AdminPage } from './AdminPage.tsx';
export { InviteDialog, InviteLinkSection } from './InviteDialog.tsx';
export { InvitePage } from './InvitePage.tsx';
export { LoginPage } from './LoginPage.tsx';
export { SettingsPage } from './SettingsPage.tsx';
