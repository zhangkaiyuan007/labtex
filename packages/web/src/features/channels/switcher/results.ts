// What the ⌘K quick switcher lists (DESIGN §4.15; ARCH appendix D): channels, topics, papers, people and —
// inside a paper's workspace — that paper's files, at most 8 per group. Pure: the component feeds it the
// cached lists and the server's topic search, and renders the groups it returns.

import type { Channel, FileEntry, PresenceUser, ProjectPresence, ProjectSummary, Topic, UserSummary } from '@labtex/shared';
import { links } from '../../../app/links.ts';

export const GROUP_MAX = 8;

export type SwitcherItem =
  | { kind: 'channel'; key: string; channel: Channel; url: string }
  | { kind: 'topic'; key: string; topic: Topic; channelName: string | null; url: string }
  | { kind: 'paper'; key: string; project: ProjectSummary; channelName: string | null; url: string }
  /** `url` is null for someone who is not editing anything the reader can open (listed, not a target). */
  | { kind: 'person'; key: string; user: UserSummary; editing: { projectName: string; who: PresenceUser } | null; url: string | null }
  | { kind: 'file'; key: string; file: FileEntry; url: string };

export interface SwitcherGroup { kind: SwitcherItem['kind']; label: string; items: SwitcherItem[] }

export interface SwitcherData {
  channels: readonly Channel[];
  /** Topics from GET /api/topics/recent (with `q` when the query is not empty). */
  topics: readonly Topic[];
  projects: readonly ProjectSummary[];
  users: readonly UserSummary[];
  live: readonly ProjectPresence[];
  me: number | null;
  /** The workspace's paper (its files form the "文件" group), or null outside a workspace. */
  workspace: { projectId: number; files: readonly FileEntry[] } | null;
}

/**
 * 0 for a match at the start of the text (or of one of its words), 1 elsewhere, null for no match.
 * Case-insensitive; the query's spaces separate terms that must all match.
 */
export function matchRank(text: string, q: string): number | null {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return 1;
  const t = text.toLowerCase();
  let rank = 1;
  for (const term of terms) {
    const i = t.indexOf(term);
    if (i < 0) return null;
    if (i === 0 || /[\s/_.\-›·]/.test(t[i - 1]!)) rank = 0;
  }
  return rank;
}

function pick<T>(list: readonly T[], texts: (x: T) => readonly string[], q: string): T[] {
  const ranked: Array<{ x: T; rank: number; i: number }> = [];
  list.forEach((x, i) => {
    let best: number | null = null;
    for (const s of texts(x)) {
      const r = matchRank(s, q);
      if (r !== null && (best === null || r < best)) best = r;
    }
    if (best !== null) ranked.push({ x, rank: best, i });
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.i - b.i).slice(0, GROUP_MAX).map(r => r.x);
}

/** Where a person is editing right now (the most recent input among the papers the reader may open). */
function editingOf(userId: number, live: readonly ProjectPresence[]): { projectId: number; projectName: string; who: PresenceUser } | null {
  let best: { projectId: number; projectName: string; who: PresenceUser } | null = null;
  for (const p of live) {
    const who = p.users?.find(u => u.userId === userId && u.mode === 'editing');
    if (who && (!best || who.lastInputAt > best.who.lastInputAt)) best = { projectId: p.projectId, projectName: p.projectName, who };
  }
  return best;
}

export function switcherGroups(query: string, d: SwitcherData): SwitcherGroup[] {
  const q = query.trim();
  const channelName = new Map(d.channels.map(c => [c.id, c.name] as const));
  const channelSlug = new Map(d.channels.map(c => [c.id, c.slug] as const));
  const visibleChannels = d.channels.filter(c => !c.archived || c.myRole !== null);

  const channels = pick(q ? visibleChannels : visibleChannels.filter(c => c.myRole !== null), c => [c.name, c.slug], q)
    .map((channel): SwitcherItem => ({ kind: 'channel', key: `c${channel.id}`, channel, url: links.channel(channel.id, channel.slug) }));
  const topics = pick(d.topics, t => [t.title], q)
    .map((topic): SwitcherItem => ({
      kind: 'topic', key: `t${topic.id}`, topic, channelName: channelName.get(topic.channelId) ?? null,
      url: links.topic(topic.channelId, topic.id, channelSlug.get(topic.channelId)),
    }));
  const papers = pick(d.projects.filter(p => p.deletedAt === null), p => [p.name], q)
    .map((project): SwitcherItem => ({
      kind: 'paper', key: `p${project.id}`, project, channelName: channelName.get(project.channelId) ?? null, url: links.project(project.id),
    }));
  const people = q === '' ? [] : pick(d.users.filter(u => !u.disabled && u.id !== d.me), u => [u.displayName, u.username], q)
    .map((user): SwitcherItem => {
      const at = editingOf(user.id, d.live);
      return {
        kind: 'person', key: `u${user.id}`, user,
        editing: at && { projectName: at.projectName, who: at.who },
        url: at ? links.project(at.projectId, { follow: user.id }) : null,
      };
    });
  const files = !d.workspace || q === '' ? [] : pick(d.workspace.files.filter(f => f.kind !== 'folder'), f => [f.path.slice(f.path.lastIndexOf('/') + 1), f.path], q)
    .map((file): SwitcherItem => ({ kind: 'file', key: `f${file.id}`, file, url: links.project(d.workspace!.projectId, { file: file.id }) }));

  const groups: SwitcherGroup[] = [
    { kind: 'channel', label: '频道', items: channels },
    { kind: 'topic', label: '话题', items: topics },
    { kind: 'paper', label: '论文', items: papers },
    { kind: 'person', label: '人', items: people },
    { kind: 'file', label: '文件', items: files },
  ];
  // Inside a workspace the paper's own files come first: that is what one jumps to most there.
  if (d.workspace && files.length > 0) groups.unshift(groups.pop()!);
  return groups.filter(g => g.items.length > 0);
}

/** The items one can open, in display order (arrow keys move through these). */
export function selectable(groups: readonly SwitcherGroup[]): SwitcherItem[] {
  return groups.flatMap(g => g.items).filter(i => i.url !== null);
}
