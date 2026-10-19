// The editor's two pointer menus, both the Menu primitive anchored at a point:
// - SpellMenu (DESIGN §2.4 拼写检查): 220 wide; up to 5 suggestions (13/18, the first in 600), a separator,
//   "加入个人词典", "忽略". Choosing a suggestion replaces the word if it is still there.
// - SelectionMenu: right click without a misspelled word, listing the selection actions other features
//   register (registerEditorMenuItem: 批注, 发到频道…) whose `when` holds. With none, the browser's own
//   context menu shows instead.

import type { EditorView } from '@codemirror/view';
import { useEffect, useState } from 'react';
import { Menu, toast, type MenuEntry, type VirtualElement } from '../../../app/ui/index.ts';
import type { SpellClient } from '../spelling/client.ts';
import { replaceWord, type SpellWord } from '../spelling/extension.ts';

/** Suggestions shown at most (DESIGN §2.4). */
export const MAX_SUGGESTIONS = 5;

export function pointAnchor(x: number, y: number, contextElement?: Element): VirtualElement {
  return {
    getBoundingClientRect: () => ({ x, y, left: x, top: y, right: x, bottom: y, width: 0, height: 0 }),
    ...(contextElement ? { contextElement } : {}),
  };
}

export interface SpellMenuProps {
  view: EditorView;
  word: SpellWord;
  x: number;
  y: number;
  client: SpellClient;
  onClose(): void;
}

export function SpellMenu({ view, word, x, y, client, onClose }: SpellMenuProps) {
  const [suggestions, setSuggestions] = useState<string[] | null>(null);
  useEffect(() => {
    let alive = true;
    setSuggestions(null);
    client.suggest(word.text).then(
      list => alive && setSuggestions(list.slice(0, MAX_SUGGESTIONS)),
      () => alive && setSuggestions([]),
    );
    return () => {
      alive = false;
    };
  }, [client, word.text]);

  const items: MenuEntry[] = [];
  if (suggestions === null) items.push({ id: 'loading', label: '正在查找建议…', disabled: true, onSelect: () => {} });
  else if (suggestions.length === 0) items.push({ id: 'none', label: '没有建议', disabled: true, onSelect: () => {} });
  else {
    suggestions.forEach((s, i) => {
      items.push({
        id: `suggestion-${i}`,
        label: i === 0 ? <span className="lt-spell-first">{s}</span> : s,
        testId: `spell-suggestion-${i}`,
        onSelect: () => {
          replaceWord(view, word, s);
          view.focus();
        },
      });
    });
  }
  items.push(
    { type: 'separator' },
    {
      id: 'learn',
      label: '加入个人词典',
      testId: 'spell-learn',
      onSelect: () => {
        client.learn(word.text).catch(() => toast({ kind: 'error', message: `无法把"${word.text}"加入个人词典，请稍后再试` }));
        view.focus();
      },
    },
    {
      id: 'ignore',
      label: '忽略',
      testId: 'spell-ignore',
      onSelect: () => {
        client.ignore(word.text);
        view.focus();
      },
    },
  );

  return (
    <Menu
      items={items}
      open
      onOpenChange={open => !open && onClose()}
      anchor={pointAnchor(x, y, view.dom)}
      width={220}
      label={`"${word.text}" 的拼写建议`}
    />
  );
}

export interface SelectionMenuAction { id: string; label: string; run(): void }

export interface SelectionMenuProps {
  actions: readonly SelectionMenuAction[];
  x: number;
  y: number;
  contextElement?: Element;
  onClose(): void;
}

export function SelectionMenu({ actions, x, y, contextElement, onClose }: SelectionMenuProps) {
  const items: MenuEntry[] = actions.map(a => ({ id: a.id, label: a.label, onSelect: a.run }));
  return <Menu items={items} open onOpenChange={open => !open && onClose()} anchor={pointAnchor(x, y, contextElement)} label="选区操作" />;
}
