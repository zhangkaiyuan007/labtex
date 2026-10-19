// SyncTeX requests (ARCH §6.14, §8.6; #75, #76). Both directions use the build on screen, never the
// latest result: positions only make sense for the PDF the reader is looking at.
//
//   source → PDF: GET …/synctex/code?fileId&line&column → boxes → the viewer flashes them (store.highlight)
//   PDF → source: GET …/synctex/pdf?page&h&v → location → EditorBus.openFile(fileId, { line, flash })

import { HttpError } from '@labtex/shared';
import { api } from '../../app/api.ts';
import type { EditorBus } from '../../app/contracts.ts';
import { toast } from '../../app/ui/index.ts';
import type { PagePoint } from './local-types.ts';
import { projectPdf, usePdfStore } from './store.ts';

/** The build on screen, when it carries SyncTeX data. */
export function synctexBuildId(projectId: number): string | null {
  const p = projectPdf(projectId);
  const build = p.pdfBuild;
  if (!build || build.buildId !== p.shownBuildId || !build.artifacts.includes('output.synctex.gz')) return null;
  return build.buildId;
}

function setSyncing(projectId: number, key: 'toPdf' | 'toCode', on: boolean) {
  const cur = projectPdf(projectId).syncing;
  usePdfStore.getState().patch(projectId, { syncing: { ...cur, [key]: on } });
}

function report(message: string) {
  toast({ id: 'synctex', kind: 'error', message });
}

/** Forward search: highlight where (`fileId`, `line`, `column`) ended up in the PDF on screen. */
export async function syncToPdf(projectId: number, fileId: number, line: number, column: number): Promise<boolean> {
  const buildId = synctexBuildId(projectId);
  if (!buildId) {
    report(projectPdf(projectId).pdfBuild ? '这次编译没有 SyncTeX 数据' : '还没有可以定位的 PDF');
    return false;
  }
  setSyncing(projectId, 'toPdf', true);
  try {
    const { positions } = await api('GET /api/projects/:projectId/builds/:buildId/synctex/code', { projectId, buildId }, {
      fileId,
      line: Math.max(1, Math.round(line)),
      ...(column > 0 ? { column: Math.round(column) } : {}),
    });
    if (positions.length === 0) {
      report('PDF 里没有找到这一行');
      return false;
    }
    usePdfStore.getState().highlight(projectId, positions);
    return true;
  } catch (err) {
    report(err instanceof HttpError && err.code === 'forbidden' ? '你没有这篇论文的编译权限' : 'SyncTeX 定位失败');
    return false;
  } finally {
    setSyncing(projectId, 'toPdf', false);
  }
}

/** Reverse search: open the source at the point of the PDF on screen. */
export async function syncToCode(projectId: number, point: PagePoint, bus: EditorBus | null): Promise<boolean> {
  const buildId = synctexBuildId(projectId);
  if (!buildId || !bus) return false;
  setSyncing(projectId, 'toCode', true);
  try {
    const { location } = await api('GET /api/projects/:projectId/builds/:buildId/synctex/pdf', { projectId, buildId }, {
      page: point.page,
      h: point.h,
      v: point.v,
    });
    if (!location) {
      report('没有找到对应的源码位置');
      return false;
    }
    if (location.fileId === null) {
      report(`源文件 ${location.path} 不在这篇论文里`);
      return false;
    }
    bus.openFile(location.fileId, {
      line: location.line,
      ...(location.column > 0 ? { column: location.column } : {}),
      flash: true,
    });
    return true;
  } catch {
    report('SyncTeX 定位失败');
    return false;
  } finally {
    setSyncing(projectId, 'toCode', false);
  }
}
