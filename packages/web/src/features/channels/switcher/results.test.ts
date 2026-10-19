// ⌘K results (DESIGN §4.15): grouped, at most 8 each, prefix matches first, files only in a workspace,
// people lead to whoever they are editing with (follow) and are otherwise not a target.

import type { FileEntry, ProjectPresence, ProjectSummary, Topic } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import { channel, userSummary } from '../../../app/testing/fixtures.ts';
import { GROUP_MAX, matchRank, selectable, switcherGroups, type SwitcherData } from './results.ts';

function topic(id: number, title: string, channelId = 1): Topic {
  return {
    id, channelId, kind: 'discussion', title, projectId: null, pinned: false, closed: false, resolved: false, pinnedMessageId: null,
    participantCount: 0, createdBy: null, createdAt: 0, lastMessageAt: null, lastMessage: null, messageCount: 0, unread: 0, compileStatus: null,
  };
}

function project(id: number, name: string): ProjectSummary {
  return { id, name, channelId: 1, topicId: id * 10, myRole: 'editor', ownerId: 1, createdAt: 0, lastActivityAt: 0, archived: false, deletedAt: null };
}

const file = (id: number, path: string): FileEntry => ({ id, path, kind: 'text', size: 1, contentHash: null, updatedAt: 0 });

function data(over: Partial<SwitcherData> = {}): SwitcherData {
  return {
    channels: [channel(1, 'acl-2027', { slug: 'acl' }), channel(2, 'reading-group', { slug: 'rg', myRole: null })],
    topics: [topic(11, '审稿意见回复'), topic(12, 'ACL 投稿安排')],
    projects: [project(7, 'ACL 主稿 v3'), project(8, '综述')],
    users: [userSummary(1, 'Alice'), userSummary(2, '张三', { username: 'zhangsan' }), userSummary(3, 'Disabled', { disabled: true })],
    live: [],
    me: 1,
    workspace: null,
    ...over,
  };
}

describe('matchRank', () => {
  test('start of the text or of a word ranks 0, elsewhere 1, no match null; every term must match', () => {
    expect(matchRank('ACL 主稿 v3', 'acl')).toBe(0);
    expect(matchRank('ACL 主稿 v3', 'v3')).toBe(0);
    expect(matchRank('reading-group', 'group')).toBe(0);
    expect(matchRank('审稿意见回复', '意见')).toBe(1);
    expect(matchRank('ACL 主稿 v3', 'acl v4')).toBeNull();
    expect(matchRank('anything', '')).toBe(1);
  });
});

describe('switcherGroups', () => {
  test('empty query: my channels and the recent topics and papers; nobody, no files', () => {
    const g = switcherGroups('', data());
    expect(g.map(x => x.kind)).toEqual(['channel', 'topic', 'paper']);
    expect(g[0]!.items.map(i => i.key)).toEqual(['c1']);      // not the channel I have not joined
  });

  test('a query filters every group, prefix matches first', () => {
    const g = switcherGroups('acl', data());
    expect(g.map(x => [x.kind, x.items.map(i => i.key)])).toEqual([
      ['channel', ['c1']],
      ['topic', ['t12']],
      ['paper', ['p7']],
    ]);
    expect(switcherGroups('group', data())[0]!.items.map(i => i.key)).toEqual(['c2']);   // searching finds unjoined channels
  });

  test('people: not me, not the disabled; someone editing leads to following them, others are not a target', () => {
    const live: ProjectPresence[] = [{
      projectId: 7, channelId: 1, topicId: 70, projectName: 'ACL 主稿 v3', userCount: 1,
      users: [{ userId: 2, name: '张三', colorIndex: 1, fileId: 1, filePath: 'main.tex', section: null, line: 1, mode: 'editing', pdfOpen: false,
        following: null, tabs: 1, lastInputAt: 5 }],
    }];
    const people = switcherGroups('张', data({ live })).find(x => x.kind === 'person')!;
    expect(people.items).toHaveLength(1);
    expect(people.items[0]!.url).toBe('/p/7?follow=2');
    const idle = switcherGroups('zhang', data()).find(x => x.kind === 'person')!;
    expect(idle.items[0]!.url).toBeNull();
    expect(selectable(switcherGroups('zhang', data())).some(i => i.kind === 'person')).toBe(false);
    expect(switcherGroups('alice', data()).find(x => x.kind === 'person')).toBeUndefined();
  });

  test('files only inside a workspace, listed first there, opening the file in that paper', () => {
    const workspace = { projectId: 7, files: [file(1, 'main.tex'), file(2, 'sections/method.tex'), { ...file(3, 'figures'), kind: 'folder' as const }] };
    expect(switcherGroups('method', data()).find(x => x.kind === 'file')).toBeUndefined();
    const g = switcherGroups('method', data({ workspace }));
    expect(g[0]!.kind).toBe('file');
    expect(g[0]!.items.map(i => i.url)).toEqual(['/p/7?file=2']);
    expect(switcherGroups('fig', data({ workspace })).find(x => x.kind === 'file')).toBeUndefined();
  });

  test('at most 8 per group', () => {
    const topics = Array.from({ length: 20 }, (_, i) => topic(100 + i, `周会 ${i}`));
    expect(switcherGroups('周会', data({ topics })).find(x => x.kind === 'topic')!.items).toHaveLength(GROUP_MAX);
  });
});
