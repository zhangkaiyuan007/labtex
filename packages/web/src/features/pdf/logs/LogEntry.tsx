// LogEntry (DESIGN §4.13, after Overleaf's log-entry / log-entry-header / pdf-log-entry-raw-content
// [OL §2.2]): a card whose header toggles it (click, Enter, Space); the level icon and the title colour
// say what it is, the second line where (the path ellipsed from the left), ⌖ jumps to the source line
// when the file is in the project — and so does a click on that location line, as in Overleaf (the
// keyboard way is ⌖; the line sits inside the toggle button, so it is not a second tab stop). Expanded: the Chinese hint for its rule, then the log text in mono,
// folded beyond 150 px. The summary list has no `raw` text (ARCH §6.13), so the full entry is fetched
// the first time the card opens.

import type { BuildView } from '@labtex/shared';
import { ChevronDown, ChevronRight, Info, LocateFixed } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { T } from '../../../app/testids.ts';
import { IconButton, Spinner } from '../../../app/ui/index.ts';
import { hintFor, splitCode } from './hints.ts';
import { ensureEntry, useLogStore } from './log-data.ts';
import type { AnnotatedEntry } from './rules.ts';

export type EntryLevel = 'error' | 'warning' | 'typesetting' | 'info' | 'raw';

const LEVEL_NAMES: Record<EntryLevel, string> = { error: '错误', warning: '警告', typesetting: '排版', info: '提示', raw: '原始日志' };

export function LevelIcon({ level }: { level: EntryLevel }) {
  if (level === 'raw') return null;
  if (level === 'info') return <Info size={16} className="lt-pdf-log-icon" data-level="info" aria-hidden />;
  return <span className="lt-pdf-log-icon" data-level={level} aria-hidden />;
}

/** A card with a toggling header; the frame shared by log entries, whole-build problems and the raw log. */
export function LogCard({
  level, title, location, onLocate, defaultOpen = false, onOpen, actions, children, testId,
}: {
  level: EntryLevel;
  title: ReactNode;
  location?: string | null;
  /** A click on the location line jumps there (instead of toggling the card). */
  onLocate?: () => void;
  defaultOpen?: boolean;
  onOpen?: () => void;
  actions?: ReactNode;
  children?: ReactNode;
  testId?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  const expandable = children !== undefined && children !== null && children !== false;
  useEffect(() => {
    if (open) onOpen?.();
    // onOpen is a fetch trigger; running it again for a new closure would only hit the cache.
  }, [open]);
  return (
    <section className="lt-pdf-log" data-level={level} data-testid={testId} aria-label={`${LEVEL_NAMES[level]}：${typeof title === 'string' ? title : ''}`}>
      <div className="lt-pdf-log-head">
        <button
          type="button"
          className="lt-pdf-log-toggle"
          aria-expanded={expandable ? open : undefined}
          aria-controls={expandable ? bodyId : undefined}
          disabled={!expandable}
          // A click on the jumpable location line jumps; anywhere else it toggles.
          onClick={e => (onLocate && (e.target as Element).closest('[data-link]') ? onLocate() : setOpen(o => !o))}
        >
          {expandable && (open ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />)}
          <LevelIcon level={level} />
          <span className="lt-pdf-log-titles">
            <span className="lt-pdf-log-title">{title}</span>
            {location && (
              <span className="lt-pdf-log-location" title={location} data-link={onLocate ? '' : undefined}>
                {/* Ellipsis from the left: an rtl box, the text itself embedded left-to-right (U+202A … U+202C). */}
                {'\u202A' + location + '\u202C'}
              </span>
            )}
          </span>
        </button>
        {actions && <div className="lt-pdf-log-actions">{actions}</div>}
      </div>
      {expandable && open && (
        <div className="lt-pdf-log-body" id={bodyId}>
          {children}
        </div>
      )}
    </section>
  );
}

/** Mono log text, folded beyond 150 px with a fade and [展开] (DESIGN §4.13). */
export function RawText({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const [tall, setTall] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setTall(el.scrollHeight > 150);
  }, [text]);
  return (
    <div className="lt-pdf-log-raw" data-folded={tall && !expanded ? '' : undefined}>
      <pre ref={ref} lang="en">
        {text}
      </pre>
      {tall && (
        <button type="button" className="lt-pdf-log-more" onClick={() => setExpanded(e => !e)}>
          {expanded ? '收起' : '展开'}
        </button>
      )}
    </div>
  );
}

function Hint({ paragraphs }: { paragraphs: readonly string[] }) {
  return (
    <div className="lt-pdf-log-hint">
      {paragraphs.map((p, i) => (
        <p key={i}>{splitCode(p).map((part, j) => (j % 2 ? <code key={j} lang="en">{part}</code> : part))}</p>
      ))}
    </div>
  );
}

export function entryTitle(item: AnnotatedEntry): string {
  const bib = item.entry.source === 'bibtex' || item.entry.source === 'biber';
  return bib ? `BibTeX：${item.title}` : item.title;
}

export function entryLocation(item: AnnotatedEntry): string | null {
  const { path, line } = item.entry;
  if (!path) return null;
  return line !== null ? `${path}，第 ${line} 行` : path;
}

export function LogEntryCard({
  item, build, defaultOpen, canJump, onJump,
}: {
  item: AnnotatedEntry;
  build: BuildView;
  defaultOpen: boolean;
  canJump: boolean;
  onJump: () => void;
}) {
  const key = `${build.buildId}:${item.index}`;
  const full = useLogStore(s => s.entries[key]);
  const level = item.entry.level;
  const hint = hintFor(item.ruleId, item.details);
  const raw = item.entry.raw || (full?.status === 'ready' ? full.value.raw : '');
  return (
    <LogCard
      level={level}
      title={entryTitle(item)}
      location={entryLocation(item)}
      onLocate={canJump ? onJump : undefined}
      defaultOpen={defaultOpen}
      testId={T.logEntry(item.index)}
      onOpen={() => {
        if (!item.entry.raw) ensureEntry(build, item.index);
      }}
      actions={
        canJump ? (
          <IconButton size="xs" label="跳到代码" icon={<LocateFixed />} onClick={onJump} tooltipPlacement="left" />
        ) : null
      }
    >
      {hint && <Hint paragraphs={hint} />}
      {raw ? (
        <RawText text={raw} />
      ) : full?.status === 'error' ? (
        item.entry.content ? <RawText text={item.entry.content} /> : <p className="lt-pdf-log-note">{full.message}</p>
      ) : (
        <>
          {item.entry.content && <RawText text={item.entry.content} />}
          {(!full || full.status === 'loading') && (
            <div className="lt-pdf-log-loading">
              <Spinner size={12} label="正在加载日志原文" />
            </div>
          )}
        </>
      )}
    </LogCard>
  );
}
