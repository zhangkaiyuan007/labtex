// Work that must not delay the frame showing a keystroke runs right after that frame (§11 WP7: keystroke →
// next frame p95 < 32 ms, with three people typing elsewhere in the file).
//
// Every transaction (a local keystroke, or a remote one arriving through Yjs) used to report synchronously
// from CodeMirror's update: presence (`section`, `cursor`), the file awareness caret, the toolbar state and
// the EditorBus cursor listeners of other panels (WP3's file tree, WP2's chat panel, WP9's SyncTeX capsule).
// Those listeners render React components and read layout, inside the task whose frame shows the typed
// character. None of it has to be in that frame, so it is batched into one task after it: a requestAnimation
// Frame callback runs just before the frame is rendered, and the timer it posts runs once the frame has
// been handed to the compositor. A hidden tab renders no frames; a cap timer delivers the work anyway.

/** Upper bound of the wait (no frame comes while the tab is hidden, or in a test environment without one). */
export const AFTER_FRAME_CAP_MS = 100;

export interface AfterFrameTask {
  /** Runs the task after the next frame; calls before it runs are coalesced into one run. */
  schedule(): void;
  /** Runs it now if it is scheduled (and cancels the scheduled run). */
  flush(): void;
  /** Drops a scheduled run. */
  cancel(): void;
  readonly scheduled: boolean;
}

/** Scheduled tasks, for flushAfterFrame() in tests. */
const pending = new Set<AfterFrameTask>();

export function afterFrameTask(run: () => void): AfterFrameTask {
  let raf: number | null = null;
  let post: ReturnType<typeof setTimeout> | null = null;
  let cap: ReturnType<typeof setTimeout> | null = null;

  const clear = () => {
    if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
    if (post !== null) clearTimeout(post);
    if (cap !== null) clearTimeout(cap);
    raf = post = cap = null;
    pending.delete(task);
  };

  const fire = () => {
    if (!task.scheduled) return;
    clear();
    run();
  };

  const task: AfterFrameTask = {
    get scheduled() {
      return cap !== null;
    },
    schedule() {
      if (cap !== null) return;
      pending.add(task);
      cap = setTimeout(fire, AFTER_FRAME_CAP_MS);
      const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
      if (visible && typeof requestAnimationFrame === 'function') {
        raf = requestAnimationFrame(() => {
          raf = null;
          post = setTimeout(fire, 0);
        });
      }
    },
    flush: fire,
    cancel: clear,
  };
  return task;
}

/** Runs every scheduled task now (tests: the state a frame later). */
export function flushAfterFrame(): void {
  for (const task of [...pending]) task.flush();
}
