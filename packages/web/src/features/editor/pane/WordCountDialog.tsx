// 文件 → 字数统计 (ARCH §8.5, DESIGN §2.4): the counts of the current file, computed in the browser. DESIGN has
// no layout for the dialog; it is a small Dialog with one row per count.

import type { EditorState } from '@codemirror/state';
import { useMemo } from 'react';
import { Button, Dialog } from '../../../app/ui/index.ts';
import { countWords } from '../wordcount.ts';

export interface WordCountDialogProps {
  /** The file's editor state; null when the file is not the one shown. */
  state: EditorState | null;
  path: string;
  onClose(): void;
}

export function WordCountDialog({ state, path, onClose }: WordCountDialogProps) {
  const count = useMemo(() => (state ? countWords(state) : null), [state]);
  return (
    <Dialog
      open
      onClose={onClose}
      title="字数统计"
      size="sm"
      data-testid="word-count"
      footer={<Button variant="primary" onClick={onClose}>关闭</Button>}
    >
      <p className="lt-wordcount-file">{path}（只统计当前文件；不含命令、注释和公式）</p>
      {count ? (
        <dl className="lt-wordcount">
          <dt>英文单词</dt>
          <dd className="lt-tabular">{count.words}</dd>
          <dt>中文字符</dt>
          <dd className="lt-tabular">{count.cjkChars}</dd>
          <dt>节标题</dt>
          <dd className="lt-tabular">{count.headers}</dd>
          <dt>行内公式</dt>
          <dd className="lt-tabular">{count.mathInline}</dd>
          <dt>行间公式</dt>
          <dd className="lt-tabular">{count.mathDisplay}</dd>
        </dl>
      ) : (
        <p>先在编辑器里打开这个文件。</p>
      )}
    </Dialog>
  );
}
