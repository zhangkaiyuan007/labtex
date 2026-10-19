// Types of the auth feature that extend the frozen contracts (ARCH §2.2 rule 3); listed in docs/wp/WP1.md.

/** Query keys of this feature that app/query.ts's qk does not have (it is frozen). Prefixed to stay apart. */
export const authKeys = {
  /** InviteLookup; the viewer's id is part of the key because the answer depends on who asks. */
  inviteLookup: (token: string, viewerId: number | null) => ['auth', 'inviteLookup', token, viewerId] as const,
  /** NetStatsResponse of GET /api/admin/net for one window. */
  adminNet: (windowMs: number) => ['auth', 'adminNet', windowMs] as const,
} as const;
