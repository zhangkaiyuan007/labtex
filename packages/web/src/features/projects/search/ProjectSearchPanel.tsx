// ProjectSearchPanel (DESIGN §2.4 工作区 rail · 搜索; ARCH §4.4 #97): a literal substring over every text
// file of the paper, optionally case-sensitive (no regular expressions in v1, ARCH §11 WP3). Results are
// grouped by file; each row 28: the line number (monospace 12) and the line with the hit on
// --lt-bg-selected. The server stops at 2000 hits and says so; the notice sits on top.

import { PROJECT_SEARCH_MIN_QUERY } from '@labtex/shared';
import { useQuery } from '@tanstack/react-query';
import { CaseSensitive, Search } from 'lucide-react';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { apiWith } from '../../../app/api.ts';
import { EditorBusContext } from '../../../app/contexts.ts';
import type { ProjectPanelProps } from '../../../app/contracts.ts';
import { IconButton, Input, Spinner } from '../../../app/ui/index.ts';
import { errorText } from '../hooks.ts';
import { useWorkspace } from '../store.ts';
import './ProjectSearch.css';

export const SEARCH_DEBOUNCE_MS = 300;

type Hit = { fileId: number; path: string; line: number; column: number; preview: string };

/**
 * Characters the server keeps before a hit when it cuts a long line to a window (server projects/search.ts
 * PREVIEW_BEFORE); the window then starts with '…'.
 */
export const SEARCH_PREVIEW_BEFORE = 40;

/**
 * Splits a preview line around the hit at `column` (1-based, in the whole line): at `column - 1` in a full
 * line, at SEARCH_PREVIEW_BEFORE + 1 in a window. Each hit of a line is its own row, so this marks the
 * right one of several occurrences. Falls back to the first occurrence when neither offset holds `q`.
 */
export function splitHit(preview: string, q: string, caseSensitive: boolean, column?: number): [string, string, string] {
  const hay = caseSensitive ? preview : preview.toLowerCase();
  const needle = caseSensitive ? q : q.toLowerCase();
  const offsets = column === undefined ? []
    : preview.startsWith('…') && column - 1 > SEARCH_PREVIEW_BEFORE ? [SEARCH_PREVIEW_BEFORE + 1, column - 1] : [column - 1];
  const i = offsets.find(o => o >= 0 && hay.startsWith(needle, o)) ?? hay.indexOf(needle);
  if (i < 0) return [preview, '', ''];
  return [preview.slice(0, i), preview.slice(i, i + q.length), preview.slice(i + q.length)];
}

export function ProjectSearchPanel({ projectId }: ProjectPanelProps) {
  const bus = useContext(EditorBusContext);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const command = useWorkspace(s => s.command);

  useEffect(() => {
    const t = setTimeout(() => setQuery(text), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [text]);

  // Mod+Shift+F (and the rail tab) focus the field.
  useEffect(() => {
    input.current?.focus();
  }, [command?.seq]);

  const enabled = query.length >= PROJECT_SEARCH_MIN_QUERY;
  const result = useQuery({
    queryKey: ['projectSearch', projectId, query, caseSensitive],
    enabled,
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      apiWith('GET /api/projects/:projectId/search', { projectId }, { signal }, { q: query, ...(caseSensitive ? { caseSensitive: '1' as const } : {}) }),
  });

  const groups = useMemo(() => {
    const out: Array<{ fileId: number; path: string; hits: Hit[] }> = [];
    for (const h of result.data?.hits ?? []) {
      const last = out.at(-1);
      if (last && last.fileId === h.fileId) last.hits.push(h);
      else out.push({ fileId: h.fileId, path: h.path, hits: [h] });
    }
    return out;
  }, [result.data]);

  const jump = (h: Hit) => bus?.openFile(h.fileId, { line: h.line, column: h.column, flash: true });

  return (
    <section className="lt-psearch" aria-label="全项目搜索">
      <header className="lt-psearch-head">
        <h2 className="lt-psearch-title">搜索</h2>
      </header>
      <div className="lt-psearch-form">
        <Input
          ref={input}
          value={text}
          onChange={e => setText(e.currentTarget.value)}
          placeholder="在整篇论文里查找…"
          aria-label="搜索内容"
          leading={<Search size={16} aria-hidden />}
          trailing={
            <IconButton
              size="xs"
              label="区分大小写"
              icon={<CaseSensitive size={16} />}
              pressed={caseSensitive}
              onClick={() => setCaseSensitive(v => !v)}
            />
          }
          spellCheck={false}
          onKeyDown={e => {
            if (e.key === 'Enter') setQuery(text);
          }}
        />
        <p className="lt-psearch-note">按字面查找，不支持正则表达式</p>
      </div>
      <div className="lt-psearch-results" role="list" aria-busy={result.isFetching || undefined}>
        {!enabled && text.length > 0 && <p className="lt-psearch-empty">至少输入 {PROJECT_SEARCH_MIN_QUERY} 个字符</p>}
        {enabled && result.isPending && <div className="lt-psearch-empty"><Spinner size={16} /></div>}
        {enabled && result.isError && <p className="lt-psearch-empty" role="alert">{errorText(result.error, '搜索失败')}</p>}
        {result.data?.truncated && <p className="lt-psearch-truncated" role="status">结果太多，只显示前 {result.data.hits.length} 条</p>}
        {enabled && result.isSuccess && groups.length === 0 && <p className="lt-psearch-empty">没有找到“{query}”</p>}
        {groups.map(g => (
          <div key={g.fileId} className="lt-psearch-group" role="listitem">
            <div className="lt-psearch-file" title={g.path}>
              <span className="lt-psearch-path">{g.path}</span>
              <span className="lt-psearch-count">{g.hits.length}</span>
            </div>
            {g.hits.map(h => {
              const [before, hit, after] = splitHit(h.preview, query, caseSensitive, h.column);
              return (
                <button key={`${h.line}:${h.column}`} type="button" className="lt-psearch-hit" onClick={() => jump(h)} lang="en">
                  <span className="lt-psearch-line">{h.line}</span>
                  <span className="lt-psearch-text">
                    {before}
                    <mark>{hit}</mark>
                    {after}
                  </span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
}
