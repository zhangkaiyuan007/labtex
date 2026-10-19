import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ARCHIVED_DENIED_ACTIONS, CAN_DEFAULTS, CHANNEL_ACTIONS, CHANNEL_IDENTITIES, PROJECT_ACTIONS, PROJECT_ROLES, can, canChannel,
  canCreateChannel, canCreateProject, canGrantProjectRole, channelIdentity, effectiveProjectRole, maxProjectRole,
  topicAccessFor, type ChannelIdentity, type ProjectRoleInputs,
} from './permissions.ts';
import { DEFAULT_RUNTIME_SETTINGS } from './settings.ts';
import type { ChannelAction, ProjectAction, ProjectRole } from './types.ts';

// The §4.3 project matrix, transcribed independently of PROJECT_ACTION_MIN_ROLE (✓* = editor with
// editorsCanInvite on, which is the default).
//                                   viewer commenter editor owner
const PROJECT_MATRIX: Record<ProjectAction, [boolean, boolean, boolean, boolean]> = {
  'project.read':     [true,  true,  true,  true],
  'collab.connect':   [true,  true,  true,  true],
  'compile.run':      [true,  true,  true,  true],
  'compile.stop':     [false, false, true,  true],
  'comment.read':     [true,  true,  true,  true],
  'comment.write':    [false, true,  true,  true],
  'comment.moderate': [false, false, true,  true],
  'file.write':       [false, false, true,  true],
  'settings.compile': [false, false, true,  true],
  'history.write':    [false, false, true,  true],
  'invite.create':    [false, false, true,  true],
  'members.manage':   [false, false, false, true],
  'project.admin':    [false, false, false, true],
  'shell.full':       [false, false, false, true],
};

describe('project permissions', () => {
  it("can()'s switch defaults are the runtime settings' defaults (written as literals: no settings.ts import)", () => {
    expect(CAN_DEFAULTS).toEqual({
      editorsCanInvite: DEFAULT_RUNTIME_SETTINGS.limits.editorsCanInvite,
      allowFullShellEscape: DEFAULT_RUNTIME_SETTINGS.compile.allowFullShellEscape,
    });
    // Without a context, can() answers as the defaults say.
    expect(can('editor', 'invite.create')).toBe(DEFAULT_RUNTIME_SETTINGS.limits.editorsCanInvite);
    expect(can('owner', 'shell.full')).toBe(DEFAULT_RUNTIME_SETTINGS.compile.allowFullShellEscape);
  });

  it('permissions.ts does not import settings.ts (it would pull the settings metadata into every caller\'s chunk)', () => {
    const src = readFileSync(new URL('./permissions.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from '\.\/settings\.ts'/);
  });

  it('lists every action exactly once', () => {
    expect(new Set(PROJECT_ACTIONS).size).toBe(PROJECT_ACTIONS.length);
    expect([...PROJECT_ACTIONS].sort()).toEqual(Object.keys(PROJECT_MATRIX).sort());
  });

  it.each(PROJECT_ACTIONS)('%s follows the §4.3 matrix', action => {
    const allSwitchesOn = { editorsCanInvite: true, allowFullShellEscape: true };
    PROJECT_ROLES.forEach((role, i) => {
      expect(can(role, action, allSwitchesOn), `${role} × ${action}`).toBe(PROJECT_MATRIX[action][i]);
    });
  });

  it('denies everything without a role', () => {
    for (const action of PROJECT_ACTIONS) {
      expect(can(null, action)).toBe(false);
      expect(can(undefined, action)).toBe(false);
    }
  });

  it('makes archived projects read-only but keeps compile.run and project.admin', () => {
    const archived = { archived: true, editorsCanInvite: true, allowFullShellEscape: true };
    expect([...ARCHIVED_DENIED_ACTIONS].sort()).toEqual(['file.write', 'history.write', 'invite.create', 'settings.compile']);
    for (const action of ARCHIVED_DENIED_ACTIONS) expect(can('owner', action, archived)).toBe(false);
    expect(can('viewer', 'compile.run', archived)).toBe(true);
    expect(can('owner', 'project.admin', archived)).toBe(true);
    expect(can('viewer', 'project.read', archived)).toBe(true);
    expect(can('commenter', 'comment.write', archived)).toBe(true);
  });

  it('lets editors invite only while editorsCanInvite is on (default on)', () => {
    expect(can('editor', 'invite.create')).toBe(true);
    expect(can('editor', 'invite.create', { editorsCanInvite: false })).toBe(false);
    expect(can('owner', 'invite.create', { editorsCanInvite: false })).toBe(true);
  });

  it('requires the admin switch for shell.full (default off)', () => {
    expect(can('owner', 'shell.full')).toBe(false);
    expect(can('owner', 'shell.full', { allowFullShellEscape: true })).toBe(true);
    expect(can('editor', 'shell.full', { allowFullShellEscape: true })).toBe(false);
  });

  it('caps invite roles at the inviter and never grants owner', () => {
    expect(canGrantProjectRole('editor', 'editor')).toBe(true);
    expect(canGrantProjectRole('editor', 'viewer')).toBe(true);
    expect(canGrantProjectRole('commenter', 'editor')).toBe(false);
    expect(canGrantProjectRole('owner', 'owner')).toBe(false);
    expect(canGrantProjectRole(null, 'viewer')).toBe(false);
  });

  it('orders roles by rank', () => {
    expect(maxProjectRole('viewer', 'editor')).toBe('editor');
    expect(maxProjectRole('owner', 'commenter')).toBe('owner');
    expect(maxProjectRole(null, 'viewer')).toBe('viewer');
    expect(maxProjectRole(null, null)).toBe(null);
  });
});

describe('effective project role', () => {
  const base: ProjectRoleInputs = {
    projectDeleted: false, userDisabled: false, siteRole: 'member', explicitRole: null,
    channelRole: 'editor', channelArchived: false, isChannelMember: true,
  };
  const role = (p: Partial<ProjectRoleInputs>) => effectiveProjectRole({ ...base, ...p });

  it('derives the channel role for channel members (joining a channel opens its papers)', () => {
    expect(role({})).toBe('editor');
    expect(role({ channelRole: 'commenter' })).toBe('commenter');
    expect(role({ isChannelMember: false })).toBe(null);
  });

  it('takes the higher of explicit and derived', () => {
    expect(role({ explicitRole: 'owner' })).toBe('owner');
    expect(role({ explicitRole: 'viewer' })).toBe('editor');
    expect(role({ explicitRole: 'commenter', channelRole: 'viewer' })).toBe('commenter');
  });

  it('gives guests no derived role, only explicit grants', () => {
    expect(role({ siteRole: 'guest' })).toBe(null);
    expect(role({ siteRole: 'guest', explicitRole: 'viewer' })).toBe('viewer');
  });

  it('derives nothing from an archived channel or channel_role none', () => {
    expect(role({ channelArchived: true })).toBe(null);
    expect(role({ channelRole: 'none' })).toBe(null);
    expect(role({ channelRole: 'none', explicitRole: 'commenter' })).toBe('commenter');
  });

  it('makes site admins owners, and nobody anything on deleted projects or when disabled', () => {
    expect(role({ siteRole: 'admin', isChannelMember: false })).toBe('owner');
    expect(role({ projectDeleted: true, explicitRole: 'owner' })).toBe(null);
    expect(role({ userDisabled: true, siteRole: 'admin' })).toBe(null);
  });
});

// The §4.3 channel matrix, transcribed independently ('own' = only topics the user created; '—' = false).
//                           nm-public nm-private guest   member  ch-admin site-admin
type Row = [boolean | 'own', boolean | 'own', boolean | 'own', boolean | 'own', boolean | 'own', boolean | 'own'];
const CHANNEL_MATRIX: Record<ChannelAction, Row> = {
  'channel.read':      [true,  false, false, true,  true, true],
  'channel.join':      [true,  false, false, false, false, true],
  'message.post':      [false, false, false, true,  true, true],
  'message.editOwn':   [false, false, false, true,  true, true],
  'message.deleteOwn': [false, false, false, true,  true, true],
  'message.moderate':  [false, false, false, false, true, true],
  'topic.manage':      [false, false, false, 'own', true, true],
  'channel.manage':    [false, false, false, false, true, true],
};

describe('channel permissions', () => {
  it.each(CHANNEL_ACTIONS)('%s follows the §4.3 matrix', action => {
    CHANNEL_IDENTITIES.forEach((identity, i) => {
      const cell = CHANNEL_MATRIX[action][i];
      if (cell === 'own') {
        expect(canChannel(identity, action, { ownTopic: true })).toBe(true);
        expect(canChannel(identity, action, { ownTopic: false })).toBe(false);
        expect(canChannel(identity, action)).toBe(false);
      } else {
        expect(canChannel(identity, action, { ownTopic: true }), `${identity} × ${action}`).toBe(cell);
      }
    });
  });

  it('maps users to matrix columns', () => {
    const id = (siteRole: 'admin' | 'member' | 'guest', visibility: 'public' | 'private', memberRole: 'admin' | 'member' | null) =>
      channelIdentity({ siteRole, visibility, memberRole });
    const cases: Array<[ChannelIdentity, ChannelIdentity]> = [
      [id('member', 'public', null), 'nonmember-public'],
      [id('member', 'private', null), 'nonmember-private'],
      [id('guest', 'public', null), 'guest-nonmember'],
      [id('guest', 'private', null), 'guest-nonmember'],
      [id('member', 'private', 'member'), 'member'],
      [id('guest', 'private', 'member'), 'member'],     // a guest who joined counts as a member
      [id('member', 'public', 'admin'), 'channel-admin'],
      [id('admin', 'private', null), 'site-admin'],
      [id('admin', 'public', 'member'), 'site-admin'],
    ];
    for (const [got, want] of cases) expect(got).toBe(want);
  });

  it('lets members (not guests) create channels while the switch is on', () => {
    expect(canCreateChannel('member', true)).toBe(true);
    expect(canCreateChannel('member', false)).toBe(false);
    expect(canCreateChannel('admin', false)).toBe(true);
    expect(canCreateChannel('guest', true)).toBe(false);
  });

  it('forbids guests to create projects', () => {
    expect(canCreateProject('guest')).toBe(false);
    expect(canCreateProject('member')).toBe(true);
    expect(canCreateProject('admin')).toBe(true);
  });
});

describe('topic access', () => {
  const none = { canRead: false, canPost: false };
  const readOnly = { canRead: true, canPost: false };
  const roles: Array<ProjectRole | null> = [null, 'viewer', 'commenter', 'editor', 'owner'];

  it('opens paper topics to project members: read from viewer, post from commenter', () => {
    expect(roles.map(r => topicAccessFor('paper', none, r))).toEqual([
      { canRead: false, canPost: false },
      { canRead: true, canPost: false },
      { canRead: true, canPost: true },
      { canRead: true, canPost: true },
      { canRead: true, canPost: true },
    ]);
    expect(topicAccessFor('paper', readOnly, null)).toEqual(readOnly);
  });

  it('applies only the channel rules to other topics', () => {
    for (const kind of ['general', 'discussion'] as const) {
      expect(topicAccessFor(kind, none, 'owner')).toEqual(none);
      expect(topicAccessFor(kind, readOnly, 'owner')).toEqual(readOnly);
    }
  });
});
