// The right column's channel context (DESIGN §2.3 右栏): the 论文 tab (#95) and the hover card of its papers
// (DESIGN §4.3 last paragraph: who edited last, the latest snapshot, "查看历史"; the LIVE card while someone
// edits; nothing for papers the reader cannot open).

import type { ChannelProjectRow, CommitView } from '@labtex/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { channel, fakeApi, renderInApp, setupChannelsTest, teardownChannelsTest } from '../testing/harness.tsx';
import { commitTitle, RightColumn } from './RightColumn.tsx';
import { useChannelsStore } from '../store.ts';

const NOW = Date.now();

function paper(id: number, name: string, over: Partial<ChannelProjectRow> = {}): ChannelProjectRow {
  return {
    project: { id, name, channelId: 1, topicId: 100 + id, myRole: 'editor', ownerId: 1, createdAt: 0, lastActivityAt: NOW - 120_000,
      archived: false, deletedAt: null },
    channelRole: 'editor', lastBuild: { outcome: 'ok', finishedAt: NOW - 60_000 }, lastEditorId: 2, lastActivityAt: NOW - 120_000, ...over,
  };
}

const snapshot: CommitView = {
  sha: 'a'.repeat(40), parentSha: null, authorId: 2, coauthorIds: [], trigger: 'idle', label: null, message: '', filesChanged: 1,
  additions: 9, deletions: 0, createdAt: NOW - 300_000, sections: ['3.2 Setup'], viaAgent: false,
};

describe('RightColumn · 论文 tab', () => {
  beforeEach(() => setupChannelsTest());
  afterEach(teardownChannelsTest);

  function api() {
    return fakeApi({
      'GET /api/channels/1/projects': {
        projects: [paper(7, '主稿 v3'), { ...paper(8, '附录'), project: { id: 8, name: '附录', restricted: true } }],
      },
      'GET /api/projects/7/history': { commits: [snapshot], hasMore: false, dirtySince: null },
      'GET /api/live': { projects: [] },
    });
  }

  test('a paper nobody edits: hovering shows the last editor, the latest snapshot and 查看历史', async () => {
    const { of } = api();
    renderInApp(<RightColumn channel={channel(1, 'acl-2027')} topic={null} overlay={false} onClose={() => {}} />);
    const row = await screen.findByRole('button', { name: /主稿 v3/ });
    expect(row.textContent).toContain('Bob 最后修改');
    expect(of('GET /api/projects/7/history')).toHaveLength(0);             // not fetched for the list itself

    fireEvent.pointerEnter(row, { pointerType: 'mouse' });
    const card = await screen.findByRole('dialog', { name: '主稿 v3 的概况' }, { timeout: 2000 });
    expect(within(card).getByText('Bob 最后编辑 · 2 分钟前')).toBeTruthy();
    await waitFor(() => expect(within(card).getByText('最近快照：改了 §3.2 Setup · 5 分钟前')).toBeTruthy());
    expect(within(card).getByRole('link', { name: '查看历史' }).getAttribute('href')).toBe('/p/7/history');
    expect(new URLSearchParams(of('GET /api/projects/7/history')[0]!.query).get('limit')).toBe('3');
  });

  test('a paper the reader cannot open is a grey line without a card', async () => {
    api();
    renderInApp(<RightColumn channel={channel(1, 'acl-2027')} topic={null} overlay={false} onClose={() => {}} />);
    await screen.findByText('附录', { selector: '.lt-right-paper-title' });
    expect(screen.queryByRole('button', { name: /附录/ })).toBeNull();
    expect(screen.getByText('你没有这篇论文的访问权限')).toBeTruthy();
  });
});

describe('RightColumn · 成员 tab', () => {
  beforeEach(() => setupChannelsTest());
  afterEach(teardownChannelsTest);

  test('a channel admin adds someone from the group directly, without an invite link', async () => {
    let members = [{ userId: 1, role: 'admin', joinedAt: 1 }];
    const { of } = fakeApi({
      'GET /api/channels/1/projects': { projects: [] },
      'GET /api/channels/1/members': () => ({ members }),
      'PUT /api/channels/1/members/3': () => {
        members = [...members, { userId: 3, role: 'member', joinedAt: 2 }];
        return { member: members.at(-1) };
      },
      'GET /api/live': { projects: [] },
    });
    useChannelsStore.setState({ rightTab: 'members' });
    renderInApp(<RightColumn channel={channel(1, 'lab', { myRole: 'admin', visibility: 'private' })} topic={null} overlay={false} onClose={() => {}} />);
    const field = await screen.findByRole('combobox', { name: '添加成员' });
    fireEvent.change(field, { target: { value: 'car' } });
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Carol/ }));
    await waitFor(() => expect(of('PUT /api/channels/1/members/3')).toHaveLength(1));
    expect(of('PUT /api/channels/1/members/3')[0]!.body).toEqual({ role: 'member' });
    await waitFor(() => expect(screen.getAllByText('Carol', { selector: '.lt-right-person-name' })).toHaveLength(1));
    // Members already in the channel are not offered.
    fireEvent.change(screen.getByRole('combobox', { name: '添加成员' }), { target: { value: 'carol' } });
    expect(await screen.findByText('没有找到可以添加的组内成员')).toBeTruthy();
  });

  test('plain members see no add control', async () => {
    fakeApi({
      'GET /api/channels/1/projects': { projects: [] },
      'GET /api/channels/1/members': { members: [{ userId: 1, role: 'member', joinedAt: 1 }] },
      'GET /api/live': { projects: [] },
    });
    useChannelsStore.setState({ rightTab: 'members' });
    renderInApp(<RightColumn channel={channel(1, 'lab', { myRole: 'member' })} topic={null} overlay={false} onClose={() => {}} />);
    await screen.findByText('Alice', { selector: '.lt-right-person-name' });
    expect(screen.queryByRole('combobox', { name: '添加成员' })).toBeNull();
  });
});

describe('commitTitle', () => {
  test('a label, else the first section with §, else the number of files; never the English git subject', () => {
    const c = { ...snapshot, message: 'Snapshot: 1 file changed' };
    expect(commitTitle({ ...c, label: '投稿版' })).toBe('投稿版');
    expect(commitTitle(c)).toBe('改了 §3.2 Setup');
    expect(commitTitle({ ...c, sections: ['Appendix'] })).toBe('改了 Appendix');
    expect(commitTitle({ ...c, sections: [] })).toBe('快照 · 1 个文件');
  });
});
