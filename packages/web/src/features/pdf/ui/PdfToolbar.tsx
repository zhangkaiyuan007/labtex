// PdfToolbar (DESIGN §4.14): 36 high, --lt-bg-sidebar, two groups with 4 px gaps. Left: the compile
// button, the log button (badge = errors + warnings, red with errors, yellow with warnings only; reads
// "返回 PDF" while the log is open), download PDF, items other features add to the 'pdf-toolbar-left'
// slot (ARCH §8.4), the status text. Right: page and zoom controls, dark PDF. Under 420 px the status
// text is hidden (its tooltip stays on the button), under 448 px page and zoom fold into ⋯, under 272 px
// download PDF goes too (pdf.css: the thresholds are the controls' widths, so the groups never overlap).

import type { BuildView, ProjectDetail } from '@labtex/shared';
import { Download, FileText } from 'lucide-react';
import type { CollabSession } from '../../../app/contracts.ts';
import { useToolbarItems } from '../../../app/registry.ts';
import { Badge, IconButton } from '../../../app/ui/index.ts';
import { pdfUrl } from '../compile/data.ts';
import { usePdfStore, useProjectPdf } from '../store.ts';
import { CompileButtonView } from './CompileButton.tsx';
import { CompileStatus } from './CompileStatus.tsx';
import { ViewerControls } from './ViewerControls.tsx';

function LogsButton({ projectId, build }: { projectId: number; build: BuildView | null }) {
  const open = useProjectPdf(projectId, p => p.logOpen);
  const toggle = () => usePdfStore.getState().patch(projectId, { logOpen: !open });
  if (open) {
    return (
      <IconButton size="sm" label="返回 PDF" icon={<FileText />} onClick={toggle}>
        返回 PDF
      </IconButton>
    );
  }
  const errors = build?.errors ?? 0;
  const warnings = build?.warnings ?? 0;
  const total = errors + warnings;
  const label = total ? `日志和输出文件（${errors} 个错误，${warnings} 个警告）` : '日志和输出文件';
  return (
    <IconButton
      size="sm"
      label={label}
      icon={<FileText />}
      onClick={toggle}
      badge={total ? <Badge count={total} variant={errors ? 'error' : 'default'} className={errors ? undefined : 'lt-pdf-badge-warning'} /> : undefined}
    />
  );
}

function DownloadButton({ projectId, project }: { projectId: number; project: ProjectDetail | undefined }) {
  const build = useProjectPdf(projectId, p => (p.pdfBuild?.buildId === p.shownBuildId ? p.pdfBuild : null));
  const download = () => {
    if (!build) return;
    const a = document.createElement('a');
    a.href = pdfUrl(build);
    a.download = `${project?.name ?? 'output'}.pdf`;
    document.body.append(a);
    a.click();
    a.remove();
  };
  return <IconButton size="sm" className="lt-pdf-download" label="下载 PDF" icon={<Download />} disabled={!build} onClick={download} />;
}

export function PdfToolbar({
  projectId, project, collab, build,
}: { projectId: number; project: ProjectDetail | undefined; collab: CollabSession | null; build: BuildView | null }) {
  const slotItems = useToolbarItems('pdf-toolbar-left');
  return (
    <div className="lt-pdf-toolbar" role="toolbar" aria-label="PDF 工具栏">
      <div className="lt-pdf-toolbar-group" data-side="left">
        <CompileButtonView projectId={projectId} project={project} collab={collab} />
        <LogsButton projectId={projectId} build={build} />
        <DownloadButton projectId={projectId} project={project} />
        {slotItems.map(({ id, component: C }) => (
          <C key={id} projectId={projectId} />
        ))}
        <CompileStatus projectId={projectId} />
      </div>
      <ViewerControls projectId={projectId} />
    </div>
  );
}
