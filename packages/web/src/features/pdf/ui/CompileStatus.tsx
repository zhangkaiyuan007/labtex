// The status text right of the compile button (DESIGN §2.6 table, §4.12 "状态文字"): 12/16 --lt-text-3,
// at most 220 wide, ellipsed; failures in --lt-danger and clickable (they open the log). A hover shows
// engine · stage · duration · trigger · pages. "已过期" marks a compile in progress that the document has
// already moved past. Screen readers hear only final results ("编译完成" / "编译失败，3 个错误"), through a
// hidden polite live region, never the intermediate states.

import { useEffect, useRef, useState } from 'react';
import { T } from '../../../app/testids.ts';
import { Spinner, Tooltip } from '../../../app/ui/index.ts';
import { announcement } from '../compile/ui-state.ts';
import { usePdfStore } from '../store.ts';
import { useCompileSnapshot } from './hooks.ts';
import { useCompileUi } from './useCompileUi.ts';

export function CompileStatus({ projectId }: { projectId: number }) {
  const ui = useCompileUi(projectId);
  const build = useCompileSnapshot(projectId)?.build ?? null;
  const [spoken, setSpoken] = useState('');
  const wasBusy = useRef(false);
  const busy = ui.progress;

  // Announce the result once a compile this tab watched has finished.
  useEffect(() => {
    if (wasBusy.current && !busy && build) setSpoken(announcement(build));
    wasBusy.current = busy;
  }, [busy, build]);

  const text = (
    <span className="lt-pdf-status-text">
      {ui.status.spinner && <Spinner size={12} decorative />}
      <span className="lt-pdf-status-label">{ui.status.text}</span>
      {ui.stale && <span className="lt-pdf-stale">已过期</span>}
    </span>
  );
  const inner = ui.status.opensLog ? (
    <button type="button" className="lt-pdf-status-link" onClick={() => usePdfStore.getState().patch(projectId, { logOpen: true })}>
      {text}
    </button>
  ) : (
    text
  );

  return (
    <div className="lt-pdf-status" data-testid={T.compileStatus} data-tone={ui.status.tone} data-phase={ui.phase}>
      {ui.tooltip ? (
        <Tooltip content={ui.tooltip} placement="bottom">
          {ui.status.opensLog ? inner : <span className="lt-pdf-status-hover" tabIndex={0}>{inner}</span>}
        </Tooltip>
      ) : (
        inner
      )}
      <span className="lt-visually-hidden" role="status" aria-live="polite">
        {spoken}
      </span>
    </div>
  );
}
