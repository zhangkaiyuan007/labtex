// The channel feature's small dialogs (DESIGN §4.15 sm): new channel, new topic, rename and move a topic,
// edit a channel, and the join confirmation of ARCH §8.8 ("加入后你将获得本频道 N 篇论文的 <角色> 权限").

import { HttpError, type Channel, type ChannelProjectRole, type ChannelVisibility, type Topic } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { links, navigate } from '../../../app/links.ts';
import { Button } from '../../../app/ui/Button.tsx';
import { Dialog, DialogSection } from '../../../app/ui/Dialog.tsx';
import { Input } from '../../../app/ui/Input.tsx';
import { SegmentedControl } from '../../../app/ui/SegmentedControl.tsx';
import { Spinner } from '../../../app/ui/Spinner.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { createChannel, createTopic, joinChannel, moveTopic, patchTopic, updateChannel } from '../data/actions.ts';
import { channelProjectsQuery, useChannels } from '../data/queries.ts';
import { roleName } from '../timeline/SystemRow.tsx';
import { ChannelAvatar } from './icons.tsx';
import './dialogs.css';

function errorText(e: unknown): string {
  if (e instanceof HttpError && e.code === 'conflict') return e.message || '已存在';
  return e instanceof Error && e.message ? e.message : '操作失败';
}

/** A slug from a name: lower-case ASCII letters, digits and dashes (§3.3 `^[a-z0-9][a-z0-9-]*$`, ≤ 48). */
export function slugify(name: string): string {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="lt-field">
      <span className="lt-field-label">{label}</span>
      {children}
      {hint && <span className="lt-field-hint">{hint}</span>}
    </label>
  );
}

function useSubmit<T>(run: () => Promise<T>, done: (v: T) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      done(await run());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, submit };
}

export function NewChannelDialog({ onClose }: { onClose(): void }) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<ChannelVisibility>('public');
  const effectiveSlug = slugTouched ? slug : slugify(name);
  const valid = name.trim().length > 0 && /^[a-z0-9][a-z0-9-]{0,47}$/.test(effectiveSlug);
  const { busy, error, submit } = useSubmit(
    () => createChannel({ name: name.trim(), slug: effectiveSlug, description: description.trim(), visibility }),
    c => {
      onClose();
      navigate(links.channel(c.id, c.slug));
    },
  );
  return (
    <Dialog open onClose={onClose} title="新建频道" size="sm"
            footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" loading={busy} disabled={!valid} onClick={() => void submit()}>创建</Button></>}>
      <form className="lt-form" onSubmit={e => void submit(e)}>
        <Field label="名称"><Input value={name} maxLength={60} onChange={e => setName(e.target.value)} autoFocus /></Field>
        <Field label="链接名" hint="小写字母、数字和 -，出现在频道链接里">
          <Input value={effectiveSlug} maxLength={48} lang="en" onChange={e => { setSlugTouched(true); setSlug(e.target.value); }}
                 invalid={effectiveSlug !== '' && !/^[a-z0-9][a-z0-9-]*$/.test(effectiveSlug)} />
        </Field>
        <Field label="描述（可选）"><Input value={description} onChange={e => setDescription(e.target.value)} /></Field>
        <Field label="可见性">
          <SegmentedControl label="可见性" value={visibility} onChange={setVisibility} options={[
            { value: 'public', label: '公开：组里的人都能看到并加入' },
            { value: 'private', label: '私有：只能通过邀请' },
          ]} block />
        </Field>
        {error && <p className="lt-form-error" role="alert">{error}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

export function EditChannelDialog({ channel, onClose }: { channel: Channel; onClose(): void }) {
  const [name, setName] = useState(channel.name);
  const [description, setDescription] = useState(channel.description);
  const [visibility, setVisibility] = useState<ChannelVisibility>(channel.visibility);
  const { busy, error, submit } = useSubmit(
    () => updateChannel(channel.id, { name: name.trim(), description: description.trim(), visibility }),
    () => onClose(),
  );
  return (
    <Dialog open onClose={onClose} title="编辑频道" size="sm"
            footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" loading={busy} disabled={name.trim() === ''} onClick={() => void submit()}>保存</Button></>}>
      <form className="lt-form" onSubmit={e => void submit(e)}>
        <Field label="名称"><Input value={name} maxLength={60} onChange={e => setName(e.target.value)} autoFocus /></Field>
        <Field label="描述"><Input value={description} onChange={e => setDescription(e.target.value)} /></Field>
        <Field label="可见性" hint={visibility === 'private' && channel.visibility === 'public' ? '改成私有后，不是成员的人会立即失去访问权限' : undefined}>
          <SegmentedControl label="可见性" value={visibility} onChange={setVisibility} options={[
            { value: 'public', label: '公开' }, { value: 'private', label: '私有' },
          ]} block />
        </Field>
        {error && <p className="lt-form-error" role="alert">{error}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

export function NewTopicDialog({ channelId, onClose }: { channelId: number; onClose(): void }) {
  const [title, setTitle] = useState('');
  const { busy, error, submit } = useSubmit(() => createTopic(channelId, title.trim()), t => {
    onClose();
    navigate(links.topic(channelId, t.id));
  });
  return (
    <Dialog open onClose={onClose} title="新话题" size="sm"
            footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" loading={busy} disabled={title.trim() === ''} onClick={() => void submit()}>创建</Button></>}>
      <form className="lt-form" onSubmit={e => void submit(e)}>
        <Field label="标题"><Input value={title} maxLength={120} onChange={e => setTitle(e.target.value)} autoFocus placeholder="例如：审稿意见回复" /></Field>
        {error && <p className="lt-form-error" role="alert">{error}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

export function RenameTopicDialog({ topic, onClose }: { topic: Topic; onClose(): void }) {
  const [title, setTitle] = useState(topic.title);
  const { busy, error, submit } = useSubmit(() => patchTopic(topic.id, { title: title.trim() }), () => onClose());
  return (
    <Dialog open onClose={onClose} title="重命名话题" size="sm"
            footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" loading={busy} disabled={title.trim() === '' || title.trim() === topic.title} onClick={() => void submit()}>保存</Button></>}>
      <form className="lt-form" onSubmit={e => void submit(e)}>
        <Field label="标题"><Input value={title} maxLength={120} onChange={e => setTitle(e.target.value)} autoFocus /></Field>
        {error && <p className="lt-form-error" role="alert">{error}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

export function MoveTopicDialog({ topic, onClose }: { topic: Topic; onClose(): void }) {
  const { data: channels } = useChannels();
  const targets = (channels ?? []).filter(c => c.id !== topic.channelId && c.myRole !== null && !c.archived);
  const [target, setTarget] = useState<number | null>(null);
  const { busy, error, submit } = useSubmit(() => moveTopic(topic.id, target!), t => {
    onClose();
    toast({ message: '话题已移动', kind: 'success' });
    navigate(links.topic(t.channelId, t.id));
  });
  return (
    <Dialog open onClose={onClose} title="移动到其他频道" size="sm"
            footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" loading={busy} disabled={target === null} onClick={() => void submit()}>移动</Button></>}>
      <DialogSection>
        <p className="lt-dialog-note">话题和它的全部消息会一起移过去，两个频道里各留一条记录。</p>
        {targets.length === 0 && <p className="lt-dialog-note">你还没有加入其他可以发言的频道。</p>}
        <ul className="lt-pick-list" role="radiogroup" aria-label="目标频道">
          {targets.map(c => (
            <li key={c.id}>
              <button type="button" role="radio" aria-checked={target === c.id} className="lt-pick-item" data-selected={target === c.id || undefined}
                      onClick={() => setTarget(c.id)}>
                <ChannelAvatar id={c.id} name={c.name} size={28} />
                <span>{c.name}</span>
              </button>
            </li>
          ))}
        </ul>
        {error && <p className="lt-form-error" role="alert">{error}</p>}
      </DialogSection>
    </Dialog>
  );
}

/** "3 篇论文的编辑者权限、1 篇的查看者权限" from the channel's papers' channel_role (ARCH §8.8). */
export function joinGrantText(roles: readonly ChannelProjectRole[]): string {
  const counts = new Map<string, number>();
  for (const r of roles) if (r !== 'none') counts.set(r, (counts.get(r) ?? 0) + 1);
  if (counts.size === 0) return '加入后你可以在频道里发言；这个频道里没有向频道成员开放的论文。';
  const order = ['editor', 'commenter', 'viewer'];
  const parts = [...counts].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
    .map(([role, n], i) => (i === 0 ? `${n} 篇论文的${roleName(role)}权限` : `${n} 篇的${roleName(role)}权限`));
  return `加入后你将获得本频道 ${parts.join('、')}。`;
}

export function JoinChannelDialog({ channel, onClose }: { channel: Channel; onClose(): void }) {
  const { data, isPending } = useQuery(channelProjectsQuery(channel.id));
  const { busy, error, submit } = useSubmit(() => joinChannel(channel.id), () => {
    toast({ message: `已加入 ${channel.name}`, kind: 'success' });
    onClose();
  });
  return (
    <Dialog open onClose={onClose} title={`加入 ${channel.name}？`} size="sm"
            footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" loading={busy} onClick={() => void submit()}>加入频道</Button></>}>
      <DialogSection>
        {isPending ? <Spinner size={16} /> : <p className="lt-dialog-note">{joinGrantText((data ?? []).map(r => r.channelRole))}</p>}
        {error && <p className="lt-form-error" role="alert">{error}</p>}
      </DialogSection>
    </Dialog>
  );
}
