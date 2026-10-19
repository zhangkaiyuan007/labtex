// The other features' panels the workspace lays out (ARCH §8.2, §8.4), loaded lazily as their own chunks
// (the editor: CodeMirror + lezer; the PDF: pdf.js) and typed against the module contracts of
// app/contracts.ts, so a changed export fails `tsc` here instead of at run time.
//
// The panels are readyLazy (app/lazy.ts), not React.lazy: React.lazy suspends on its first render even with
// its chunk loaded, and the reveal then waits for React's 300 ms fallback throttle (final review "every warm
// load shows the page spinner"). Each module loader keeps what it loaded, so a panel whose module is already
// here (ProjectPage loads the editor module before the panels mount) renders on its first frame; otherwise it
// shows the inline page fallback as ordinary content until the module arrives.

import { createElement, type ComponentType } from 'react';
import type { ChannelsModule, CommentsModule, EditorModule, PdfModule } from '../../../app/contracts.ts';
import { PageFallback } from '../../../app/layout/PageFallback.tsx';
import { readyLazy, type ReadyLazy } from '../../../app/lazy.ts';

/** A module loader that remembers its module (peek) and forgets a failed import, so the next call retries. */
type Loader<M> = (() => Promise<M>) & { peek(): M | null };

function once<M>(load: () => Promise<M>): Loader<M> {
  let pending: Promise<M> | null = null;
  let value: M | null = null;
  const get = () => (pending ??= load().then(
    m => (value = m),
    err => {
      pending = null;
      throw err;
    },
  ));
  return Object.assign(get, { peek: () => value });
}

export const loadEditorModule = once((): Promise<EditorModule> => import('../../editor/index.ts'));
export const loadPdfModule = once((): Promise<PdfModule> => import('../../pdf/index.ts'));
export const loadChannelsModule = once((): Promise<ChannelsModule> => import('../../channels/index.ts'));
export const loadCommentsModule = once((): Promise<CommentsModule> => import('../../comments/index.ts'));

function panel<M, P extends object>(loader: Loader<M>, pick: (m: M) => ComponentType<P>): ReadyLazy<P> {
  return readyLazy(() => loader().then(pick), {
    fallback: createElement(PageFallback, { inline: true }),
    peek: () => {
      const m = loader.peek();
      return m === null ? null : pick(m);
    },
  });
}

export const EditorPane = panel(loadEditorModule, m => m.EditorPane);
export const OutlinePanel = panel(loadEditorModule, m => m.OutlinePanel);
export const PdfPane = panel(loadPdfModule, m => m.PdfPane);
export const ProjectChatPanel = panel(loadChannelsModule, m => m.ProjectChatPanel);
export const ReviewPanel = panel(loadCommentsModule, m => m.ReviewPanel);
