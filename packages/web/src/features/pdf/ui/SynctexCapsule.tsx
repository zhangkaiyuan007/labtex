// The SyncTeX capsule (DESIGN §2.4 "PDF 窗格", after Overleaf's pdf-synctex-controls [OL §1.7]): a
// vertical pill by the splitter between editor and PDF, 130 px from the top, with ← (the place at the top
// of the PDF view → source) above → (the editor cursor → PDF). It exists only while the build on screen
// has SyncTeX data and an editor is showing next to the PDF; there is no default shortcut (DESIGN §6.3).
//
// The splitter belongs to WP3's layout, whose panels clip their content, so the capsule is drawn in a
// fixed-position layer, placed just right of the PDF pane's left edge (the splitter's right edge): wholly on
// the PDF side, so it never covers the comment strip (WP8) at the right edge of the editor. While the log
// panel covers the canvas there is no PDF place to sync with, and the capsule would cover the first glyphs
// of the log text: it is not shown then.

import { ArrowLeft, ArrowRight } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { EditorBus } from '../../../app/contracts.ts';
import { T } from '../../../app/testids.ts';
import { IconButton, Portal } from '../../../app/ui/index.ts';
import { usePdfStore, useProjectPdf } from '../store.ts';
import { syncToCode, syncToPdf } from '../synctex.ts';

/** Distance of the capsule from the top of the pane, and of the reverse-search point from the view top. */
const TOP = 130;
const VISUAL_OFFSET = 72;
/** Gap between the splitter and the capsule (--lt-space-1). */
const INSET = 4;

interface Place { left: number; top: number }

/** Whether an editor view is on screen (not merely mounted), so a jump into it can be seen. */
function editorVisible(bus: EditorBus): boolean {
  const cursor = bus.getCursor();
  const view = cursor ? bus.getView(cursor.fileId) : null;
  if (!view) return false;
  const r = view.dom.getBoundingClientRect();
  return view.dom.isConnected && r.width > 0 && r.height > 0;
}

export function SynctexCapsule({ projectId, bus, paneRef }: { projectId: number; bus: EditorBus | null; paneRef: RefObject<HTMLElement | null> }) {
  const available = useProjectPdf(
    projectId,
    p => !!p.pdfBuild && p.pdfBuild.buildId === p.shownBuildId && p.pdfBuild.artifacts.includes('output.synctex.gz'),
  );
  const syncing = useProjectPdf(projectId, p => p.syncing);
  const logOpen = useProjectPdf(projectId, p => p.logOpen);
  const [place, setPlace] = useState<Place | null>(null);
  const [hasCursor, setHasCursor] = useState(false);
  // What the last render shows, so a measurement that changes nothing sets no state: `measure` runs on every
  // cursor report, i.e. on keystrokes, and must not re-render the capsule then (D8).
  const shown = useRef<{ place: Place | null; hasCursor: boolean }>({ place: null, hasCursor: false });

  const measure = useCallback(() => {
    const pane = paneRef.current;
    let next: Place | null = null;
    if (pane && bus && editorVisible(bus)) {
      const r = pane.getBoundingClientRect();
      if (r.width > 0) next = { left: r.left + INSET, top: r.top + TOP };
    }
    const prev = shown.current.place;
    if (prev === next || (prev && next && prev.left === next.left && prev.top === next.top)) return;
    shown.current.place = next;
    setPlace(next);
  }, [paneRef, bus]);
  const noteCursor = useCallback((has: boolean) => {
    if (shown.current.hasCursor === has) return;
    shown.current.hasCursor = has;
    setHasCursor(has);
  }, []);

  useLayoutEffect(() => {
    if (!available) return;
    measure();
    const pane = paneRef.current;
    const ro = new ResizeObserver(measure);
    if (pane) ro.observe(pane);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [available, measure, paneRef]);

  // The editor's cursor appearing or moving to another file can change both buttons.
  useEffect(() => {
    if (!bus || !available) return;
    noteCursor(bus.getCursor() !== null);
    return bus.onCursor(() => {
      noteCursor(true);
      measure();
    });
  }, [bus, available, measure, noteCursor]);

  if (!available || !bus || !place || logOpen) return null;

  const toCode = () => {
    const c = usePdfStore.getState().controller;
    const point = c?.projectId === projectId ? c.api.topPoint(VISUAL_OFFSET) : null;
    if (point) void syncToCode(projectId, point, bus);
  };
  const toPdf = () => {
    const cursor = bus.getCursor();
    if (cursor) void syncToPdf(projectId, cursor.fileId, cursor.line, cursor.column);
  };

  return (
    <Portal>
      <div className="lt-pdf-synctex" style={{ left: place.left, top: place.top }} role="group" aria-label="SyncTeX">
        <IconButton
          size="xs"
          label="跳到 PDF 这里对应的源码"
          icon={<ArrowLeft />}
          tooltipPlacement="right"
          loading={syncing.toCode}
          onClick={toCode}
        />
        <IconButton
          size="xs"
          label="在 PDF 里显示光标所在的位置"
          icon={<ArrowRight />}
          tooltipPlacement="right"
          data-testid={T.synctexForward}
          loading={syncing.toPdf}
          disabled={!hasCursor}
          onClick={toPdf}
        />
      </div>
    </Portal>
  );
}
