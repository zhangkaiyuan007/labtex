// The quoted original text above a detached card (DESIGN §2.5 游离: "原文引用块用 4.7 节的 AnchorQuoteCard")
// and in the resolved list. The detached card uses WP2's AnchorQuoteCard (fixed export of the channels
// feature, ARCH §8.4), loaded on demand; until it is there — and in the resolved list — a plain block in
// the DESIGN §2.5 style stands in: muted background, radius 4, padding 4 8, mono 12/16, at most two lines.

import type { AnchorState, CommentThread, TextAnchor } from '@labtex/shared';
import { lazy, Suspense } from 'react';
import type { ChannelsModule } from '../../../app/contracts.ts';
import { lineEndOf } from './text.ts';

const AnchorQuoteCard = lazy(async () => {
  const mod: ChannelsModule = await import('../../channels/index.ts');
  return { default: mod.AnchorQuoteCard };
});

export function PlainQuote({ text }: { text: string }) {
  return <div className="lt-comment-quote" lang="en">{text}</div>;
}

/** The thread's anchor as a TextAnchor (what AnchorQuoteCard renders). */
export function threadAnchor(t: CommentThread): TextAnchor {
  return {
    projectId: t.projectId, fileId: t.fileId, pathHint: t.pathHint, lineHint: t.lineHint, lineEnd: lineEndOf(t.lineHint, t.quotedText),
    from: t.from, to: t.to, quotedText: t.quotedText, section: null, sha: t.snapshotSha,
  };
}

export function ThreadQuote({ thread, state = 'detached' }: { thread: CommentThread; state?: AnchorState }) {
  return (
    <Suspense fallback={<PlainQuote text={thread.quotedText} />}>
      <AnchorQuoteCard anchor={threadAnchor(thread)} state={state} variant="comment" />
    </Suspense>
  );
}
