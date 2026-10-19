// The draft card (DESIGN §4.10 草稿): only the box, [取消] (ghost sm) and [批注] (primary sm, disabled while
// empty); it takes focus once it has been positioned (DESIGN §2.5). Sending waits for the editor's changes
// to reach the server (ARCH §8.7: collab.waitForSynced(1000)), then anchors the draft range as it is now
// (the range follows edits made while the comment was being written). The create response has no
// ignoredMentions (#65): who was @-mentioned but not notified is read off the first message's `mentions`.
//
// When the commented text is deleted meanwhile (a co-author rewrites the sentence), the card stays with what
// was typed and says so (`collapsed`): selecting other text and pressing [批注] — the card's, the floating
// one or Ctrl/⌘+Shift+C — puts the comment there; undoing the deletion brings the draft back by itself
// (state.ts mapDraft).

import { SYNC_WAIT_BEFORE_COMPILE_MS } from '@labtex/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type Ref } from 'react';
import { makeAnchor } from '../../../app/anchors.ts';
import { useSession } from '../../../app/stores/session.ts';
import { Button, toast } from '../../../app/ui/index.ts';
import { createThread } from '../data.ts';
import type { ViewBridge } from '../extension/bridge.ts';
import { cancelDraft, focusThread, startDraft } from '../extension/commands.ts';
import { draftField } from '../extension/state.ts';
import { DRAFT_SUBMIT_TESTID } from '../selectors.ts';
import { warnIgnored } from './CommentCard.tsx';
import { ReplyBox } from './ReplyBox.tsx';
import { mentionedUserIds, SendNonce, wait } from './text.ts';

/** The notice of a draft whose text was deleted. */
export const DRAFT_COLLAPSED_TEXT = '要批注的文字已被删除。选中别的文字再点[批注]，或者取消。';

export function DraftCard({ bridge, cardRef, placed, collapsed = false }: {
  bridge: ViewBridge;
  cardRef?: Ref<HTMLDivElement>;
  placed: boolean;
  /** The commented text was deleted while this was being written (draftField). */
  collapsed?: boolean;
}) {
  const qc = useQueryClient();
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const nonce = useRef(new SendNonce());
  const { ctx } = bridge;

  useEffect(() => {
    // Without preventScroll: when the cards above it pushed the draft below the fold, focusing scrolls it in.
    if (placed) input.current?.focus();
  }, [placed]);

  const cancel = () => {
    if (bridge.view) cancelDraft(bridge.view);
    bridge.view?.focus();
  };

  const submit = async () => {
    const view = bridge.view;
    const text = body.trim();
    if (!view || text === '' || busy) return;
    if (view.state.field(draftField)?.collapsed) {
      // The text is gone: the comment goes on what is selected now, as the card says.
      const sel = view.state.selection.main;
      if (sel.empty) {
        toast({ message: '先在正文里选中要批注的文字', id: 'comment-draft' });
        return;
      }
      startDraft(view, sel.from, sel.to);
    }
    setBusy(true);
    try {
      // A file opened from the local copy (WP0.5) anchors against the server's text once that has merged in.
      if (!ctx.file.serverSynced) await Promise.race([ctx.file.whenServerSynced(), wait(SYNC_WAIT_BEFORE_COMPILE_MS)]);
      await ctx.collab.waitForSynced(SYNC_WAIT_BEFORE_COMPILE_MS);
      const range = view.state.field(draftField);
      if (!range) return;   // cancelled meanwhile
      if (range.collapsed) {
        // Deleted while waiting for the sync: the card now says so and keeps the text.
        toast({ message: '要批注的文字刚被删除了，批注没有发出', id: 'comment-draft' });
        return;
      }
      const a = makeAnchor(ctx.file, range.from, range.to, { pathHint: '', section: null });
      const thread = await createThread(qc, ctx.projectId, {
        fileId: ctx.fileId, from: a.from, to: a.to, quotedText: a.quotedText, lineHint: a.lineHint, body: text,
        clientNonce: nonce.current.for(text),
      });
      nonce.current.sent();
      cancelDraft(view);
      focusThread(view, thread.id, { scroll: false });
      const { users, me } = useSession.getState();
      const notified = new Set(thread.messages[0]?.mentions ?? []);
      warnIgnored(mentionedUserIds(text, users.values()).filter(id => id !== me?.id && !notified.has(id)));
    } catch (err) {
      toast({ kind: 'error', message: `批注没有发出：${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={cardRef} className="lt-comment-card" data-variant="draft" data-active="" data-busy={busy || undefined}
      data-collapsed={collapsed || undefined} data-positioned="">
      {collapsed && <p className="lt-comment-draft-lost" role="status">{DRAFT_COLLAPSED_TEXT}</p>}
      <ReplyBox
        ref={input}
        projectId={ctx.projectId}
        value={body}
        onChange={setBody}
        onSubmit={() => void submit()}
        onCancel={cancel}
        placeholder="添加批注…"
        label="批注内容"
        disabled={busy}
      />
      <div className="lt-comment-buttons">
        <Button size="sm" variant="ghost" onClick={cancel}>取消</Button>
        <Button size="sm" variant="primary" disabled={body.trim() === ''} loading={busy} onClick={() => void submit()} data-testid={DRAFT_SUBMIT_TESTID}>
          批注
        </Button>
      </div>
    </div>
  );
}
