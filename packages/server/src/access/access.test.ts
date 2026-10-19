// AccessService, table-driven (ARCH §11 WP0 acceptance): every ProjectAction × 4 roles × {explicit,
// channel-derived, admin}, plus guests (no derivation) and archived projects (read-only); every
// ChannelAction × the 6 identities of the channel matrix; topicAccess; audiences; caching.

import {
  CHANNEL_ACTIONS, CHANNEL_IDENTITIES, PROJECT_ACTION_MIN_ROLE, PROJECT_ACTIONS, PROJECT_ROLES, can, canChannel,
} from '@labtex/shared';
import type { ChannelIdentity, ProjectAction, ProjectRole } from '@labtex/shared';
import { beforeAll, describe, expect, test } from 'vitest';
import { SqliteSettingsStore } from '../config/settings.ts';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import {
  addChannelMember, addProjectMember, insertChannel, insertProject, insertTopic, insertUser,
} from '../testing/factories.ts';
import { SqlAccessService } from './access.ts';

function setup(now: () => number = Date.now) {
  const db = openDb(':memory:');
  migrate(db);
  const settings = new SqliteSettingsStore(db);
  const access = new SqlAccessService({ db, settings }, { now });
  return { db, settings, access };
}

/** requireProject's outcome as a value: the role, 403 or 404. */
function outcome(access: SqlAccessService, userId: number, projectId: number, action: ProjectAction): ProjectRole | 403 | 404 {
  try {
    return access.requireProject(userId, projectId, action);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'forbidden') return 403;
    if (code === 'not_found') return 404;
    throw e;
  }
}

function channelOutcome(access: SqlAccessService, userId: number, channelId: number, action: (typeof CHANNEL_ACTIONS)[number],
                        ctx?: { ownTopic?: boolean }): 'ok' | 403 | 404 {
  try {
    access.requireChannel(userId, channelId, action, ctx);
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code === 'forbidden' ? 403 : 404;
  }
}

type Source = 'explicit' | 'channel' | 'admin';
const SOURCES: Source[] = ['explicit', 'channel', 'admin'];

describe('project roles × actions', () => {
  let db: SqliteDb;
  let access: SqlAccessService;
  /** `${role}/${source}` → the user and project of that cell; absent = combination does not exist. */
  const cells = new Map<string, { userId: number; projectId: number }>();

  beforeAll(async () => {
    ({ db, access } = setup());
    const creator = insertUser(db).id;
    for (const role of PROJECT_ROLES) {
      for (const source of SOURCES) {
        if (source === 'channel' && role === 'owner') continue;          // channel_role cannot be owner
        const ch = insertChannel(db, creator);
        if (source === 'explicit' && role === 'owner') {
          const owner = insertUser(db).id;
          const p = await insertProject(db, owner, { channelId: ch.id, channelRole: 'none' });
          cells.set(`${role}/${source}`, { userId: owner, projectId: p.id });
          continue;
        }
        const p = await insertProject(db, creator, {
          channelId: ch.id, channelRole: source === 'channel' ? (role as Exclude<ProjectRole, 'owner'>) : 'none',
        });
        const u = insertUser(db, { siteRole: source === 'admin' ? 'admin' : 'member' }).id;
        if (source === 'explicit') addProjectMember(db, p.id, u, role);
        if (source === 'channel') addChannelMember(db, ch.id, u);
        if (source === 'admin' && role !== 'owner') addProjectMember(db, p.id, u, role);
        cells.set(`${role}/${source}`, { userId: u, projectId: p.id });
      }
    }
  });

  const rows = PROJECT_ACTIONS.flatMap(action => PROJECT_ROLES.flatMap(role => SOURCES
    .filter(source => !(source === 'channel' && role === 'owner'))
    .map(source => ({ action, role, source }))));

  test.each(rows)('$action · $role · $source', ({ action, role, source }) => {
    const { userId, projectId } = cells.get(`${role}/${source}`)!;
    const effective: ProjectRole = source === 'admin' ? 'owner' : role;
    expect(access.projectRole(userId, projectId)).toBe(effective);
    // Default site switches: editors may invite, full shell-escape is off for everyone.
    const allowed = can(effective, action, { editorsCanInvite: true, allowFullShellEscape: false });
    expect(outcome(access, userId, projectId, action)).toBe(allowed ? effective : 403);
  });

  test('the matrix really differs by role (sanity check of the table above)', () => {
    expect(PROJECT_ACTION_MIN_ROLE['file.write']).toBe('editor');
    const { userId, projectId } = cells.get('viewer/explicit')!;
    expect(outcome(access, userId, projectId, 'file.write')).toBe(403);
    expect(outcome(access, userId, projectId, 'project.read')).toBe('viewer');
  });
});

describe('project special cases', () => {
  test('guests derive nothing from channel membership; explicit roles still count', async () => {
    const { db, access } = setup();
    const owner = insertUser(db).id;
    const ch = insertChannel(db, owner);
    const p = await insertProject(db, owner, { channelId: ch.id, channelRole: 'editor' });
    const other = await insertProject(db, owner, { channelId: ch.id, channelRole: 'editor' });
    const guest = insertUser(db, { siteRole: 'guest' }).id;
    const member = insertUser(db).id;
    addChannelMember(db, ch.id, guest);
    addChannelMember(db, ch.id, member);
    expect(access.projectRole(member, p.id)).toBe('editor');
    expect(access.projectRole(guest, p.id)).toBeNull();
    for (const action of PROJECT_ACTIONS) expect(outcome(access, guest, p.id, action)).toBe(404);

    addProjectMember(db, p.id, guest, 'viewer');            // as a viewer project invite would
    access.invalidate({ projectId: p.id });
    expect(access.projectRole(guest, p.id)).toBe('viewer');
    expect(access.projectRole(guest, other.id)).toBeNull(); // §9.2: the same channel's other papers stay closed
  });

  test.each(PROJECT_ACTIONS.flatMap(action => PROJECT_ROLES.map(role => ({ action, role }))))(
    'archived project: $action · $role', async ({ action, role }) => {
      const { db, access } = setup();
      const owner = insertUser(db).id;
      const ch = insertChannel(db, owner);
      const p = await insertProject(db, owner, { channelId: ch.id, channelRole: 'none', archived: true });
      let u = owner;
      if (role !== 'owner') {
        u = insertUser(db).id;
        addProjectMember(db, p.id, u, role);
      }
      const allowed = can(role, action, { archived: true, editorsCanInvite: true, allowFullShellEscape: false });
      expect(outcome(access, u, p.id, action)).toBe(allowed ? role : 403);
    });

  test('archived: writes are refused but compile.run and project.admin stay', async () => {
    const { db, access } = setup();
    const owner = insertUser(db).id;
    const p = await insertProject(db, owner, { channelId: insertChannel(db, owner).id, archived: true });
    for (const a of ['file.write', 'settings.compile', 'history.write', 'invite.create'] as const) expect(outcome(access, owner, p.id, a)).toBe(403);
    expect(outcome(access, owner, p.id, 'compile.run')).toBe('owner');
    expect(outcome(access, owner, p.id, 'project.admin')).toBe('owner');
  });

  test('deleted project, disabled user, archived channel, channel_role none, max(explicit, derived)', async () => {
    const { db, access } = setup();
    const owner = insertUser(db).id;
    const admin = insertUser(db, { siteRole: 'admin' }).id;
    const ch = insertChannel(db, owner);
    const deleted = await insertProject(db, owner, { channelId: ch.id, deleted: true });
    expect(access.projectRole(owner, deleted.id)).toBeNull();
    expect(access.projectRole(admin, deleted.id)).toBeNull();
    expect(outcome(access, admin, deleted.id, 'project.read')).toBe(404);

    const p = await insertProject(db, owner, { channelId: ch.id, channelRole: 'editor' });
    const u = insertUser(db).id;
    addChannelMember(db, ch.id, u);
    addProjectMember(db, p.id, u, 'viewer');
    access.invalidate({ projectId: p.id, channelId: ch.id }); // the channel's members were cached above
    expect(access.projectRole(u, p.id)).toBe('editor');      // max(viewer, editor)

    db.run(`UPDATE projects SET channel_role = 'none' WHERE id = ?`, p.id);
    access.invalidate({ projectId: p.id });
    expect(access.projectRole(u, p.id)).toBe('viewer');

    db.run(`UPDATE projects SET channel_role = 'commenter' WHERE id = ?`, p.id);
    db.run(`UPDATE channels SET archived_at = 1 WHERE id = ?`, ch.id);
    access.invalidate({ projectId: p.id, channelId: ch.id });
    expect(access.projectRole(u, p.id)).toBe('viewer');      // archived channel: no derivation

    db.run(`UPDATE users SET disabled_at = 1 WHERE id = ?`, u);
    access.invalidate({ userId: u });
    expect(access.projectRole(u, p.id)).toBeNull();
    expect(access.projectRole(u, 999_999)).toBeNull();
  });

  test('site switches: editorsCanInvite and allowFullShellEscape', async () => {
    const { db, access, settings } = setup();
    const owner = insertUser(db).id;
    const p = await insertProject(db, owner, { channelId: insertChannel(db, owner).id, channelRole: 'none' });
    const editor = insertUser(db).id;
    addProjectMember(db, p.id, editor, 'editor');
    expect(outcome(access, editor, p.id, 'invite.create')).toBe('editor');
    expect(outcome(access, owner, p.id, 'shell.full')).toBe(403);
    settings.patch({ limits: { editorsCanInvite: false }, compile: { allowFullShellEscape: true } }, 0);
    expect(outcome(access, editor, p.id, 'invite.create')).toBe(403);
    expect(outcome(access, owner, p.id, 'invite.create')).toBe('owner');
    expect(outcome(access, owner, p.id, 'shell.full')).toBe('owner');
  });

  test("admin override is audited once per admin, project and day, only when it is the override that grants access", async () => {
    let clock = Date.UTC(2026, 9, 14, 8);
    const { db, access } = setup(() => clock);
    const owner = insertUser(db).id;
    const admin = insertUser(db, { siteRole: 'admin' }).id;
    const p = await insertProject(db, owner, { channelId: insertChannel(db, owner).id, channelRole: 'none' });
    const audits = () => db.all<{ target: string }>(`SELECT target FROM audit_log WHERE action = 'admin.override' AND user_id = ?`, admin);
    access.requireProject(admin, p.id, 'project.read');
    access.requireProject(admin, p.id, 'file.write');
    expect(audits()).toEqual([{ target: `project:${p.id}` }]);
    clock += 86_400_000;
    access.requireProject(admin, p.id, 'project.read');
    expect(audits()).toHaveLength(2);

    addProjectMember(db, p.id, admin, 'editor');
    access.invalidate({ projectId: p.id });
    clock += 86_400_000;
    access.requireProject(admin, p.id, 'file.write');        // own role suffices: no override
    expect(audits()).toHaveLength(2);
    access.requireProject(admin, p.id, 'project.admin');     // needs owner: override
    expect(audits()).toHaveLength(3);
  });
});

describe('channel actions × identities', () => {
  let db: SqliteDb;
  let access: SqlAccessService;
  const who = {} as Record<ChannelIdentity, { userId: number; channelId: number }>;

  beforeAll(() => {
    ({ db, access } = setup());
    const chAdmin = insertUser(db).id;
    const pub = insertChannel(db, chAdmin, { visibility: 'public' }).id;
    const priv = insertChannel(db, chAdmin, { visibility: 'private' }).id;
    const member = insertUser(db).id;
    addChannelMember(db, pub, member);
    who['nonmember-public'] = { userId: insertUser(db).id, channelId: pub };
    who['nonmember-private'] = { userId: insertUser(db).id, channelId: priv };
    who['guest-nonmember'] = { userId: insertUser(db, { siteRole: 'guest' }).id, channelId: pub };
    who.member = { userId: member, channelId: pub };
    who['channel-admin'] = { userId: chAdmin, channelId: pub };
    who['site-admin'] = { userId: insertUser(db, { siteRole: 'admin' }).id, channelId: priv };
  });

  const rows = CHANNEL_ACTIONS.flatMap(action => CHANNEL_IDENTITIES.map(identity => ({ action, identity })));

  test.each(rows)('$action · $identity', ({ action, identity }) => {
    const { userId, channelId } = who[identity];
    const expected = !canChannel(identity, 'channel.read') ? 404 : canChannel(identity, action) ? 'ok' : 403;
    expect(channelOutcome(access, userId, channelId, action)).toBe(expected);
  });

  test("topic.manage: a member may manage only the topics they created ('own')", () => {
    const { userId, channelId } = who.member;
    expect(channelOutcome(access, userId, channelId, 'topic.manage')).toBe(403);
    expect(channelOutcome(access, userId, channelId, 'topic.manage', { ownTopic: true })).toBe('ok');
    const outsider = who['nonmember-public'];
    expect(channelOutcome(access, outsider.userId, outsider.channelId, 'topic.manage', { ownTopic: true })).toBe(403);
  });

  test('channelAccess reports read, membership and role', () => {
    expect(access.channelAccess(who.member.userId, who.member.channelId)).toEqual({ canRead: true, isMember: true, role: 'member' });
    expect(access.channelAccess(who['channel-admin'].userId, who.member.channelId)).toEqual({ canRead: true, isMember: true, role: 'admin' });
    expect(access.channelAccess(who['nonmember-public'].userId, who.member.channelId)).toEqual({ canRead: true, isMember: false, role: null });
    expect(access.channelAccess(who['nonmember-private'].userId, who['nonmember-private'].channelId)).toEqual({ canRead: false, isMember: false, role: null });
    expect(access.channelAccess(who['guest-nonmember'].userId, who.member.channelId)).toEqual({ canRead: false, isMember: false, role: null });
    expect(access.channelAccess(who.member.userId, 424242)).toEqual({ canRead: false, isMember: false, role: null });
  });

  test('a guest who joined counts as a member; disabled users can do nothing', () => {
    const guest = who['guest-nonmember'];
    addChannelMember(db, guest.channelId, guest.userId);
    access.invalidate({ channelId: guest.channelId });
    expect(channelOutcome(access, guest.userId, guest.channelId, 'message.post')).toBe('ok');
    db.run('UPDATE users SET disabled_at = 1 WHERE id = ?', who.member.userId);
    access.invalidate({ userId: who.member.userId });
    expect(channelOutcome(access, who.member.userId, who.member.channelId, 'channel.read')).toBe(404);
  });
});

describe('topicAccess', () => {
  test('discussion topics follow the channel; paper topics add the project-role path', async () => {
    const { db, access } = setup();
    const owner = insertUser(db).id;
    const pub = insertChannel(db, owner, { visibility: 'public' });
    const priv = insertChannel(db, owner, { visibility: 'private' });
    const discussion = insertTopic(db, pub.id, owner);
    const p = await insertProject(db, owner, { channelId: priv.id, channelRole: 'editor' });
    const outsider = insertUser(db).id;
    const viewer = insertUser(db).id;
    const commenter = insertUser(db).id;
    const guestMember = insertUser(db, { siteRole: 'guest' }).id;
    const guestOutside = insertUser(db, { siteRole: 'guest' }).id;
    addProjectMember(db, p.id, viewer, 'viewer');
    addProjectMember(db, p.id, commenter, 'commenter');
    addChannelMember(db, priv.id, guestMember);

    expect(access.topicAccess(outsider, discussion)).toEqual({ canRead: true, canPost: false });   // public, not joined
    expect(access.topicAccess(guestOutside, discussion)).toEqual({ canRead: false, canPost: false });
    expect(access.topicAccess(owner, discussion)).toEqual({ canRead: true, canPost: true });

    expect(access.topicAccess(outsider, p.topicId)).toEqual({ canRead: false, canPost: false });
    expect(access.topicAccess(viewer, p.topicId)).toEqual({ canRead: true, canPost: false });
    expect(access.topicAccess(commenter, p.topicId)).toEqual({ canRead: true, canPost: true });
    expect(access.topicAccess(guestMember, p.topicId)).toEqual({ canRead: true, canPost: true });     // via the channel
    expect(access.topicAccess(owner, 999_999)).toEqual({ canRead: false, canPost: false });
  });
});

describe('audiences and caching', () => {
  test('usersForProject matches projectRole for every user; usersForChannel', async () => {
    const { db, access } = setup();
    const owner = insertUser(db).id;
    const ch = insertChannel(db, owner, { visibility: 'private' });
    const pub = insertChannel(db, owner, { visibility: 'public' });
    const p = await insertProject(db, owner, { channelId: ch.id, channelRole: 'viewer' });
    const users = {
      explicit: insertUser(db).id, channelMember: insertUser(db).id, guestMember: insertUser(db, { siteRole: 'guest' }).id,
      admin: insertUser(db, { siteRole: 'admin' }).id, disabledAdmin: insertUser(db, { siteRole: 'admin', disabled: true }).id,
      stranger: insertUser(db).id,
    };
    addProjectMember(db, p.id, users.explicit, 'commenter');
    addChannelMember(db, ch.id, users.channelMember);
    addChannelMember(db, ch.id, users.guestMember);
    const audience = access.usersForProject(p.id);
    for (const id of [owner, ...Object.values(users)]) {
      expect(audience.includes(id), `user ${id}`).toBe(access.projectRole(id, p.id) !== null);
    }
    expect(audience.sort()).toEqual([owner, users.explicit, users.channelMember, users.admin].sort());
    expect(access.usersForChannel(pub.id)).toBe('all');
    expect((access.usersForChannel(ch.id) as number[]).sort())
      .toEqual([owner, users.channelMember, users.guestMember, users.admin].sort());
    expect(access.usersForChannel(424242)).toEqual([]);
  });

  test('lookups are cached until invalidate() or the TTL', async () => {
    let clock = 0;
    const { db, access } = setup(() => clock);
    const owner = insertUser(db).id;
    const p = await insertProject(db, owner, { channelId: insertChannel(db, owner).id, channelRole: 'none' });
    const u = insertUser(db).id;
    expect(access.projectRole(u, p.id)).toBeNull();
    expect(access.usersForProject(p.id)).toEqual([owner]);

    addProjectMember(db, p.id, u, 'editor');
    expect(access.projectRole(u, p.id)).toBeNull();          // still cached
    access.invalidate({ projectId: p.id });
    expect(access.projectRole(u, p.id)).toBe('editor');
    expect(access.usersForProject(p.id).sort()).toEqual([owner, u].sort());

    db.run('DELETE FROM project_members WHERE user_id = ?', u);
    clock += 31_000;                                          // past the 30 s TTL
    expect(access.projectRole(u, p.id)).toBeNull();
  });

  test('misses are not cached: a project, channel or user looked up before it exists is found once it does', async () => {
    const { db, access } = setup(() => 0);                    // a frozen clock: only invalidate() or a miss reloads
    const owner = insertUser(db).id;
    const ch = insertChannel(db, owner, { visibility: 'private' });
    const nextProject = (db.get<{ id: number }>('SELECT max(id) AS id FROM projects')?.id ?? 0) + 1;
    const nextChannel = ch.id + 1;
    const nextUser = owner + 1000;
    // Someone probes ids that do not exist yet (a stale link, GET /api/projects/<next id>).
    expect(access.projectRole(owner, nextProject)).toBeNull();
    expect(access.channelAccess(owner, nextChannel).canRead).toBe(false);
    expect(access.usersForChannel(nextChannel)).toEqual([]);
    expect(access.projectRole(nextUser, nextProject)).toBeNull();

    const p = await insertProject(db, owner, { channelId: ch.id });
    expect(p.id).toBe(nextProject);
    const ch2 = insertChannel(db, owner, { visibility: 'private' });
    expect(ch2.id).toBe(nextChannel);
    // No invalidate(): the creators see what they just created.
    expect(access.projectRole(owner, p.id)).toBe('owner');
    expect(access.channelAccess(owner, ch2.id)).toMatchObject({ canRead: true, isMember: true, role: 'admin' });
    expect(access.usersForChannel(ch2.id)).toEqual([owner]);
  });
});
