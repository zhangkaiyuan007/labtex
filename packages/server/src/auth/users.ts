// User rows and their API shapes (ARCH §3.3 users, §4.7 UserSummary / Me / AdminUserView), plus the
// lookups the auth routes share. `online` is not stored: callers pass the set of users currently online
// (AuthCore.onlineSet(), fed by EventHub presence).

import { DEFAULT_EDITOR_PREFS, EditorPrefsSchema, pickColorIndex } from '@labtex/shared';
import type { AdminUserView, ColorIndex, EditorPrefs, Me, SiteRole, UserSummary } from '@labtex/shared';
import type { Db } from '../contracts.ts';
import { log } from '../log.ts';

export interface UserRow {
  id: number;
  username: string;
  display_name: string;
  email: string | null;
  password_hash: string;
  site_role: SiteRole;
  color_index: number;
  editor_prefs: string;
  must_change_password: number;
  disabled_at: number | null;
  created_at: number;
  last_seen_at: number | null;
}

export const USER_COLUMNS = `id, username, display_name, email, password_hash, site_role, color_index, editor_prefs,
  must_change_password, disabled_at, created_at, last_seen_at`;

export function getUser(db: Db, id: number): UserRow | null {
  return db.get<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`, id) ?? null;
}

/** By username, case-insensitively (the column is COLLATE NOCASE). */
export function getUserByName(db: Db, username: string): UserRow | null {
  return db.get<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE username = ?`, username) ?? null;
}

export function toUserSummary(r: UserRow, online: ReadonlySet<number>): UserSummary {
  return {
    id: r.id, username: r.username, displayName: r.display_name, colorIndex: r.color_index as ColorIndex, siteRole: r.site_role,
    disabled: r.disabled_at !== null, online: r.disabled_at === null && online.has(r.id), lastSeenAt: r.last_seen_at,
  };
}

export function toMe(r: UserRow, online: ReadonlySet<number>): Me {
  return {
    ...toUserSummary(r, online),
    email: r.email,
    editorPrefs: parseEditorPrefs(r.editor_prefs),
    mustChangePassword: r.must_change_password === 1,
  };
}

export function toAdminUserView(r: UserRow, online: ReadonlySet<number>, projectCount: number): AdminUserView {
  return { ...toUserSummary(r, online), email: r.email, createdAt: r.created_at, lastSeenAt: r.last_seen_at, projectCount };
}

/**
 * users.editor_prefs (JSON) over the defaults. Each field is checked on its own, so one bad or obsolete
 * value falls back to its default instead of resetting every preference.
 */
export function parseEditorPrefs(json: string): EditorPrefs {
  let stored: unknown;
  try {
    stored = JSON.parse(json);
  } catch {
    log.warn('users.editor_prefs is not JSON; using defaults');
    return { ...DEFAULT_EDITOR_PREFS };
  }
  const out: Record<string, unknown> = { ...DEFAULT_EDITOR_PREFS };
  if (typeof stored === 'object' && stored !== null) {
    for (const key of Object.keys(DEFAULT_EDITOR_PREFS) as Array<keyof EditorPrefs>) {
      const v = (stored as Record<string, unknown>)[key];
      if (v === undefined) continue;
      const candidate = { ...DEFAULT_EDITOR_PREFS, [key]: v };
      if (EditorPrefsSchema.safeParse(candidate).success) out[key] = v;
    }
  }
  return out as unknown as EditorPrefs;
}

/** §4.2 registration default: the least used colour among enabled users, ties to the smallest index. */
export function defaultColorIndex(db: Db): ColorIndex {
  const counts = new Array<number>(8).fill(0);
  for (const r of db.all<{ c: number; n: number }>(
    `SELECT color_index AS c, count(*) AS n FROM users WHERE disabled_at IS NULL GROUP BY color_index`)) {
    counts[r.c] = r.n;
  }
  return pickColorIndex(counts);
}

/** Site roles in rank order; invites and admin actions only move a user up unless an admin says otherwise. */
export const SITE_ROLE_RANK: Readonly<Record<SiteRole, number>> = { guest: 0, member: 1, admin: 2 };

/** Number of explicit memberships in projects that are not deleted, per user (the admin users table). */
export function projectCounts(db: Db): Map<number, number> {
  const out = new Map<number, number>();
  for (const r of db.all<{ user_id: number; n: number }>(
    `SELECT pm.user_id, count(*) AS n FROM project_members pm JOIN projects p ON p.id = pm.project_id
      WHERE p.deleted_at IS NULL GROUP BY pm.user_id`)) {
    out.set(r.user_id, r.n);
  }
  return out;
}

/** Ids of every enabled user that is not a guest (the hub's 'all' audience). */
export function enabledNonGuestIds(db: Db): number[] {
  return db.all<{ id: number }>(`SELECT id FROM users WHERE disabled_at IS NULL AND site_role <> 'guest'`).map(r => r.id);
}

/** Ids of every enabled user, guests included. */
export function enabledUserIds(db: Db): number[] {
  return db.all<{ id: number }>(`SELECT id FROM users WHERE disabled_at IS NULL`).map(r => r.id);
}
