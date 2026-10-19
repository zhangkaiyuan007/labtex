// The log panel (DESIGN §2.6 "日志面板", after Overleaf's pdf-logs-viewer [OL §2.1]): over the PDF canvas,
// below the toolbar. Tabs 全部 / 错误 / 警告 / 排版 with counts; then, top to bottom: labtex's own hints
// (info entries from source 'labtex'), problems of the whole build (timeout, killed, out of memory, output
// too large, the PDF failing to load), invalid input, the log entries (at most 100 rendered), the raw log
// (全部 only); at the bottom [清除缓存] and [下载输出文件 ▾] with the files this build actually has.
//
// A log entry's ⌖ opens the file at that line through the EditorBus (ARCH §8.6: bus.openFile(fileId,
// { line, flash: true })); the editor's lint markers come from the same log (editor/lint.ts).

import type { ArtifactName, BuildView, ProjectDetail } from '@labtex/shared';
import { BINARY } from '@labtex/shared';
import { ChevronDown } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { EditorBus } from '../../../app/contracts.ts';
import { Button, Menu, Spinner, tabPanelProps, Tabs, type MenuEntry } from '../../../app/ui/index.ts';
import { clearCache } from '../compile/request.ts';
import { LogCard, LogEntryCard, RawText } from './LogEntry.tsx';
import { ensureLog, ensureRawLog, useLogStore } from './log-data.ts';
import { annotateEntries, type AnnotatedEntry } from './rules.ts';

export type LogTab = 'all' | 'error' | 'warning' | 'typesetting';

/** Entries rendered at most (Overleaf's LOG_PREVIEW_LIMIT). */
export const LOG_RENDER_LIMIT = 100;

/** Download names of the build files (the server stores them as output.*). */
const ARTIFACT_LABELS: Record<Exclude<ArtifactName, 'log.json'>, string> = {
  'output.pdf': 'PDF',
  'output.log': '编译日志（.log）',
  'output.synctex.gz': 'SyncTeX（.synctex.gz）',
  'output.blg': 'BibTeX 日志（.blg）',
  'output.aux': '辅助文件（.aux）',
  'output.bbl': '参考文献（.bbl）',
};

/** Problems of the build as a whole (DESIGN §2.6 item 2), from BuildView; null when there is none. */
export function buildProblem(build: BuildView, project: ProjectDetail | undefined): string | null {
  const seconds = Math.round(build.timeoutMs / 1000);
  switch (build.outcome) {
    case 'timeout': {
      const own = build.stage === 'full' && project?.settings.compileTimeoutMs != null;
      return `编译超过 ${seconds} 秒被终止（${own ? '论文设置' : '管理员设置'}）`;
    }
    case 'failed':
      switch (build.outcomeReason) {
        case 'oom':
          return '编译用的内存超过了上限，被终止了（管理员设置）';
        case 'killed':
          return '编译进程被终止了';
        case 'output_too_large':
          return '编译产物超过了大小上限，PDF 没有保存（管理员设置）';
        case 'sandbox':
          return '编译沙箱出错，这次编译没有完成';
        case 'blob_missing':
          return '缺少输入文件，这次编译没有完成，请重新编译';
        case 'bad_path':
          return null;   // shown as an input problem below
        case 'internal':
          return '编译服务出错，这次编译没有完成';
        default:
          return build.errors === 0 ? '编译失败，没有生成 PDF' : null;
      }
    case 'internal':
      return build.outcomeReason === 'worker_down' ? '编译服务不在线，这次编译没有完成' : '编译服务出错，这次编译没有完成';
    case 'cancelled':
      return build.outcomeReason === 'preempted' ? '这次编译让位给了更急的编译，稍后会重新编译' : '编译被停止了';
    default:
      return null;
  }
}

function inputProblem(build: BuildView): string | null {
  return build.outcome === 'failed' && build.outcomeReason === 'bad_path' ? '论文里有不合法的文件名或路径，编译没有开始' : null;
}

function download(url: string, filename: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
}

export interface LogsPaneProps {
  projectId: number;
  build: BuildView | null;
  project: ProjectDetail | undefined;
  bus: EditorBus | null;
  /** The PDF of the build on screen failed to load. */
  pdfError: string | null;
  onRetryPdf(): void;
  canClearCache: boolean;
}

export function LogsPane({ projectId, build, project, bus, pdfError, onRetryPdf, canClearCache }: LogsPaneProps) {
  const [tab, setTab] = useState<LogTab>('all');
  const loadable = useLogStore(s => (build ? s.logs[build.buildId] : undefined));
  const hasLog = !!build?.artifacts.includes('log.json');

  // The panel is open: this build's log is wanted even without errors or warnings.
  useEffect(() => {
    if (build && hasLog) ensureLog(build);
  }, [build, hasLog]);

  const log = loadable?.status === 'ready' ? loadable.value : null;
  const annotated = useMemo(() => (log ? annotateEntries(log.entries) : []), [log]);
  const labtexInfo = annotated.filter(a => a.entry.level === 'info' && a.entry.source === 'labtex');
  const listed = annotated.filter(a => a.entry.level !== 'info' && (tab === 'all' || a.entry.level === tab));
  const shown = listed.slice(0, LOG_RENDER_LIMIT);

  const counts = {
    error: log?.errors ?? build?.errors ?? 0,
    warning: log?.warnings ?? build?.warnings ?? 0,
    typesetting: log?.typesetting ?? 0,
  };
  const files = new Set(project?.files.map(f => f.id) ?? []);
  const canJump = (a: AnnotatedEntry) => !!bus && a.entry.fileId !== null && a.entry.line !== null && files.has(a.entry.fileId);
  const jump = (a: AnnotatedEntry) => bus?.openFile(a.entry.fileId!, { line: a.entry.line!, flash: true });

  const problem = build ? buildProblem(build, project) : null;
  const invalid = build ? inputProblem(build) : null;
  const downloads: MenuEntry[] = (build?.artifacts ?? [])
    .filter((n): n is Exclude<ArtifactName, 'log.json'> => n !== 'log.json')
    .map(name => ({
      id: name,
      label: ARTIFACT_LABELS[name],
      onSelect: () => build && download(BINARY.artifact(projectId, build.buildId, name), name),
    }));

  const idBase = `lt-pdf-logs-${projectId}`;
  const countBadge = (n: number, kind: 'error' | 'warning' | 'typesetting') =>
    n > 0 ? <span className="lt-pdf-count" data-kind={kind}>{n > 99 ? '99+' : n}</span> : undefined;

  return (
    <div className="lt-pdf-logs" role="region" aria-label="编译日志">
      <Tabs
        idBase={idBase}
        label="日志分类"
        value={tab}
        onChange={setTab}
        className="lt-pdf-logs-tabs"
        items={[
          { value: 'all', label: '全部' },
          { value: 'error', label: '错误', badge: countBadge(counts.error, 'error') },
          { value: 'warning', label: '警告', badge: countBadge(counts.warning, 'warning') },
          { value: 'typesetting', label: '排版', badge: countBadge(counts.typesetting, 'typesetting') },
        ]}
      />
      <div className="lt-pdf-logs-body" {...tabPanelProps(idBase, tab)}>
        {tab === 'all' &&
          labtexInfo.map(a => <LogCard key={`info-${a.index}`} level="info" title={a.entry.message} />)}
        {pdfError && (
          <LogCard
            level="error"
            title="PDF 加载失败"
            location={pdfError}
            actions={<Button size="sm" variant="ghost" onClick={onRetryPdf}>重试</Button>}
          />
        )}
        {problem && <LogCard level="error" title={problem} />}
        {invalid && <LogCard level="error" title={invalid} />}
        {!build && <p className="lt-pdf-log-note">还没有编译过这篇论文。</p>}
        {build && !hasLog && !problem && <p className="lt-pdf-log-note">这次编译没有留下日志。</p>}
        {build && hasLog && (!loadable || loadable.status === 'loading') && (
          <div className="lt-pdf-log-loading">
            <Spinner size={16} label="正在加载日志" />
          </div>
        )}
        {loadable?.status === 'error' && (
          <p className="lt-pdf-log-note">
            {loadable.message}
            <Button size="sm" variant="ghost" onClick={() => build && ensureLog(build)}>重试</Button>
          </p>
        )}
        {log?.truncated && <p className="lt-pdf-log-note">日志超过 4 MB，只解析了前面的部分。</p>}
        {listed.length > LOG_RENDER_LIMIT && (
          <p className="lt-pdf-log-note">
            显示了 {LOG_RENDER_LIMIT} / {listed.length} 条
          </p>
        )}
        {log && listed.length === 0 && (
          <p className="lt-pdf-log-note">{tab === 'all' ? '没有错误和警告。' : '这一类没有条目。'}</p>
        )}
        {build &&
          shown.map((a, i) => (
            <LogEntryCard
              key={`${build.buildId}:${a.index}`}
              item={a}
              build={build}
              defaultOpen={i === 0}
              canJump={canJump(a)}
              onJump={() => jump(a)}
            />
          ))}
        {tab === 'all' && build?.artifacts.includes('output.log') && <RawLogCard build={build} />}
      </div>
      <div className="lt-pdf-logs-footer">
        <Button size="sm" disabled={!canClearCache} onClick={() => void clearCache(projectId)}>
          清除缓存
        </Button>
        <Menu items={downloads} placement="top-end" label="下载输出文件">
          <Button size="sm" disabled={downloads.length === 0} aria-haspopup="menu">
            下载输出文件
            <ChevronDown size={14} aria-hidden />
          </Button>
        </Menu>
      </div>
    </div>
  );
}

function RawLogCard({ build }: { build: BuildView }) {
  const raw = useLogStore(s => s.raw[build.buildId]);
  return (
    <LogCard level="raw" title="原始日志" onOpen={() => ensureRawLog(build)}>
      {raw?.status === 'ready' ? (
        <RawText text={raw.value} />
      ) : raw?.status === 'error' ? (
        <p className="lt-pdf-log-note">{raw.message}</p>
      ) : (
        <div className="lt-pdf-log-loading">
          <Spinner size={12} label="正在加载原始日志" />
        </div>
      )}
    </LogCard>
  );
}
