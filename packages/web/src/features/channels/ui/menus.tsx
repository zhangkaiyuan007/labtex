// What the reader may do in a channel (the client's mirror of ARCH §4.3 CHANNEL_ACTION_RULES; the server
// checks again) and the topic / channel menus built on it (DESIGN §2.3 频道头 "⋯").

import type { Channel, Me, NotifyLevel, Topic } from '@labtex/shared';
import { useState, type ReactNode } from 'react';
import { links, navigate } from '../../../app/links.ts';
import type { MenuEntry } from '../../../app/ui/Menu.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { leaveChannel, patchTopic, setChannelNotify, updateChannel } from '../data/actions.ts';
import { useConfirm } from './confirm.tsx';
import { EditChannelDialog, JoinChannelDialog, MoveTopicDialog, RenameTopicDialog } from './dialogs.tsx';

export interface ChannelPerms {
  member: boolean;
  /** Channel admin or site admin. */
  admin: boolean;
  guest: boolean;
  /** message.post: members, channel admins, site admins; never in an archived channel. */
  canPost: boolean;
  /** channel.join: a non-member, non-guest in a public channel (site admins anywhere). */
  canJoin: boolean;
  canManageTopic(t: Pick<Topic, 'createdBy'>): boolean;
}

export function channelPerms(channel: Channel | null, me: Me | null): ChannelPerms {
  const siteAdmin = me?.siteRole === 'admin';
  const guest = me?.siteRole === 'guest';
  const member = channel?.myRole != null;
  const admin = siteAdmin || channel?.myRole === 'admin';
  const archived = channel?.archived ?? false;
  return {
    member,
    admin,
    guest,
    canPost: !!channel && !archived && (member || siteAdmin),
    canJoin: !!channel && !member && !guest && !archived && (channel.visibility === 'public' || siteAdmin),
    canManageTopic: t => admin || (member && me !== null && t.createdBy === me.id),
  };
}

async function copyLink(path: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(new URL(path, location.origin).href);
    toast({ message: '已复制链接', kind: 'success', id: 'copy-link' });
  } catch {
    toast({ message: '无法访问剪贴板', kind: 'error' });
  }
}

const fail = (e: unknown) => toast({ message: e instanceof Error ? e.message : '操作失败', kind: 'error' });

/** Topic actions: rename, pin, close, resolve, copy link, move (DESIGN §2.3; "一般" has fewer, papers move with the paper). */
export function useTopicMenu(topic: Topic | null, channel: Channel | null, perms: ChannelPerms): { items: MenuEntry[]; dialogs: ReactNode } {
  const [dialog, setDialog] = useState<'rename' | 'move' | null>(null);
  if (!topic || !channel) return { items: [], dialogs: null };
  const manage = perms.canManageTopic(topic);
  const general = topic.kind === 'general';
  const items: MenuEntry[] = [];
  if (manage && topic.kind === 'discussion') items.push({ id: 'rename', label: '重命名', onSelect: () => setDialog('rename') });
  if (manage) {
    items.push({ id: 'pin', label: topic.pinned ? '取消置顶' : '置顶', onSelect: () => void patchTopic(topic.id, { pinned: !topic.pinned }).catch(fail) });
  }
  if (manage && !general) {
    items.push(
      { id: 'close', label: topic.closed ? '重新打开' : '关闭', onSelect: () => void patchTopic(topic.id, { closed: !topic.closed }).catch(fail) },
      { id: 'resolve', label: topic.resolved ? '取消已解决' : '标记已解决', onSelect: () => void patchTopic(topic.id, { resolved: !topic.resolved }).catch(fail) },
    );
  }
  items.push({ id: 'copy', label: '复制链接', onSelect: () => void copyLink(links.topic(channel.id, topic.id, channel.slug)) });
  if (manage && topic.kind === 'discussion') items.push({ id: 'move', label: '移动到其他频道', onSelect: () => setDialog('move') });
  if (topic.kind === 'paper' && topic.projectId !== null) {
    items.push({ type: 'separator' }, { id: 'open', label: '打开论文', onSelect: () => navigate(links.project(topic.projectId!)) });
  }
  const dialogs = dialog === 'rename' ? <RenameTopicDialog topic={topic} onClose={() => setDialog(null)} />
    : dialog === 'move' ? <MoveTopicDialog topic={topic} onClose={() => setDialog(null)} /> : null;
  return { items, dialogs };
}

const NOTIFY_LABELS: Record<NotifyLevel, string> = { all: '所有新消息', mentions: '只在 @我 时', none: '不通知' };

/** Channel actions: notifications, join / leave, edit, archive. */
export function useChannelMenu(channel: Channel | null, perms: ChannelPerms): { items: MenuEntry[]; dialogs: ReactNode } {
  const [dialog, setDialog] = useState<'edit' | 'join' | null>(null);
  const [confirmEl, ask] = useConfirm();
  if (!channel) return { items: [], dialogs: null };
  const items: MenuEntry[] = [];
  if (perms.member) {
    items.push({ type: 'label', label: '通知' });
    for (const level of ['all', 'mentions', 'none'] as const) {
      items.push({
        id: `notify-${level}`, label: NOTIFY_LABELS[level], checked: channel.notify === level,
        onSelect: () => void setChannelNotify(channel.id, level).catch(fail),
      });
    }
    items.push({ type: 'separator' });
  }
  items.push({ id: 'copy', label: '复制链接', onSelect: () => void copyLink(links.channel(channel.id, channel.slug)) });
  if (perms.admin) {
    items.push({ id: 'edit', label: '编辑频道', onSelect: () => setDialog('edit') });
    items.push({
      id: 'archive', label: channel.archived ? '取消归档' : '归档频道', danger: !channel.archived,
      onSelect: () => {
        if (channel.archived) {
          void updateChannel(channel.id, { archived: false }).catch(fail);
          return;
        }
        void ask({ title: `归档 ${channel.name}？`, body: '归档后频道只读，不能再发消息或加入。', confirm: '归档', danger: true })
          .then(ok => { if (ok) void updateChannel(channel.id, { archived: true }).catch(fail); });
      },
    });
  }
  if (perms.canJoin) items.push({ id: 'join', label: '加入频道', onSelect: () => setDialog('join') });
  if (perms.member) {
    items.push({ type: 'separator' }, {
      id: 'leave', label: '退出频道', danger: true,
      onSelect: () => {
        void ask({ title: `退出 ${channel.name}？`, body: '退出后你会失去这个频道里论文的频道成员权限。', confirm: '退出', danger: true })
          .then(ok => {
            if (!ok) return;
            void leaveChannel(channel.id).then(() => navigate(links.home())).catch(fail);
          });
      },
    });
  }
  const dialogs = (
    <>
      {dialog === 'edit' && <EditChannelDialog channel={channel} onClose={() => setDialog(null)} />}
      {dialog === 'join' && <JoinChannelDialog channel={channel} onClose={() => setDialog(null)} />}
      {confirmEl}
    </>
  );
  return { items, dialogs };
}
