// CompileButton (DESIGN §4.12, §2.6; ARCH §8.6): a 28-high split pill — the main part compiles (preview,
// then the full build), ▾ opens the compile menu. Its looks follow compile/ui-state.ts: spinner while
// compiling, clock while queued, stripes while changes wait with nothing scheduled, disabled while the
// compile service is offline. Busy states do not lower the opacity (white on a faded accent is ~2.4:1);
// they say so with the icon and aria-busy.

import type { ProjectDetail } from '@labtex/shared';
import { ChevronDown, Clock, Play } from 'lucide-react';
import { lazy, Suspense, useContext, useState } from 'react';
import type { CollabSession, ProjectsModule } from '../../../app/contracts.ts';
import { CollabSessionContext } from '../../../app/contexts.ts';
import { useSession } from '../../../app/stores/session.ts';
import { T } from '../../../app/testids.ts';
import { Menu, Spinner, Tooltip, type MenuEntry } from '../../../app/ui/index.ts';
import { clearCacheAndCompile, requestCompile, stopCompile } from '../compile/request.ts';
import { patchProject, setAutoCompileTrigger } from './actions.ts';
import { useCan, useProjectDetail } from './hooks.ts';
import { IncludeOnlyDialog } from './IncludeOnly.tsx';
import { useCompileUi } from './useCompileUi.ts';
import './pdf.css';

/**
 * The last segment of a project path. Not shared/paths.ts basename: that module would be loaded for this one
 * line only, 0.7 KB of the PDF chunk's budget (ARCH §11 WP10, D1).
 */
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

// WP3's dialog for the menu footer (ARCH §8.4: ProjectSettingsDialog is exported for exactly this).
const ProjectSettingsDialog = lazy(async () => {
  const m: ProjectsModule = await import('../../projects/index.ts');
  return { default: m.ProjectSettingsDialog };
});

export function CompileButton({ projectId }: { projectId: number }) {
  const collab = useContext(CollabSessionContext);
  const project = useProjectDetail(projectId);
  return <CompileButtonView projectId={projectId} project={project} collab={collab} />;
}

export function CompileButtonView({
  projectId, project, collab,
}: { projectId: number; project: ProjectDetail | undefined; collab: CollabSession | null }) {
  const ui = useCompileUi(projectId);
  // Until the project is loaded the button stays usable; the server checks compile.run anyway.
  const canRun = useCan(project, 'compile.run') || !project;
  const canStop = useCan(project, 'compile.stop');
  const canSettings = useCan(project, 'settings.compile');
  const autoTrigger = useSession(s => s.me?.editorPrefs.autoCompileTrigger ?? true);
  const autoIdleMs = useSession(s => s.publicSettings?.compile.autoIdleMs ?? 2500);
  const [dialog, setDialog] = useState<'include' | 'settings' | null>(null);

  const offline = ui.disabled;
  const running = ui.phase === 'queued' || ui.phase === 'running-fast' || ui.phase === 'running-full';
  const compile = (mode: 'chain' | 'fast', force = false) => void requestCompile(projectId, collab, { mode, force });
  const settings = project?.settings;
  const mainPath = project?.files.find(f => f.id === settings?.mainFileId)?.path ?? null;

  const items: MenuEntry[] = [
    { type: 'label', label: '自动编译' },
    {
      id: 'auto',
      label: `本论文开启自动编译（空闲 ${Math.round(autoIdleMs / 100) / 10} 秒）`,
      checked: settings?.autoCompile ?? false,
      disabled: !canSettings,
      onSelect: () => void patchProject(projectId, { autoCompile: !settings?.autoCompile }),
    },
    { id: 'no-trigger', label: '我不触发自动编译', checked: !autoTrigger, onSelect: () => void setAutoCompileTrigger(!autoTrigger) },
    { type: 'separator' },
    { type: 'label', label: '编译范围' },
    {
      id: 'scope-all',
      label: '全文',
      checked: !settings?.includeOnly,
      disabled: !canSettings || !settings?.includeOnly,
      onSelect: () => void patchProject(projectId, { includeOnly: null }),
    },
    {
      id: 'scope-pick',
      label: '快速预览范围…',
      checked: !!settings?.includeOnly,
      disabled: !project,
      onSelect: () => setDialog('include'),
    },
    { type: 'separator' },
    { id: 'fast', label: '单遍预览', shortcut: 'Shift+Mod+Enter', disabled: !canRun || offline, onSelect: () => compile('fast') },
    { id: 'force', label: '强制重新编译', disabled: !canRun || offline, onSelect: () => compile('chain', true) },
    { id: 'stop', label: '停止编译', disabled: !canStop || !running, onSelect: () => void stopCompile(projectId) },
    {
      id: 'clear',
      label: '清除缓存后重新编译',
      disabled: !canStop || offline,
      onSelect: () => void clearCacheAndCompile(projectId, collab),
    },
    { type: 'separator' },
    {
      id: 'settings',
      label: (
        <span className="lt-pdf-menu-footer">
          {settings?.compiler ?? '—'} · {mainPath ? fileName(mainPath) : '未设主文件'} · 论文设置…
        </span>
      ),
      disabled: !project,
      onSelect: () => setDialog('settings'),
    },
  ];

  const icon =
    ui.icon === 'spinner' ? <Spinner size={14} decorative /> : ui.icon === 'clock' ? <Clock size={14} aria-hidden /> : <Play size={14} aria-hidden />;

  return (
    <div className="lt-pdf-compile" data-striped={ui.striped || undefined} data-disabled={offline || undefined}>
      <Tooltip content={ui.label === '重新编译' ? '重新编译' : ui.label} shortcut="Mod+Enter" describe={false}>
        <button
          type="button"
          className="lt-pdf-compile-main"
          data-testid={T.compile}
          data-phase={ui.phase}
          disabled={offline || !canRun}
          aria-busy={ui.busy || undefined}
          aria-disabled={ui.busy || undefined}
          onClick={e => {
            if (ui.busy) {
              e.preventDefault();
              return;
            }
            compile('chain');
          }}
        >
          <span className="lt-pdf-compile-icon">{icon}</span>
          <span>{ui.label}</span>
        </button>
      </Tooltip>
      <Menu items={items} width={280} placement="bottom-start" label="编译选项">
        <button type="button" className="lt-pdf-compile-caret" data-testid={T.compileMenu} aria-label="编译选项">
          <ChevronDown size={14} aria-hidden />
        </button>
      </Menu>
      {dialog === 'include' && project && (
        <IncludeOnlyDialog project={project} collab={collab} canEdit={canSettings} onClose={() => setDialog(null)} />
      )}
      {dialog === 'settings' && (
        <Suspense fallback={null}>
          <ProjectSettingsDialog projectId={projectId} onClose={() => setDialog(null)} />
        </Suspense>
      )}
    </div>
  );
}
