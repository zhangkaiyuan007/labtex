// Search (#46) in the right column: the current topic, the current channel, or everything readable.
// Chinese substrings work from one character (≥ 3 through the trigram index, 1–2 by LIKE, server side).
// Snippets are the server's HTML: escaped first, then <mark> (§11 WP2), so they are safe to inject.
// Mod+F opens it on the current topic or channel, Mod+Shift+F on everything (store.searchRequest); a press
// while it is open takes that scope and puts the focus back in the field.

import type { Topic } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { apiWith } from '../../../app/api.ts';
import { links, navigate } from '../../../app/links.ts';
import { qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Avatar } from '../../../app/ui/Avatar.tsx';
import { Input } from '../../../app/ui/Input.tsx';
import { SegmentedControl } from '../../../app/ui/SegmentedControl.tsx';
import { Spinner } from '../../../app/ui/Spinner.tsx';
import { listTime } from '../format.ts';
import { useChannelsStore } from '../store.ts';
import { useDebounced } from '../ui/hooks.ts';

const DEBOUNCE_MS = 200;

type Scope = 'topic' | 'channel' | 'all';

/** The last search request a panel has acted on: a later 🔍 click must not replay an old Mod+Shift+F. */
let consumedSeq = 0;

export function SearchPanel({ channelId, topic }: { channelId: number | null; topic: Topic | null }) {
  const here: Scope = topic ? 'topic' : channelId !== null ? 'channel' : 'all';
  const request = useChannelsStore(s => s.searchRequest);
  const [text, setText] = useState('');
  const [scope, setScope] = useState<Scope>(() => {
    const fresh = request.seq > consumedSeq;
    consumedSeq = request.seq;
    return fresh && request.scope === 'all' ? 'all' : here;
  });
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (request.seq <= consumedSeq) return;
    consumedSeq = request.seq;
    setScope(request.scope === 'all' ? 'all' : here);
    field.current?.focus();
    field.current?.select();
  }, [request, here]);
  const q = useDebounced(text.trim(), DEBOUNCE_MS);
  const users = useSession(s => s.users);
  const filter = {
    q,
    ...(scope === 'topic' && topic ? { topicId: topic.id } : {}),
    ...(scope === 'channel' && channelId !== null ? { channelId } : {}),
    limit: 30,
  };
  const { data, isFetching, isError } = useQuery({
    queryKey: qk.search(filter),
    queryFn: ({ signal }) => apiWith('GET /api/search', {}, { signal }, filter),
    enabled: q !== '',
    staleTime: 30_000,
  });
  const scopes = [
    ...(topic ? [{ value: 'topic' as const, label: '本话题' }] : []),
    ...(channelId !== null ? [{ value: 'channel' as const, label: '本频道' }] : []),
    { value: 'all' as const, label: '全部' },
  ];
  return (
    <div className="lt-search">
      <Input ref={field} autoFocus value={text} onChange={e => setText(e.target.value)} placeholder="搜索消息" aria-label="搜索消息"
             leading={<Search aria-hidden="true" />} />
      {scopes.length > 1 && <SegmentedControl label="搜索范围" value={scope} onChange={setScope} options={scopes} block />}
      {isFetching && <div className="lt-search-status"><Spinner size={14} /></div>}
      {isError && <p className="lt-right-empty">搜索失败</p>}
      {q !== '' && data && data.hits.length === 0 && !isFetching && <p className="lt-right-empty">没有找到"{q}"</p>}
      <ul className="lt-search-hits">
        {data?.hits.map(h => {
          const author = h.message.authorId !== null ? users.get(h.message.authorId) : undefined;
          const url = links.message(h.channelId, h.topicId, h.message.id);
          return (
            <li key={h.message.id}>
              <a className="lt-search-hit" href={url} onClick={e => { e.preventDefault(); navigate(url); }}>
                <Avatar user={{ name: author?.displayName ?? '某人', colorIndex: author?.colorIndex ?? 0 }} size={24} decorative />
                <span className="lt-search-hit-main">
                  <span className="lt-search-hit-head">
                    <span className="lt-search-hit-name">{author?.displayName ?? '某人'}</span>
                    <span className="lt-search-hit-topic">{h.topicTitle}</span>
                    <time className="lt-search-hit-time">{listTime(h.message.createdAt)}</time>
                  </span>
                  {/* Server-escaped HTML with <mark> (search.ts snippetHtml). */}
                  <span className="lt-search-hit-snippet" dangerouslySetInnerHTML={{ __html: h.snippet }} />
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
