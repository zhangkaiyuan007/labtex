// Word count, the jump flash, and the menubar registrations.

import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorExtContext } from '../../app/contracts.ts';
import { getMenubarItems, resetRegistryForTests } from '../../app/registry.ts';
import { createEditorBus, EditorBusImpl } from './bus.ts';
import { flashDecorations, flashRange, FLASH_MS, jumpFlash } from './jump.ts';
import { latex } from './lang-latex/index.ts';
import { editorMenubarItems, registerEditorMenubar } from './menubar.ts';
import { useEditorStore } from './store.ts';
import { countWords } from './wordcount.ts';

describe('word count (ARCH §8.5: current file, no commands / comments / math, English words + Chinese characters)', () => {
  const count = (doc: string) => countWords(EditorState.create({ doc, extensions: [latex()] }));

  it('counts the body only, without commands, comments and math', () => {
    const c = count([
      '\\documentclass{article}',
      '\\title{Not counted}',
      '\\begin{document}',
      '\\section{Two words}',
      'We show that $x^2 + y$ holds. % a comment here',
      '\\[ a = b \\]',
      'Well-known \\textbf{bold} text.',
      '\\end{document}',
    ].join('\n'));
    expect(c).toMatchObject({ words: 9, cjkChars: 0, headers: 1, mathInline: 1, mathDisplay: 1 });
  });

  it('counts Chinese characters one by one, next to English words', () => {
    expect(count('我们提出 labtex 方法。')).toMatchObject({ words: 1, cjkChars: 6 });
  });

  it('counts plain files without a parser', () => {
    expect(countWords(EditorState.create({ doc: 'plain text file' }))).toMatchObject({ words: 3 });
  });
});

describe('jump flash', () => {
  const views: EditorView[] = [];
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const v of views.splice(0)) v.destroy();
    vi.useRealTimers();
  });
  const make = () => {
    const v = new EditorView({ parent: document.body, state: EditorState.create({ doc: 'one\ntwo\nthree', extensions: jumpFlash() }) });
    views.push(v);
    return v;
  };

  it('flashes a line for --lt-dur-highlight, then removes it', () => {
    const v = make();
    flashRange(v, 5, 5);
    expect(flashDecorations(v)).toEqual([{ from: 4, to: 4, className: 'lt-jump-flash' }]);
    vi.advanceTimersByTime(FLASH_MS);
    expect(flashDecorations(v)).toEqual([]);
  });

  it('keeps the outline of a range until the next click', () => {
    const v = make();
    flashRange(v, 4, 7);
    expect(flashDecorations(v)).toEqual([{ from: 4, to: 7, className: 'lt-jump-flash lt-jump-outline' }]);
    vi.advanceTimersByTime(FLASH_MS);
    expect(flashDecorations(v)).toEqual([{ from: 4, to: 7, className: 'lt-jump-outline' }]);
    v.contentDOM.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(flashDecorations(v)).toEqual([]);
  });
});

describe('menubar items (DESIGN §2.4 菜单栏)', () => {
  afterEach(() => resetRegistryForTests());

  it('registers 字数统计, edit, insert and format items; writing items only for editors', () => {
    registerEditorMenubar();
    registerEditorMenubar();   // idempotent
    expect(getMenubarItems('file').map(i => i.label)).toEqual(['字数统计']);
    expect(getMenubarItems('edit').map(i => [i.label, i.group])).toEqual([['撤销', 1], ['重做', 1], ['查找', 2], ['全选', 2]]);
    expect(getMenubarItems('insert').map(i => i.label)).toEqual(['行内公式', '行间公式', 'figure 环境', 'table 环境', '引用', '链接', '交叉引用']);
    expect(getMenubarItems('format').map(i => i.label).slice(0, 6)).toEqual(['粗体', '斜体', '无序列表', '有序列表', '增加缩进', '减少缩进']);
    expect(getMenubarItems('format').filter(i => i.group === 3).map(i => i.label)).toContain('节标题 · 小节');
    const viewer = { role: 'viewer' as const, hasSelection: true };
    expect(getMenubarItems('edit', viewer).map(i => i.label)).toEqual(['查找', '全选']);
    expect(getMenubarItems('format', { role: 'editor', hasSelection: false })).toHaveLength(editorMenubarItems().filter(([m]) => m === 'format').length);
  });

  it('runs on the view the bus has for ctx.fileId', () => {
    const bus = createEditorBus() as EditorBusImpl;
    const v = new EditorView({ parent: document.body, state: EditorState.create({ doc: 'word', selection: { anchor: 0, head: 4 } }) });
    bus.attach({ openFile: () => {}, getCursor: () => null, getSelection: () => null, sectionAt: () => null, getView: id => (id === 3 ? v : null) });
    const ctx = { fileId: 3, bus } as unknown as EditorExtContext;
    const bold = editorMenubarItems().find(([, i]) => i.id === 'editor.bold')![1];
    bold.run(ctx);
    expect(v.state.doc.toString()).toBe('\\textbf{word}');
    bold.run({ ...ctx, fileId: 4 });   // no view for that file: nothing happens
    expect(v.state.doc.toString()).toBe('\\textbf{word}');
    const wc = editorMenubarItems().find(([, i]) => i.id === 'editor.word-count')![1];
    wc.run(ctx);
    expect(useEditorStore.getState().wordCountFileId).toBe(3);
    useEditorStore.getState().openWordCount(null);
    v.destroy();
  });
});
