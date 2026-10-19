// The comment input (DESIGN §4.10 回复框, also the draft card's box): at least 32 high, radius 6, strong
// border, 13/20; Enter sends, Shift+Enter starts a new line; `@` completes the paper's members (DESIGN
// §4.9 自动补全: up to 6 rows of 40, 24px avatar, name 14/20 and @username 12/16; ↑↓ move, Enter / Tab pick,
// Esc closes).

import { useQuery } from '@tanstack/react-query';
import type { UserSummary } from '@labtex/shared';
import { forwardRef, useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { useSession } from '../../../app/stores/session.ts';
import { Avatar } from '../../../app/ui/index.ts';
import { projectQuery } from '../data.ts';
import { mentionAtCaret } from './text.ts';

const MAX_SUGGESTIONS = 6;

/** People who can be @-mentioned here: the paper's members, else everyone the session knows. */
function useMentionCandidates(projectId: number): UserSummary[] {
  const users = useSession(s => s.users);
  const project = useQuery(projectQuery(projectId)).data;
  return useMemo(() => {
    const all = [...users.values()].filter(u => !u.disabled);
    if (!project) return all;
    const ids = new Set(project.members.map(m => m.userId));
    return all.filter(u => ids.has(u.id));
  }, [users, project]);
}

export interface ReplyBoxProps {
  projectId: number;
  value: string;
  onChange: (v: string) => void;
  /** Enter (with something typed). */
  onSubmit: () => void;
  onCancel?: () => void;
  placeholder?: string;
  disabled?: boolean;
  label: string;
  'data-testid'?: string;
}

export const ReplyBox = forwardRef<HTMLTextAreaElement, ReplyBoxProps>(function ReplyBox(
  { projectId, value, onChange, onSubmit, onCancel, placeholder = '回复…', disabled = false, label, 'data-testid': testId },
  ref,
) {
  const candidates = useMentionCandidates(projectId);
  const me = useSession(s => s.me);
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const setInput = useCallback((el: HTMLTextAreaElement | null) => {
    input.current = el;
    assignRef(ref, el);
  }, [ref]);
  // Where the caret goes once a picked mention is in the box: set in the same commit as the new value, so a
  // key typed right after the pick lands behind the mention (a frame later it could already be in the box).
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = pendingCaret.current;
    if (at === null || !input.current) return;
    pendingCaret.current = null;
    input.current.setSelectionRange(at, at);
  });

  const mention = mentionAtCaret(value, caret);
  const suggestions = useMemo(() => {
    if (!mention || dismissedAt === mention.start) return [];
    const q = mention.query;
    return candidates
      .filter(u => u.id !== me?.id && (u.username.startsWith(q) || u.displayName.toLowerCase().includes(q)))
      .slice(0, MAX_SUGGESTIONS);
  }, [mention?.start, mention?.query, candidates, dismissedAt, me?.id]);
  const open = suggestions.length > 0;
  const active = Math.min(index, suggestions.length - 1);

  const pick = (u: UserSummary) => {
    if (!mention) return;
    const insert = `@${u.username} `;
    const at = mention.start + insert.length;
    pendingCaret.current = at;
    setCaret(at);
    onChange(value.slice(0, mention.start) + insert + value.slice(caret));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;   // IME: Enter confirms the composition, it does not send
    if (open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = suggestions.length;
        setIndex((active + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pick(suggestions[active]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDismissedAt(mention!.start);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (value.trim() !== '' && !disabled) onSubmit();
      return;
    }
    if (e.key === 'Escape' && onCancel) {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };

  return (
    <div className="lt-reply">
      {open && (
        <ul className="lt-reply-suggest" role="listbox" aria-label="提及成员">
          {suggestions.map((u, i) => (
            <li
              key={u.id}
              role="option"
              aria-selected={i === active}
              data-active={i === active || undefined}
              onMouseDown={e => {
                e.preventDefault();   // keep the focus (and the caret) in the box
                pick(u);
              }}
            >
              <Avatar user={{ name: u.displayName, colorIndex: u.colorIndex }} size={24} decorative />
              <span className="lt-reply-suggest-name">{u.displayName}</span>
              <span className="lt-reply-suggest-user">@{u.username}</span>
            </li>
          ))}
        </ul>
      )}
      <textarea
        ref={setInput}
        className="lt-reply-input"
        rows={1}
        value={value}
        placeholder={placeholder}
        aria-label={label}
        disabled={disabled}
        data-testid={testId}
        onChange={e => {
          onChange(e.target.value);
          setCaret(e.target.selectionStart);
          setIndex(0);
        }}
        onSelect={e => setCaret(e.currentTarget.selectionStart)}
        onKeyDown={onKeyDown}
      />
    </div>
  );
});

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref) ref.current = value;
}
