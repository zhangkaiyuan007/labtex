// OutlinePanel (ARCH §8.4, §8.5, §5.3 layer 3; DESIGN §2.4 rail 面板 大纲, §4.5): the outline of the file shown
// in the editor — headings numbered like the history snapshots (shared numberSections), `\input` /
// `\include` lines, the heading the cursor is in highlighted (and scrolled into view), and the presence
// badges of the people in each section.
//
// Presence rules (ARCH §5.3): a heading gets the people whose presence `fileId` is this outline's file and
// whose `section.line` lies in [heading line, next heading line); an include line gets the people who are in
// the included file. A collapsed heading collects the badges and the current-heading highlight of what it
// hides (DESIGN §4.5, Overleaf's rule). Clicking a heading jumps to it; double-clicking also shows it in the
// PDF (EditorBus.showInPdf); clicking an avatar follows that person (or resumes following them). Until
// ProjectPage has created the session and the bus, and while a file just opened is not parsed yet, the panel
// shows its header and an empty body.

import { ChevronDown, ChevronRight, FileText, TriangleAlert } from 'lucide-react';
import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { CollabSessionContext, EditorBusContext, usePresenceStates } from '../../app/contexts.ts';
import type { CollabSession, EditorBus, OutlineItem, ProjectPanelProps } from '../../app/contracts.ts';
import { useMe } from '../../app/stores/session.ts';
import { T } from '../../app/testids.ts';
import { IconButton, PresenceBadge, Tooltip, type PresencePerson } from '../../app/ui/index.ts';
import { nestOutline, type NestedOutline } from './outline/extract.ts';
import './OutlinePanel.css';
import { peopleByOutlineRow } from './presence/people.ts';
import { useProjectDetail } from './project.ts';
import { useEditorStore } from './store.ts';

type Row = OutlineItem & { index: number };

/** Stable key of a heading across edits: level, title and how many equal ones come before it. */
function rowKeys(items: readonly OutlineItem[]): string[] {
  const seen = new Map<string, number>();
  return items.map(item => {
    const base = `${item.level}|${item.includePath ?? ''}|${item.title}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}|${n}`;
  });
}

/** The 1px guide line of a nested list, under the parent's chevron (16 per level, 4 row padding, half of 14). */
function guideStyle(depth: number): CSSProperties | undefined {
  return depth === 0 ? undefined : { backgroundPositionX: `calc(${depth - 1} * var(--lt-space-4) + var(--lt-space-1) + 7px)` };
}

export function OutlinePanel({ projectId }: ProjectPanelProps) {
  const collab = useContext(CollabSessionContext);
  const bus = useContext(EditorBusContext);
  if (!collab || !bus) {
    return (
      <section className="lt-outline" aria-label="大纲" aria-busy="true">
        <header className="lt-outline-header">
          <h2 className="lt-outline-heading">大纲</h2>
        </header>
      </section>
    );
  }
  return <Outline projectId={projectId} collab={collab} bus={bus} />;
}

function Outline({ projectId, collab, bus }: ProjectPanelProps & { collab: CollabSession; bus: EditorBus }) {
  const me = useMe();
  const states = usePresenceStates(collab);
  const files = useProjectDetail(projectId)?.files;
  const outline = useEditorStore(s => s.outline);
  const currentHeading = useEditorStore(s => s.currentHeading);
  const currentFileId = useEditorStore(s => s.currentFileId);
  const follow = useEditorStore(s => s.follow);
  const [open, setOpen] = useState(true);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  const items = outline?.items ?? [];
  const keys = useMemo(() => rowKeys(items), [items]);
  const tree = useMemo(() => nestOutline(items.map((item, index): Row => ({ ...item, index }))), [items]);
  const fileOfPath = useMemo(() => {
    const byPath = new Map((files ?? []).map(f => [f.path, f.id]));
    return (path: string) => byPath.get(path) ?? null;
  }, [files]);
  const people = useMemo(
    () => (outline ? peopleByOutlineRow(outline.items, outline.fileId, states, fileOfPath, me?.id ?? null) : new Map<number, PresencePerson[]>()),
    [outline, states, fileOfPath, me?.id],
  );
  const followingId = follow.phase === 'following' || follow.phase === 'paused' ? follow.target!.userId : null;

  // Which visible row stands for each item: itself, or its nearest collapsed ancestor.
  const shownAs = useMemo(() => {
    const map = new Map<number, number>();
    const walk = (nodes: NestedOutline<Row>[], hiddenUnder: number | null) => {
      for (const n of nodes) {
        map.set(n.item.index, hiddenUnder ?? n.item.index);
        const folded = hiddenUnder !== null || collapsed.has(keys[n.item.index]!);
        walk(n.children, hiddenUnder ?? (folded ? n.item.index : null));
      }
    };
    walk(tree, null);
    return map;
  }, [tree, collapsed, keys]);

  const highlighted = currentHeading >= 0 ? (shownAs.get(currentHeading) ?? -1) : -1;
  const rowPeople = useMemo(() => {
    const out = new Map<number, PresencePerson[]>();
    for (const [index, list] of people) {
      const at = shownAs.get(index) ?? index;
      const merged = [...(out.get(at) ?? []), ...list.filter(p => !(out.get(at) ?? []).some(q => q.userId === p.userId))];
      out.set(at, merged.sort((a, b) => b.lastInputAt - a.lastInputAt));
    }
    return out;
  }, [people, shownAs]);

  // Keep the current heading in view (DESIGN §2.4: block 'center').
  const rowRefs = useRef(new Map<number, HTMLElement>());
  useEffect(() => {
    if (highlighted < 0) return;
    rowRefs.current.get(highlighted)?.scrollIntoView?.({ block: 'center' });
  }, [highlighted]);

  const toggle = (key: string) =>
    setCollapsed(prev => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const startFollowing = (userId: number) => collab.presence.setLocal({ following: userId, followPaused: false });

  const renderNodes = (nodes: NestedOutline<Row>[], depth: number) => (
    <ul className="lt-outline-list" role={depth === 0 ? undefined : 'group'} style={guideStyle(depth)}>
      {nodes.map(node => {
        const item = node.item;
        const key = keys[item.index]!;
        const hasChildren = node.children.length > 0;
        const isFolded = collapsed.has(key);
        const include = item.includePath !== null;
        const includeId = include ? fileOfPath(item.includePath!) : null;
        const label = include ? item.includePath! : item.number ? `${item.number} ${item.title}` : item.title || '（无标题）';
        const rowPeopleList = rowPeople.get(item.index) ?? [];
        return (
          <li key={key}>
            <div
              className="lt-outline-row"
              data-current={item.index === highlighted || undefined}
              data-include={include || undefined}
              style={{ paddingInlineStart: `calc(${depth} * var(--lt-space-4) + var(--lt-space-1))` }}
              ref={el => {
                if (el) rowRefs.current.set(item.index, el);
                else rowRefs.current.delete(item.index);
              }}
            >
              {hasChildren ? (
                <button
                  type="button"
                  className="lt-outline-toggle"
                  aria-label={isFolded ? `展开 ${label}` : `折叠 ${label}`}
                  aria-expanded={!isFolded}
                  onClick={() => toggle(key)}
                >
                  {isFolded ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                </button>
              ) : (
                <span className="lt-outline-toggle" aria-hidden="true" />
              )}
              <button
                type="button"
                className="lt-outline-label"
                data-testid={T.outlineItem(item.line)}
                aria-current={item.index === highlighted ? 'location' : undefined}
                disabled={include && includeId === null}
                title={label}
                onClick={() => {
                  if (include) {
                    if (includeId !== null) bus.openFile(includeId);
                  } else bus.openFile(outline!.fileId, { line: item.line });
                }}
                onDoubleClick={() => {
                  if (!include) bus.showInPdf(outline!.fileId, item.line, 0);
                }}
              >
                {include && <FileText size={14} className="lt-outline-file" aria-hidden="true" />}
                {!include && item.number && <span className="lt-outline-number">{item.number}</span>}
                <span className="lt-outline-title">{include ? item.includePath : item.title || '（无标题）'}</span>
              </button>
              {rowPeopleList.length > 0 && (
                <PresenceBadge
                  people={rowPeopleList}
                  selfId={me?.id ?? null}
                  followingId={followingId}
                  onFollow={startFollowing}
                  avatarTestId={userId => T.outlineAvatar(item.line, userId)}
                />
              )}
            </div>
            {hasChildren && !isFolded && renderNodes(node.children, depth + 1)}
          </li>
        );
      })}
    </ul>
  );

  const unavailable = currentFileId !== null && outline === null;
  return (
    <section className="lt-outline" aria-label="大纲" data-open={open || undefined}>
      <header className="lt-outline-header">
        <h2 className="lt-outline-heading">大纲</h2>
        {outline?.partial && (
          <Tooltip content="大纲可能不完整：文件还没有解析完">
            <span className="lt-outline-partial" role="img" aria-label="大纲可能不完整">
              <TriangleAlert size={14} aria-hidden="true" />
            </span>
          </Tooltip>
        )}
        <IconButton
          size="xs"
          label={open ? '收起大纲' : '展开大纲'}
          icon={open ? <ChevronDown /> : <ChevronRight />}
          aria-expanded={open}
          onClick={() => setOpen(o => !o)}
        />
      </header>
      {open && (
        <div className="lt-outline-body" data-unavailable={unavailable || undefined} aria-busy={outline?.pending || undefined}>
          {outline?.pending ? null : outline && items.length > 0 ? (
            renderNodes(tree, 0)
          ) : (
            <p className="lt-outline-empty">
              {unavailable ? '只有 .tex 文件有大纲' : outline ? '这个文件里没有节标题' : '打开一个 .tex 文件后显示大纲'}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
