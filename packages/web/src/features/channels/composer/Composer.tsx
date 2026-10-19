// The message composer (DESIGN §4.9; ARCH §8.8): Markdown text with $…$ formulas, @ / # / : completion,
// reply / edit / anchor bars, attachments (pasted, dropped, picked, or taken from the paper) downscaled
// before upload with a "原图" toggle, the selection format bar, "正在输入" pings, per-topic drafts. The
// message goes through the outbox (data/sending.ts), so it survives a reload or a dropped connection.
//
// Keys: Enter sends and Shift+Enter breaks the line (EditorPrefs.sendOnEnter = false swaps them); Mod+Enter
// always sends; ↑ in an empty composer edits my last message; Esc cancels the reply, edit or anchor (and
// closes the completion first); Mod+B / Mod+I; Mod+K with a selection makes a link.

import { BINARY, type FileEntry, type Message, type Topic } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import {
  Anchor, Bold, Check, Code, CornerUpLeft, FileUp, Italic, Link as LinkIcon, Paperclip, Pencil, Quote, SendHorizontal, Sigma, Smile,
  Strikethrough, X,
} from 'lucide-react';
import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type ReactNode,
} from 'react';
import { links } from '../../../app/links.ts';
import { stripMarkdown } from '../../../app/notify.ts';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Avatar } from '../../../app/ui/Avatar.tsx';
import { Dialog } from '../../../app/ui/Dialog.tsx';
import { IconButton } from '../../../app/ui/IconButton.tsx';
import { Menu, type MenuEntry } from '../../../app/ui/Menu.tsx';
import { Popover } from '../../../app/ui/Popover.tsx';
import { Spinner } from '../../../app/ui/Spinner.tsx';
import { Switch } from '../../../app/ui/Switch.tsx';
import { toast } from '../../../app/ui/Toast.tsx';
import { editMessage, pingTyping, stopTyping } from '../data/actions.ts';
import type { ImageCodec } from '../data/images.ts';
import { projectQuery } from '../data/queries.ts';
import { sendMessage } from '../data/sending.ts';
import { searchEmoji } from '../emoji.ts';
import { fileSize } from '../format.ts';
import type { QuoteInput } from '../local-types.ts';
import { readDraft, writeDraft, type DraftKey } from '../store.ts';
import { AnchorQuoteCard } from '../ui/AnchorQuoteCard.tsx';
import { TopicIcon } from '../ui/icons.tsx';
import { EmojiPicker } from './EmojiPicker.tsx';
import { usePendingFiles } from './pendingFiles.ts';
import { applyCompletion, formatSelection, insertAt, topicReference, triggerAt, type FormatKind, type Trigger } from './text.ts';
import './composer.css';

const MIB = 1024 * 1024;
const DRAFT_SAVE_MS = 300;
const SUGGESTIONS_MAX = 6;

export interface ComposerHandle {
  addFiles(files: readonly File[]): void;
  focus(): void;
}

export interface ComposerProps {
  variant: 'full' | 'compact';
  /** Where the message goes. */
  topicId: number;
  /** The "全部" view's "发到 › 话题 ▾" chip: the open topics one may pick. */
  topicChoices?: { topics: readonly Topic[]; onPick(topicId: number): void } | null;
  /** The target's title for the placeholder "发到 主稿 v3…". */
  targetTitle: string;
  draftKey: DraftKey;
  channelId: number | null;
  reply: Message | null;
  onCancelReply(): void;
  editing: Message | null;
  onCancelEdit(): void;
  quote: QuoteInput | null;
  onClearQuote(): void;
  /** Instead of the composer: "这个话题已关闭" / [加入频道] (DESIGN §4.9 不能发言时). */
  blocked?: ReactNode;
  /** A paper topic: "从论文里选文件" in the 📎 menu. */
  paper?: { projectId: number } | null;
  /** The discussion column's ⚓: attach the editor selection. */
  anchorButton?: { enabled: boolean; onClick(): void } | null;
  /**
   * Runs before a message with a quote is queued: the discussion column waits for the editor's edits to
   * reach the server (collab.waitForSynced, ARCH §8.8), so the snapshot behind anchor.sha contains them.
   */
  beforeSend?: () => Promise<void>;
  onSent(): void;
  /** ↑ in an empty composer. */
  lastOwnMessage(): Message | null;
  onEditLast(m: Message): void;
  /** Test seam for image downscaling. */
  codec?: ImageCodec;
}

interface Suggestion { key: string; icon: ReactNode; main: string; sub: string; insert: string }

function useSuggestions(trigger: Trigger | null, channelId: number | null): Suggestion[] {
  const users = useSession(s => s.users);
  const me = useSession(s => s.me?.id ?? null);
  const { data: topics } = useQuery<Topic[]>({ queryKey: qk.topics(channelId ?? 0), enabled: false });
  return useMemo(() => {
    if (!trigger) return [];
    const q = trigger.query.toLowerCase();
    if (trigger.kind === 'mention') {
      return [...users.values()]
        .filter(u => !u.disabled && u.id !== me && (u.username.toLowerCase().includes(q) || u.displayName.toLowerCase().includes(q)))
        .sort((a, b) => Number(!a.username.toLowerCase().startsWith(q)) - Number(!b.username.toLowerCase().startsWith(q)) || a.displayName.localeCompare(b.displayName, 'zh-CN'))
        .slice(0, SUGGESTIONS_MAX)
        .map(u => ({
          key: `u${u.id}`, icon: <Avatar user={{ name: u.displayName, colorIndex: u.colorIndex }} size={24} decorative />,
          main: u.displayName, sub: `@${u.username}`, insert: `@${u.username}`,
        }));
    }
    if (trigger.kind === 'topic') {
      if (channelId === null) return [];
      return (topics ?? [])
        .filter(t => t.title.toLowerCase().includes(q))
        .slice(0, SUGGESTIONS_MAX)
        .map(t => ({
          key: `t${t.id}`, icon: <TopicIcon topic={t} size={20} />, main: t.title,
          sub: t.kind === 'paper' ? '论文' : t.kind === 'general' ? '一般' : '话题',
          insert: topicReference(t.title, links.topic(channelId, t.id)),
        }));
    }
    return searchEmoji(trigger.query, SUGGESTIONS_MAX).map(e => ({
      key: `e${e.n}`, icon: <span className="lt-ac-emoji">{e.e}</span>, main: `:${e.n}:`, sub: e.k, insert: e.e,
    }));
  }, [trigger, users, me, topics, channelId]);
}

const FORMATS: Array<{ kind: FormatKind; label: string; icon: ReactNode; shortcut?: string }> = [
  { kind: 'bold', label: '粗体', icon: <Bold />, shortcut: 'Mod+B' },
  { kind: 'italic', label: '斜体', icon: <Italic />, shortcut: 'Mod+I' },
  { kind: 'strike', label: '删除线', icon: <Strikethrough /> },
  { kind: 'code', label: '行内代码', icon: <Code /> },
  { kind: 'quote', label: '引用', icon: <Quote /> },
  { kind: 'link', label: '链接', icon: <LinkIcon />, shortcut: 'Mod+K' },
  { kind: 'math', label: '行内公式', icon: <Sigma /> },
];

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(props, handle) {
  const { variant, topicId, draftKey, reply, editing, quote } = props;
  const compact = variant === 'compact';
  const sendOnEnter = useSession(s => s.me?.editorPrefs.sendOnEnter ?? true);
  const maxUploadMb = useSession(s => s.publicSettings?.limits.maxUploadMb ?? 50);
  const users = useSession(s => s.users);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(() => readDraft(draftKey));
  const [caret, setCaret] = useState(0);
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const [active, setActive] = useState(0);
  const [acClosed, setAcClosed] = useState(false);
  const [sending, setSending] = useState(false);
  const [paperPicker, setPaperPicker] = useState(false);
  const files = usePendingFiles({ maxBytes: maxUploadMb * MIB, codec: props.codec });

  // A different draft (another topic): load it. Editing borrows the field and gives the draft back after.
  const loadedKey = useRef(draftKey);
  useEffect(() => {
    if (loadedKey.current === draftKey) return;
    loadedKey.current = draftKey;
    setText(readDraft(draftKey));
  }, [draftKey]);
  useEffect(() => {
    if (editing) {
      setText(editing.body);
      requestAnimationFrame(() => {
        input.current?.focus();
        input.current?.setSelectionRange(editing.body.length, editing.body.length);
      });
    } else {
      setText(readDraft(loadedKey.current));
    }
  }, [editing]);
  useEffect(() => {
    if (editing) return;
    const t = setTimeout(() => writeDraft(draftKey, text), DRAFT_SAVE_MS);
    return () => clearTimeout(t);
  }, [text, draftKey, editing]);
  useEffect(() => {
    if (reply || quote) input.current?.focus();
  }, [reply, quote]);

  // Grows with the text: 48 → 200 (compact 40 → 160), then scrolls (DESIGN §4.9).
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const trigger = acClosed ? null : triggerAt(text, caret);
  const suggestions = useSuggestions(trigger, props.channelId);
  const acOpen = trigger !== null && suggestions.length > 0;
  useEffect(() => setActive(0), [trigger?.kind, trigger?.query]);

  const setTextAndCaret = (next: string, c: number, end = c) => {
    setText(next);
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(c, end);
      setCaret(end);
    });
  };

  const addFiles = useCallback((list: readonly File[]) => {
    for (const reason of files.add(list)) toast({ message: reason, kind: 'error' });
    input.current?.focus();
  }, [files]);

  useImperativeHandle(handle, () => ({ addFiles, focus: () => input.current?.focus() }), [addFiles]);

  const pick = (s: Suggestion) => {
    if (!trigger) return;
    const r = applyCompletion(text, trigger, s.insert);
    setTextAndCaret(r.text, r.caret);
  };

  const applyFormat = (kind: FormatKind) => {
    const el = input.current;
    if (!el) return;
    const r = formatSelection(text, el.selectionStart, el.selectionEnd, kind);
    setTextAndCaret(r.text, r.start, r.end);
  };

  const hasContent = text.trim() !== '' || quote !== null || files.files.length > 0;

  const send = async () => {
    if (sending || files.busy) return;
    const body = text.replace(/\s+$/u, '');
    if (editing) {
      if (body.trim() === '') return;
      setSending(true);
      try {
        if (body !== editing.body) await editMessage(editing.id, body);
        props.onCancelEdit();
      } catch (e) {
        toast({ message: e instanceof Error ? e.message : '编辑失败', kind: 'error' });
      } finally {
        setSending(false);
      }
      return;
    }
    if (!hasContent) return;
    setSending(true);
    try {
      if (quote && props.beforeSend) await props.beforeSend();
      await sendMessage({ topicId, body, replyToId: reply?.id ?? null, quote, files: files.forSend() });
      stopTyping(topicId);
      setText('');
      writeDraft(draftKey, '');
      files.clear();
      props.onCancelReply();
      props.onClearQuote();
      props.onSent();
    } catch (e) {
      toast({ message: e instanceof Error ? e.message : '发送失败', kind: 'error' });
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;       // IME candidate selection
    const mod = e.metaKey || e.ctrlKey;
    if (acOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActive(i => (i + (e.key === 'ArrowDown' ? 1 : suggestions.length - 1)) % suggestions.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey && !mod) || e.key === 'Tab') {
        e.preventDefault();
        pick(suggestions[active]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setAcClosed(true);
        return;
      }
    }
    if (e.key === 'Enter' && (mod || (sendOnEnter && !e.shiftKey))) {
      e.preventDefault();
      void send();
      return;
    }
    if (e.key === 'Escape') {
      if (editing) props.onCancelEdit();
      else if (reply) props.onCancelReply();
      else if (quote) props.onClearQuote();
      else return;
      e.preventDefault();
      return;
    }
    if (e.key === 'ArrowUp' && text === '' && !editing) {
      const last = props.lastOwnMessage();
      if (last) {
        e.preventDefault();
        props.onEditLast(last);
      }
      return;
    }
    if (mod && !e.shiftKey && !e.altKey) {
      const el = e.currentTarget;
      const selected = el.selectionStart !== el.selectionEnd;
      if (e.key === 'b' || e.key === 'B') { e.preventDefault(); applyFormat('bold'); }
      else if (e.key === 'i' || e.key === 'I') { e.preventDefault(); applyFormat('italic'); }
      else if ((e.key === 'k' || e.key === 'K') && selected) {
        // Mod+K is the quick switcher everywhere else; with a selection here it is "add link" (DESIGN §4.15).
        e.preventDefault();
        e.stopPropagation();
        applyFormat('link');
      }
    }
  };

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    setCaret(e.target.selectionStart);
    setAcClosed(false);
    if (editing) return;
    if (e.target.value.trim() !== '') pingTyping(topicId);
    else stopTyping(topicId);
  };

  const onSelect = () => {
    const el = input.current;
    if (!el) return;
    setCaret(el.selectionStart);
    setSelection(el.selectionStart !== el.selectionEnd ? { start: el.selectionStart, end: el.selectionEnd } : null);
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...e.clipboardData.files];
    if (pasted.length === 0) return;
    e.preventDefault();
    addFiles(pasted);
  };

  const insertEmoji = (emoji: string) => {
    const el = input.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    const r = insertAt(text, start, end, emoji);
    setTextAndCaret(r.text, r.caret);
  };

  if (props.blocked) {
    return (
      <div className="lt-composer-area" data-variant={variant}>
        <div className="lt-composer-blocked">{props.blocked}</div>
      </div>
    );
  }

  const replyAuthor = reply?.authorId != null ? users.get(reply.authorId) : undefined;
  const attachMenu: MenuEntry[] = [
    { id: 'upload', label: '上传文件', icon: <FileUp />, onSelect: () => fileInput.current?.click() },
    ...(props.paper ? [{ id: 'from-paper', label: '从论文里选文件', icon: <Paperclip />, onSelect: () => setPaperPicker(true) }] : []),
  ];
  const sendLabel = editing ? '保存修改' : '发送';

  return (
    <div className="lt-composer-area" data-variant={variant}>
      {props.topicChoices && props.topicChoices.topics.length > 0 && (
        <TopicChoice topics={props.topicChoices.topics} current={topicId} onPick={props.topicChoices.onPick} />
      )}
      <div className="lt-composer" data-embed={reply || editing || quote ? '' : undefined}>
        {editing && (
          <div className="lt-embed" data-kind="edit">
            <Pencil className="lt-embed-icon" aria-hidden="true" />
            <div className="lt-embed-text">
              <span className="lt-embed-title">编辑消息</span>
              <span className="lt-embed-sub">{stripMarkdown(editing.body)}</span>
            </div>
            <IconButton label="取消编辑" icon={<X />} size="xs" onClick={props.onCancelEdit} />
          </div>
        )}
        {!editing && reply && (
          <div className="lt-embed" data-kind="reply">
            <CornerUpLeft className="lt-embed-icon" aria-hidden="true" />
            <div className="lt-embed-text">
              <span className="lt-embed-title">回复 {replyAuthor?.displayName ?? '某人'}</span>
              <span className="lt-embed-sub">{reply.deleted ? '此消息已删除' : stripMarkdown(reply.body) || '[附件]'}</span>
            </div>
            <IconButton label="取消回复" icon={<X />} size="xs" onClick={props.onCancelReply} />
          </div>
        )}
        {!editing && quote && (
          <div className="lt-embed" data-kind="quote">
            <AnchorQuoteCard anchor={{ ...quote, sha: null }} state="ok" variant="composer" onRemove={props.onClearQuote} />
          </div>
        )}
        {!editing && files.files.length > 0 && (
          <div className="lt-composer-files">
            {files.files.map(f => (
              <div key={f.key} className="lt-cfile" title={f.original.name}>
                {f.previewUrl ? <img src={f.previewUrl} alt={f.original.name} /> : <span className="lt-cfile-name">{f.original.name}</span>}
                {f.preparing && !files.original && <span className="lt-cfile-busy"><Spinner size={14} label="正在压缩" /></span>}
                <IconButton className="lt-cfile-remove" label={`移除 ${f.original.name}`} icon={<X />} size="xs" onClick={() => files.remove(f.key)} />
              </div>
            ))}
            {files.files.some(f => f.previewUrl !== null) && (
              <label className="lt-cfile-original">
                <Switch checked={files.original} onChange={files.setOriginal} aria-label="发送原图" />
                原图
              </label>
            )}
          </div>
        )}
        {selection && !editing && (
          <div className="lt-format-bar" role="toolbar" aria-label="格式">
            {FORMATS.map(f => (
              <IconButton key={f.kind} label={f.label} icon={f.icon} size="sm" shortcut={f.shortcut}
                          onMouseDown={e => e.preventDefault()} onClick={() => applyFormat(f.kind)} />
            ))}
          </div>
        )}
        <div className="lt-composer-row">
          {!editing && (
            <Menu items={attachMenu} label="添加附件">
              <IconButton className="lt-composer-btn" label="添加附件" icon={<Paperclip />} size="md" round />
            </Menu>
          )}
          <textarea
            ref={input}
            className="lt-composer-input"
            data-testid={T.composer}
            rows={1}
            value={text}
            placeholder={`发到 ${props.targetTitle}…`}
            aria-label={`发到 ${props.targetTitle}`}
            aria-autocomplete="list"
            aria-expanded={acOpen}
            aria-controls={acOpen ? 'lt-composer-ac' : undefined}
            onChange={onChange}
            onKeyDown={onKeyDown}
            onSelect={onSelect}
            onClick={onSelect}
            onPaste={onPaste}
          />
          {props.anchorButton && (
            <IconButton className="lt-composer-btn" label="附上编辑器里选中的文字" icon={<Anchor />} size={compact ? 'sm' : 'md'} round
                        disabled={!props.anchorButton.enabled} onClick={props.anchorButton.onClick} />
          )}
          <Popover label="表情" placement="top-end" content={close => <EmojiPicker onPick={e => { insertEmoji(e); close(); }} />}>
            <IconButton className="lt-composer-btn" label="表情" icon={<Smile />} size={compact ? 'sm' : 'md'} round />
          </Popover>
          <button
            type="button"
            className="lt-composer-send"
            data-testid={T.composerSend}
            data-ready={(hasContent && !files.busy) || undefined}
            data-mode={editing ? 'edit' : 'send'}
            aria-label={sendLabel}
            title={files.busy ? '正在压缩图片…' : sendLabel}
            disabled={sending}
            onClick={() => void send()}
          >
            {editing ? <Check key="edit" aria-hidden="true" /> : <SendHorizontal key="send" aria-hidden="true" />}
          </button>
        </div>
        {acOpen && (
          <ul id="lt-composer-ac" className="lt-ac" role="listbox" aria-label="补全">
            {suggestions.map((s, i) => (
              <li key={s.key} role="option" aria-selected={i === active} className="lt-ac-item" data-active={i === active || undefined}
                  onMouseDown={e => e.preventDefault()} onClick={() => pick(s)} onMouseEnter={() => setActive(i)}>
                <span className="lt-ac-icon">{s.icon}</span>
                <span className="lt-ac-main">{s.main}</span>
                <span className="lt-ac-sub">{s.sub}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <input ref={fileInput} type="file" multiple hidden onChange={e => {
        addFiles([...(e.target.files ?? [])]);
        e.target.value = '';
      }} />
      {props.paper && paperPicker && (
        <PaperFilePicker projectId={props.paper.projectId} onClose={() => setPaperPicker(false)} onPick={f => addFiles([f])} />
      )}
    </div>
  );
});

/** "发到 › [icon] 主稿 v3 ▾" above the "全部" view's composer (DESIGN §2.3). */
function TopicChoice({ topics, current, onPick }: { topics: readonly Topic[]; current: number; onPick(id: number): void }) {
  const t = topics.find(x => x.id === current) ?? topics[0]!;
  const items: MenuEntry[] = topics.map(x => ({
    id: `t${x.id}`, label: x.title, icon: <TopicIcon topic={x} size={16} />, checked: x.id === t.id, onSelect: () => onPick(x.id),
  }));
  return (
    <div className="lt-topic-choice">
      <Menu items={items} label="选择话题" placement="top-start">
        <button type="button" className="lt-topic-choice-btn">
          <span className="lt-topic-choice-label">发到 ›</span>
          <TopicIcon topic={t} size={16} />
          <span className="lt-topic-choice-title">{t.title}</span>
          <span aria-hidden="true">▾</span>
        </button>
      </Menu>
    </div>
  );
}

/** "从论文里选文件": a file of the paper becomes an attachment (fetched from /raw, then sent like any file). */
function PaperFilePicker({ projectId, onClose, onPick }: { projectId: number; onClose(): void; onPick(f: File): void }) {
  const { data, isPending } = useQuery(projectQuery(projectId));
  const [busy, setBusy] = useState<number | null>(null);
  const files: FileEntry[] = (data?.files ?? []).filter(f => f.kind !== 'folder');
  const take = async (f: FileEntry) => {
    setBusy(f.id);
    try {
      const res = await fetch(BINARY.fileRaw(f.id), { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      onPick(new File([blob], f.path.slice(f.path.lastIndexOf('/') + 1), { type: blob.type }));
      onClose();
    } catch {
      toast({ message: `无法读取 ${f.path}`, kind: 'error' });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Dialog open onClose={onClose} title="从论文里选文件" size="sm">
      {isPending && <Spinner size={16} />}
      <ul className="lt-paper-files">
        {files.map(f => (
          <li key={f.id}>
            <button type="button" className="lt-paper-file" disabled={busy !== null} onClick={() => void take(f)}>
              <span className="lt-paper-file-path" lang="en">{f.path}</span>
              <span className="lt-paper-file-size">{busy === f.id ? <Spinner size={12} decorative /> : fileSize(f.size)}</span>
            </button>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
