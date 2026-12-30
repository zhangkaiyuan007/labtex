// The format toolbar of the editor pane (DESIGN §2.4: 32 high, 24×24 buttons with 16px icons, radius 4):
//   撤销 重做 │ 节标题 ▾ │ 粗体 斜体 │ 数学 ▾ │ 链接 │ [selection actions] │ \ref \cite │ figure table ▾ 列表 ▾ │
//   缩进减 缩进加 │ 查找
// Groups that do not fit move, from the end, into a ⋯ menu. "加批注" is WP8's: the selection actions other
// features register (registerEditorMenuItem: 批注, 发到频道…) sit in its place as text buttons, enabled while
// their `when` holds.

import type { EditorView } from '@codemirror/view';
import {
  Bold, Ellipsis, Heading, Image, IndentDecrease, IndentIncrease, Italic, Link, List, Redo2, Search, Sigma, Table, Undo2,
} from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton, Menu, type MenuEntry } from '../../../app/ui/index.ts';
import { ACTIONS, runAction, SECTION_LEVELS, sectionAction, TABLE_SIZES, tableAction, type EditorAction } from '../actions.ts';

export interface SelectionAction { id: string; label: string; enabled: boolean; run(): void }

export interface FormatToolbarProps {
  view: EditorView | null;
  readOnly: boolean;
  /** The current file is LaTeX (formatting and inserting make sense). */
  latex: boolean;
  /** Label of the cursor line's heading level ('节', '正文', …). */
  sectionLabel: string;
  selectionActions: readonly SelectionAction[];
}

interface Group {
  key: string;
  /** Rendered inline. */
  render(): ReactNode;
  /** The same commands as menu entries, for the ⋯ overflow menu. */
  entries(): MenuEntry[];
}

const ANY_FILE: ReadonlySet<string> = new Set([ACTIONS.undo.id, ACTIONS.redo.id, ACTIONS.indentMore.id, ACTIONS.indentLess.id]);

export function FormatToolbar({ view, readOnly, latex, sectionLabel, selectionActions }: FormatToolbarProps) {
  // Undo, redo and indentation work in any text file; the rest writes LaTeX markup.
  const disabled = (a: EditorAction) => !view || (a.writes && (readOnly || (!latex && !ANY_FILE.has(a.id))));
  const run = (a: EditorAction) => {
    if (view) runAction(a, view);
  };
  const button = (a: EditorAction, icon: ReactNode) => (
    <IconButton key={a.id} size="xs" label={a.label} icon={icon} shortcut={a.shortcut} disabled={disabled(a)} onClick={() => run(a)} />
  );
  const textButton = (a: EditorAction, text: string) => (
    <IconButton key={a.id} size="xs" label={a.label} icon={null} tooltip disabled={disabled(a)} onClick={() => run(a)} className="lt-editor-fmt-text">
      {text}
    </IconButton>
  );
  const entry = (a: EditorAction, label = a.label): MenuEntry => ({ id: a.id, label, shortcut: a.shortcut, disabled: disabled(a), onSelect: () => run(a) });
  const menuButton = (key: string, label: string, icon: ReactNode, entries: MenuEntry[], text?: string) => (
    <Menu key={key} items={entries} label={label}>
      <IconButton size="xs" label={label} icon={icon} menu tooltip disabled={!view || readOnly || !latex}>
        {text === undefined ? undefined : (
          <>
            <span className="lt-visually-hidden">{label}：</span>
            {text}
          </>
        )}
      </IconButton>
    </Menu>
  );

  const sectionEntries = SECTION_LEVELS.map(level => entry(sectionAction(level)));
  const mathEntries = [entry(ACTIONS.inlineMath), entry(ACTIONS.displayMath)];
  const tableEntries = TABLE_SIZES.map(([r, c]) => entry(tableAction(r, c), `表格 ${r} × ${c}`));
  const listEntries = [entry(ACTIONS.bulletList), entry(ACTIONS.numberedList)];

  const groups: Group[] = [
    {
      key: 'history',
      render: () => [button(ACTIONS.undo, <Undo2 />), button(ACTIONS.redo, <Redo2 />)],
      entries: () => [entry(ACTIONS.undo), entry(ACTIONS.redo)],
    },
    {
      key: 'section',
      render: () => menuButton('section', '节标题', <Heading />, sectionEntries, sectionLabel),
      entries: () => [{ type: 'label', label: '节标题' }, ...sectionEntries],
    },
    {
      key: 'emphasis',
      render: () => [button(ACTIONS.bold, <Bold />), button(ACTIONS.italic, <Italic />)],
      entries: () => [entry(ACTIONS.bold), entry(ACTIONS.italic)],
    },
    {
      key: 'math',
      render: () => menuButton('math', '数学', <Sigma />, mathEntries),
      entries: () => mathEntries,
    },
    { key: 'link', render: () => button(ACTIONS.link, <Link />), entries: () => [entry(ACTIONS.link)] },
    ...(selectionActions.length > 0
      ? [{
          key: 'selection',
          render: () =>
            selectionActions.map(a => (
              <IconButton key={a.id} size="xs" label={a.label} icon={null} disabled={!a.enabled} onClick={a.run} className="lt-editor-fmt-text">
                {a.label}
              </IconButton>
            )),
          entries: () => selectionActions.map(a => ({ id: a.id, label: a.label, disabled: !a.enabled, onSelect: a.run })),
        } satisfies Group]
      : []),
    {
      key: 'refs',
      render: () => [textButton(ACTIONS.ref, '\\ref'), textButton(ACTIONS.cite, '\\cite')],
      entries: () => [entry(ACTIONS.ref, '交叉引用 \\ref'), entry(ACTIONS.cite, '引用 \\cite')],
    },
    {
      key: 'blocks',
      render: () => [
        button(ACTIONS.figure, <Image />),
        menuButton('table', 'table 环境', <Table />, tableEntries),
        menuButton('list', '列表', <List />, listEntries),
      ],
      entries: () => [entry(ACTIONS.figure), ...tableEntries, ...listEntries],
    },
    {
      key: 'indent',
      render: () => [button(ACTIONS.indentLess, <IndentDecrease />), button(ACTIONS.indentMore, <IndentIncrease />)],
      entries: () => [entry(ACTIONS.indentLess), entry(ACTIONS.indentMore)],
    },
    { key: 'find', render: () => button(ACTIONS.find, <Search />), entries: () => [entry(ACTIONS.find)] },
  ];

  const visible = useFittingGroups(groups.map(g => g.key));
  const shown = groups.slice(0, visible.count);
  const hidden = groups.slice(visible.count);
  const overflow: MenuEntry[] = hidden.flatMap((g, i) => (i === 0 ? g.entries() : [{ type: 'separator' as const }, ...g.entries()]));

  return (
    <div className="lt-editor-format" role="toolbar" aria-label="格式" ref={visible.containerRef}>
      {shown.map((g, i) => (
        <div key={g.key} className="lt-editor-fmt-group" data-group={g.key}>
          {i > 0 && <span className="lt-editor-fmt-sep" aria-hidden="true" />}
          {g.render()}
        </div>
      ))}
      {hidden.length > 0 && (
        <Menu items={overflow} label="更多格式">
          <IconButton size="xs" label="更多" icon={<Ellipsis />} className="lt-editor-fmt-more" />
        </Menu>
      )}
    </div>
  );
}

/**
 * How many leading groups fit the toolbar. Group widths are measured while they are shown and remembered,
 * so a group hidden in the overflow menu comes back when the toolbar is wide enough again. Before the first
 * measurement (and where layout reports no widths, as in tests) everything shows.
 */
function useFittingGroups(keys: readonly string[]) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widths = useRef(new Map<string, number>());
  const [count, setCount] = useState(keys.length);
  const keysKey = keys.join(',');

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const groups = container.querySelectorAll<HTMLElement>(':scope > [data-group]');
    const measure = () => {
      if (!container.clientWidth) return;
      groups.forEach(el => widths.current.set(el.dataset.group!, el.getBoundingClientRect().width));
      // clientWidth includes both gutters. Reserve the same space as the xs overflow button.
      const style = getComputedStyle(container);
      const available = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const gap = parseFloat(style.columnGap);
      const more = parseFloat(style.getPropertyValue('--lt-control-xs')) + gap;
      let used = 0;
      let fit = keys.length;
      for (let i = 0; i < keys.length; i++) {
        const w = widths.current.get(keys[i]!);
        if (w === undefined) continue;   // not measured yet: assume it fits
        const rest = i < keys.length - 1 ? more : 0;
        if (used + w + rest > available) {
          fit = i;
          break;
        }
        used += w + gap;
      }
      setCount(fit);
    };
    measure();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    ro?.observe(container);
    // A changed heading label or a newly loaded font can resize a group without resizing the pane.
    groups.forEach(el => ro?.observe(el));
    return () => ro?.disconnect();
  }, [keysKey, count]);

  return { containerRef, count: Math.min(count, keys.length) };
}
