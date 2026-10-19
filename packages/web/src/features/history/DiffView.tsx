// DiffView (DESIGN §2.7 "diff"): one file of a comparison in @codemirror/merge — unified by default
// (the new text with deleted chunks shown inline), side by side on request — coloured with the Buzz
// diff tokens (--lt-diff-*, DESIGN §3.3). Long unchanged stretches are collapsed to 3 lines of context.
// Binary files and diffs over 1 MiB show a size line instead ("已修改（124 KB → 131 KB）"). The editors are
// named for screen readers and marked lang="en" like the editor's (DESIGN §6.4), and the merge package's
// one phrase that shows here ("$ unchanged lines") is in Chinese.
//
// The two texts come from GET …/history/file of both snapshots; CodeMirror computes its own diff, the
// server's hunks only give the counts in the file list.

import { getChunks, goToNextChunk, goToPreviousChunk, MergeView, unifiedMergeView } from '@codemirror/merge';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';
import type { FileDiff } from '@labtex/shared';
import { ChevronDown, ChevronUp, FileExclamationPoint } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { IconButton, Skeleton } from '../../app/ui/index.ts';
import { errorText, useFileText } from './data.ts';
import { fileChurn, formatChurn, sizeChange } from './format.ts';
import type { DiffMode } from './store.ts';

export interface DiffViewProps {
  projectId: number;
  from: string;
  to: string;
  file: FileDiff;
  mode: DiffMode;
}

/**
 * The look of both merge modes, colours only from tokens (ARCH §2.2 rule 9). @codemirror/merge marks the
 * editors `cm-merge-a` (old side of the split view) and `cm-merge-b` (new side, and the unified view);
 * deleted chunks of the unified view are widgets inside the b editor. Its base theme scopes some rules with
 * the light / dark theme classes as well, which outrank a plain theme rule, hence `!important` on colours.
 */
const diffTheme = EditorView.theme({
  '&': { backgroundColor: 'var(--lt-cm-bg)', color: 'var(--lt-cm-fg)', fontSize: 'var(--lt-fs-sm)', height: '100%' },
  '.cm-scroller': { fontFamily: 'var(--lt-font-mono)', lineHeight: 'var(--lt-lh-sm-multi)' },
  '.cm-gutters': { backgroundColor: 'var(--lt-cm-gutter-bg)', color: 'var(--lt-cm-gutter-fg)', border: 'none' },
  '.cm-content': { padding: '8px 0' },
  '&.cm-focused': { outline: 'none' },
  // New text: green.
  '&.cm-merge-b .cm-changedLine, & .cm-inlineChangedLine': {
    backgroundColor: 'var(--lt-diff-ins-bg) !important', color: 'var(--lt-diff-ins-fg)',
  },
  '&.cm-merge-b .cm-changedText': { background: 'var(--lt-diff-ins-edit) !important' },
  '&.cm-merge-b .cm-changedLineGutter, & .cm-inlineChangedLineGutter': { background: 'var(--lt-diff-ins-gutter) !important' },
  // Old text: red — the a side of the split view, deleted chunks of the unified one.
  '&.cm-merge-a .cm-changedLine, & .cm-deletedChunk': {
    backgroundColor: 'var(--lt-diff-del-bg) !important', color: 'var(--lt-diff-del-fg)',
  },
  '&.cm-merge-a .cm-changedText, & .cm-deletedChunk .cm-deletedText': { background: 'var(--lt-diff-del-edit) !important' },
  '&.cm-merge-a .cm-changedLineGutter, & .cm-deletedLineGutter': { background: 'var(--lt-diff-del-gutter) !important' },
  '.cm-changeGutter': { width: '3px', paddingLeft: '0' },
  '.cm-collapsedLines': {
    color: 'var(--lt-text-3) !important', background: 'var(--lt-bg-muted) !important', fontFamily: 'var(--lt-font-ui)',
    fontSize: 'var(--lt-fs-xs)', padding: '2px 12px', cursor: 'pointer',
  },
});

/** What to say when both sides have the same text. */
function sameText(status: FileDiff['status']): string {
  if (status === 'R') return '内容相同，只改了文件名';
  if (status === 'A') return '新增了一个空文件';
  if (status === 'D') return '删除了一个空文件';
  return '内容没有变化';
}

/** @codemirror/merge's text for a collapsed stretch (the only phrase it shows without merge controls). */
const PHRASES = EditorState.phrases.of({ '$ unchanged lines': '$ 行未改动' });

/** A read-only diff editor; `label` names it for screen readers. LaTeX source reads as English (DESIGN §6.4). */
function readOnly(label: string): Extension {
  return [
    EditorState.readOnly.of(true), EditorView.editable.of(false), lineNumbers(), EditorView.lineWrapping, diffTheme, PHRASES,
    EditorView.contentAttributes.of({ lang: 'en', 'aria-label': label }),
  ];
}
const COLLAPSE = { margin: 3, minSize: 4 };

export function DiffView({ projectId, from, to, file, mode }: DiffViewProps) {
  const churn = fileChurn(file);
  const textual = !file.binary && !file.tooLarge;
  const oldText = useFileText(projectId, textual && file.status !== 'A' ? from : null, file.oldPath ?? file.path);
  const newText = useFileText(projectId, textual && file.status !== 'D' ? to : null, file.path);
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [chunks, setChunks] = useState(0);

  const ready = textual && (file.status === 'A' || oldText.data !== undefined) && (file.status === 'D' || newText.data !== undefined);
  const a = file.status === 'A' ? '' : (oldText.data ?? '');
  const b = file.status === 'D' ? '' : (newText.data ?? '');

  const oldPath = file.oldPath ?? file.path;
  useEffect(() => {
    const parent = host.current;
    if (!ready || !parent) return;
    let destroy: () => void;
    if (mode === 'split') {
      const mv = new MergeView({
        a: { doc: a, extensions: readOnly(`${oldPath} 的旧版本`) },
        b: { doc: b, extensions: readOnly(`${file.path} 的新版本`) },
        parent, gutter: true, highlightChanges: true, collapseUnchanged: COLLAPSE,
      });
      viewRef.current = mv.b;
      setChunks(mv.chunks.length);
      destroy = () => mv.destroy();
    } else {
      const view = new EditorView({
        parent,
        state: EditorState.create({
          doc: b,
          extensions: [readOnly(`${file.path} 的改动（新版本，删除的行在原处标出）`), unifiedMergeView({ original: a, mergeControls: false, gutter: true, collapseUnchanged: COLLAPSE, syntaxHighlightDeletions: false })],
        }),
      });
      viewRef.current = view;
      setChunks(getChunks(view.state)?.chunks.length ?? 0);
      destroy = () => view.destroy();
    }
    return () => {
      viewRef.current = null;
      destroy();
    };
  }, [ready, mode, a, b, oldPath, file.path]);

  const go = (dir: 1 | -1) => {
    const v = viewRef.current;
    if (!v) return;
    (dir === 1 ? goToNextChunk : goToPreviousChunk)({ state: v.state, dispatch: tr => v.dispatch(tr) });
    v.focus();
  };

  const error = oldText.error ?? newText.error;
  return (
    <section className="lt-history-diff" aria-label={`${file.path} 的改动`} data-mode={mode}>
      <header className="lt-history-diff-head">
        <span className="lt-history-diff-path" title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
          {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        </span>
        {textual && <span className="lt-history-churn">{formatChurn(churn.additions, churn.deletions)}</span>}
        {textual && chunks > 0 && (
          <span className="lt-history-diff-nav">
            <IconButton size="xs" label="上一处" icon={<ChevronUp />} onClick={() => go(-1)} />
            <IconButton size="xs" label="下一处" icon={<ChevronDown />} onClick={() => go(1)} />
          </span>
        )}
      </header>
      {!textual && (
        <p className="lt-history-diff-note">
          <FileExclamationPoint aria-hidden="true" />
          {file.binary ? sizeChange(file) : `文件太大，不显示逐行差异 · ${sizeChange(file)}`}
        </p>
      )}
      {textual && error && <p className="lt-history-diff-note" role="alert">{errorText(error, '读取文件失败')}</p>}
      {textual && !error && !ready && <div className="lt-history-diff-loading"><Skeleton lines={6} label="正在载入差异" /></div>}
      {textual && !error && ready && a === b && <p className="lt-history-diff-note">{sameText(file.status)}</p>}
      <div ref={host} className="lt-history-diff-cm" hidden={!ready || a === b} />
    </section>
  );
}
