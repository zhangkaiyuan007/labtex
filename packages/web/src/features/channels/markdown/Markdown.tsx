// A message body (DESIGN §4.6.1 "正文里的嵌入元素"): render.ts turns the Markdown into safe HTML, KaTeX is
// loaded only when the body has a `$` (ARCH §8.8), and links to this site are followed in-app.

import { memo, useEffect, useMemo, useRef, type MouseEvent } from 'react';
import { navigate } from '../../../app/links.ts';
import { useSession } from '../../../app/stores/session.ts';
import { typesetMath } from './katex.ts';
import './markdown.css';
import { mayContainMath, renderMarkdown } from './render.ts';

/** Lower-cased username → id of every known user, for @mentions; rebuilt only when the users change. */
function useUsernames(): ReadonlyMap<string, number> {
  const users = useSession(s => s.users);
  return useMemo(() => new Map([...users.values()].map(u => [u.username.toLowerCase(), u.id] as const)), [users]);
}

export interface MarkdownProps {
  body: string;
  className?: string;
  /** Inside my own bubble: links use --lt-bubble-out-link. */
  own?: boolean;
}

export const Markdown = memo(function Markdown({ body, className, own = false }: MarkdownProps) {
  const usernames = useUsernames();
  const me = useSession(s => s.me?.id ?? null);
  const html = useMemo(() => renderMarkdown(body, { usernames, me }), [body, usernames, me]);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (ref.current && mayContainMath(body)) void typesetMath(ref.current);
  }, [html, body]);

  return (
    <div
      ref={ref}
      className={className ? `lt-md ${className}` : 'lt-md'}
      data-own={own || undefined}
      onClick={followInternalLink}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

/** Same-origin links (e.g. a "# 话题" reference) navigate inside the app instead of opening a tab. */
function followInternalLink(e: MouseEvent<HTMLDivElement>): void {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as HTMLElement).closest('a');
  if (!a) return;
  const href = a.getAttribute('href') ?? '';
  if (!href.startsWith('/') || href.startsWith('//')) return;
  e.preventDefault();
  navigate(href);
}
