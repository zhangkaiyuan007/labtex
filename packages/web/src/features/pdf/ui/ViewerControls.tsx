// The right group of the PDF toolbar (DESIGN §4.14, after Overleaf's pdf-viewer-controls-toolbar
// [OL §1.6]): page field 40×24 "/ 14", zoom out / in, the zoom menu (64 wide: a custom 10–999 % field,
// 放大, 缩小, 适应宽度, 适应高度, 50 … 400 %), the dark-PDF toggle. Below 448 px the page and zoom controls
// fold into a ⋯ menu (CSS container query in pdf.css). The controls talk to the mounted viewer through
// its controller in the store; the viewer lives in another chunk.

import { ChevronDown, Ellipsis, Minus, Moon, Plus } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { IconButton, Menu, Popover, type MenuEntry } from '../../../app/ui/index.ts';
import type { PdfViewerController } from '../local-types.ts';
import { usePdfStore, useProjectPdf } from '../store.ts';

const PRESETS: readonly { value: string; label: string }[] = [
  { value: '0.5', label: '50%' },
  { value: '0.75', label: '75%' },
  { value: '1', label: '100%' },
  { value: '1.5', label: '150%' },
  { value: '2', label: '200%' },
  { value: '4', label: '400%' },
];

/** A percentage the user typed, as a PDF.js scale value; null when outside 10–999 %. */
export function parseZoomPercent(input: string): string | null {
  const n = Number(input.trim().replace(/%$/, ''));
  if (!Number.isFinite(n) || n < 10 || n > 999) return null;
  return String(n / 100);
}

function useController(projectId: number): PdfViewerController | null {
  return usePdfStore(s => (s.controller?.projectId === projectId ? s.controller.api : null));
}

function PageField({ projectId }: { projectId: number }) {
  const { page, pages } = useProjectPdf(projectId, p => p.viewer);
  const c = useController(projectId);
  const [draft, setDraft] = useState(page ? String(page) : '');
  useEffect(() => setDraft(page ? String(page) : ''), [page]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = Number(draft);
    if (Number.isInteger(n) && pages && n >= 1 && n <= pages) c?.goToPage(n);
    else setDraft(page ? String(page) : '');
  };
  return (
    <form className="lt-pdf-page" onSubmit={submit}>
      <input
        className="lt-pdf-page-input lt-tabular"
        inputMode="numeric"
        aria-label="页码"
        value={draft}
        disabled={!c || !pages}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => setDraft(page ? String(page) : '')}
        onFocus={e => e.currentTarget.select()}
      />
      <span className="lt-pdf-page-total lt-tabular">/ {pages ?? '–'}</span>
    </form>
  );
}

function ZoomMenu({ projectId }: { projectId: number }) {
  const c = useController(projectId);
  const scale = useProjectPdf(projectId, p => p.viewer.scale);
  const [custom, setCustom] = useState('');
  const [invalid, setInvalid] = useState(false);
  const percent = scale ? `${Math.round(scale * 100)}%` : '—';
  const choose = (close: () => void, f: () => void) => {
    f();
    close();
  };
  return (
    <Popover
      label="缩放"
      width={180}
      placement="bottom-end"
      content={close => (
        <div className="lt-pdf-zoom">
          <form
            onSubmit={e => {
              e.preventDefault();
              const v = parseZoomPercent(custom);
              setInvalid(v === null);
              if (v !== null && c) choose(close, () => c.setScale(v));
            }}
          >
            <input
              className="lt-pdf-zoom-input"
              inputMode="decimal"
              aria-label="自定义缩放（10% 到 999%）"
              aria-invalid={invalid || undefined}
              placeholder="自定义 %"
              value={custom}
              onChange={e => setCustom(e.target.value)}
            />
          </form>
          <div className="lt-pdf-zoom-list" role="group" aria-label="缩放选项">
            <button type="button" onClick={() => c && choose(close, c.zoomIn)}>放大</button>
            <button type="button" onClick={() => c && choose(close, c.zoomOut)}>缩小</button>
            <hr />
            <button type="button" onClick={() => c && choose(close, () => c.setScale('page-width'))}>适应宽度</button>
            <button type="button" onClick={() => c && choose(close, () => c.setScale('page-height'))}>适应高度</button>
            <hr />
            {PRESETS.map(p => (
              <button key={p.value} type="button" onClick={() => c && choose(close, () => c.setScale(p.value))}>
                {p.label}
              </button>
            ))}
          </div>
        </div>
      )}
    >
      <button type="button" className="lt-pdf-zoom-trigger lt-tabular" aria-label={`缩放 ${percent}`} disabled={!c}>
        <span>{percent}</span>
        <ChevronDown size={12} aria-hidden />
      </button>
    </Popover>
  );
}

export function ViewerControls({ projectId }: { projectId: number }) {
  const c = useController(projectId);
  const dark = usePdfStore(s => s.dark);
  const { page, pages } = useProjectPdf(projectId, p => p.viewer);
  const overflow: MenuEntry[] = [
    { type: 'label', label: page && pages ? `第 ${page} / ${pages} 页` : '页码' },
    { id: 'prev', label: '上一页', disabled: !c || !page || page <= 1, onSelect: () => c && page && c.goToPage(page - 1) },
    { id: 'next', label: '下一页', disabled: !c || !page || !pages || page >= pages, onSelect: () => c && page && c.goToPage(page + 1) },
    { type: 'separator' },
    { id: 'in', label: '放大', shortcut: 'Mod+=', disabled: !c, onSelect: () => c?.zoomIn() },
    { id: 'out', label: '缩小', shortcut: 'Mod+-', disabled: !c, onSelect: () => c?.zoomOut() },
    { id: 'width', label: '适应宽度', shortcut: 'Mod+0', disabled: !c, onSelect: () => c?.setScale('page-width') },
    { id: 'height', label: '适应高度', shortcut: 'Mod+9', disabled: !c, onSelect: () => c?.setScale('page-height') },
  ];
  return (
    <div className="lt-pdf-toolbar-group" data-side="right">
      <div className="lt-pdf-viewctl">
        <PageField projectId={projectId} />
        <IconButton size="sm" label="缩小" shortcut="Mod+-" icon={<Minus />} disabled={!c} onClick={() => c?.zoomOut()} />
        <IconButton size="sm" label="放大" shortcut="Mod+=" icon={<Plus />} disabled={!c} onClick={() => c?.zoomIn()} />
        <ZoomMenu projectId={projectId} />
      </div>
      <Menu items={overflow} placement="bottom-end" label="页码与缩放">
        <IconButton size="sm" label="页码与缩放" icon={<Ellipsis />} className="lt-pdf-more" />
      </Menu>
      <IconButton
        size="sm"
        label="暗色 PDF"
        icon={<Moon />}
        pressed={dark}
        onClick={() => usePdfStore.getState().setDark(!dark)}
      />
    </div>
  );
}
