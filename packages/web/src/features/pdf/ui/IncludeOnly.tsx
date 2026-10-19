// The quick-preview range (DESIGN §2.6; ARCH §8.6): the paper's `includeOnly` list makes the single-pass
// preview compile only the chosen \include chapters (the full build always compiles everything).
//
// - IncludeOnlyBanner: shown to everyone while a range is set — "快速预览只含 ch2、ch3 · 张三设置 · [编全文]";
//   live through `project.settings` events (data.ts patches qk.project).
// - IncludeOnlyDialog: the \include checklist of the main file, for editors and up (settings.compile).

import { BINARY, type ProjectDetail } from '@labtex/shared';
import { Funnel } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { CollabSession } from '../../../app/contracts.ts';
import { T } from '../../../app/testids.ts';
import { Button, Dialog, Spinner } from '../../../app/ui/index.ts';
import { requestCompile } from '../compile/request.ts';
import { patchProject } from './actions.ts';
import { useNameOf } from './hooks.ts';

/** The arguments of every `\include{…}` in a LaTeX source, in order, without duplicates; comments skipped. */
export function parseIncludes(source: string): string[] {
  const out: string[] = [];
  for (const raw of source.split('\n')) {
    const line = raw.replace(/(?<!\\)%.*$/, '');
    for (const m of line.matchAll(/\\include\s*\{([^{}]*)\}/g)) {
      const name = m[1]!.trim();
      if (name && !out.includes(name)) out.push(name);
    }
  }
  return out;
}

export function IncludeOnlyBanner({ projectId, project, collab }: { projectId: number; project: ProjectDetail; collab: CollabSession | null }) {
  const nameOf = useNameOf();
  const list = project.settings.includeOnly;
  if (!list || list.length === 0) return null;
  const by = project.settings.includeOnlyBy;
  return (
    <div className="lt-pdf-includeonly" data-testid={T.includeOnlyBanner} role="note">
      <Funnel size={14} aria-hidden className="lt-pdf-includeonly-icon" />
      <span className="lt-pdf-includeonly-text">
        快速预览只含 {list.join('、')}
        {by !== null ? ` · ${nameOf(by)}设置` : ''}
      </span>
      <Button variant="ghost" size="sm" onClick={() => void requestCompile(projectId, collab, { mode: 'full' })}>
        编全文
      </Button>
    </div>
  );
}

type Source = { status: 'loading' } | { status: 'ready'; includes: string[] } | { status: 'error' };

/** Reads the main file: from the live document when the workspace has a session, else the raw file. */
async function readMainFile(project: ProjectDetail, collab: CollabSession | null): Promise<string> {
  const fileId = project.settings.mainFileId;
  if (fileId === null) throw new Error('no main file');
  if (collab) {
    const handle = await collab.openFile(fileId);
    try {
      return handle.text.toString();
    } finally {
      handle.release();
    }
  }
  const res = await fetch(BINARY.fileRaw(fileId), { credentials: 'same-origin' });
  if (!res.ok) throw new Error(String(res.status));
  return res.text();
}

export function IncludeOnlyDialog({
  project, collab, canEdit, onClose,
}: { project: ProjectDetail; collab: CollabSession | null; canEdit: boolean; onClose: () => void }) {
  const [source, setSource] = useState<Source>({ status: 'loading' });
  const current = project.settings.includeOnly;
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set(current ?? []));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    readMainFile(project, collab).then(
      text => !cancelled && setSource({ status: 'ready', includes: parseIncludes(text) }),
      () => !cancelled && setSource({ status: 'error' }),
    );
    return () => {
      cancelled = true;
    };
    // The main file is read once per opening of the dialog (the dialog remounts each time).
  }, []);

  // Chapters still selected but no longer \include'd stay listed, so saving does not drop them silently.
  const names = useMemo(() => {
    const parsed = source.status === 'ready' ? source.includes : [];
    return [...parsed, ...(current ?? []).filter(n => !parsed.includes(n))];
  }, [source, current]);

  const toggle = (name: string) =>
    setChecked(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  const save = async () => {
    setSaving(true);
    const chosen = names.filter(n => checked.has(n));
    const ok = await patchProject(project.id, { includeOnly: chosen.length ? chosen : null });
    setSaving(false);
    if (ok) onClose();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="快速预览只编这些章节"
      size="sm"
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" onClick={() => void save()} loading={saving} disabled={!canEdit || source.status !== 'ready'}>
            保存
          </Button>
        </>
      }
    >
      <p className="lt-pdf-includeonly-help">
        预览时只编勾选的 <code>\include</code> 文件，其他章节保留上次的页码和交叉引用；完整编译不受影响。所有协作者看到的预览都是这个范围。
      </p>
      {!canEdit && <p className="lt-pdf-includeonly-note">需要编辑者及以上权限才能修改。</p>}
      {source.status === 'loading' && (
        <div className="lt-pdf-includeonly-loading">
          <Spinner size={16} label="正在读取主文件" />
        </div>
      )}
      {source.status === 'error' && <p className="lt-pdf-includeonly-note">读不到主文件，没法列出章节。</p>}
      {source.status === 'ready' && names.length === 0 && (
        <p className="lt-pdf-includeonly-note">
          主文件里没有 <code>\include{'{…}'}</code>。快速预览范围只对用 <code>\include</code> 引入的章节起作用。
        </p>
      )}
      {names.length > 0 && (
        <ul className="lt-pdf-includeonly-list" aria-label="章节">
          {names.map(n => (
            <li key={n}>
              <label className="lt-pdf-includeonly-row">
                <input type="checkbox" checked={checked.has(n)} disabled={!canEdit} onChange={() => toggle(n)} />
                <span className="lt-mono" lang="en">{n}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
