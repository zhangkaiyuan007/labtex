// Builders for the PDF feature's tests: BuildView / CompileJobView / CompileStateView with sensible
// defaults, the compile snapshot qk.compile holds, and a page viewport that does exactly what PDF.js's
// PageViewport does. Imported by *.test.ts(x) files only.

import type { BuildView, CompileJobView, CompileStateView, EditorPrefs, ProjectDetail } from '@labtex/shared';
import { Util } from 'pdfjs-dist';
import { useSession } from '../../app/stores/session.ts';
import { me, publicSettings, userSummary } from '../../app/testing/fixtures.ts';
import type { ViewportLike } from './viewer/highlight.ts';
import type { CompileSnapshot } from './local-types.ts';

export const PROJECT_ID = 7;

let buildSeq = 0;

/** A build id in the server's format (ARCH §6.12: base36 time, '-', 4 base36 characters). */
export function buildId(n = ++buildSeq): string {
  return `${(1_760_000_000_000 + n).toString(36)}-${n.toString(36).padStart(4, '0')}`;
}

export function build(over: Partial<BuildView> = {}): BuildView {
  return {
    buildId: buildId(),
    projectId: PROJECT_ID,
    stage: 'full',
    trigger: 'manual',
    requestedBy: [2],
    outcome: 'ok',
    outcomeReason: null,
    hasPdf: true,
    errors: 0,
    warnings: 0,
    pageCount: 14,
    timeoutMs: 180_000,
    engineImpl: 'fake-1',
    compiler: 'pdflatex',
    mainPath: 'main.tex',
    formatState: 'used',
    memoize: false,
    coldStart: false,
    cacheKey: 'k',
    cacheHit: false,
    queuedMs: 10,
    durationMs: 4800,
    finishedAt: 1_000_000,
    snapshotAt: 995_000,
    pdfSize: 300_000,
    artifacts: ['output.pdf', 'output.log', 'log.json', 'output.synctex.gz'],
    firstError: null,
    ...over,
  };
}

export function job(over: Partial<CompileJobView> = {}): CompileJobView {
  return {
    projectId: PROJECT_ID,
    state: 'running',
    stage: 'fast',
    trigger: 'manual',
    then: null,
    requestedBy: [2],
    queuedAt: 1_000_000,
    startedAt: 1_000_100,
    queuePosition: null,
    buildId: null,
    ...over,
  };
}

export function compileState(over: Partial<CompileStateView> = {}): CompileStateView {
  return { dirty: false, dirtySince: null, autoAt: null, lastEditorId: null, ...over };
}

export function snapshot(over: Partial<CompileSnapshot> = {}): CompileSnapshot {
  return { build: null, job: null, state: compileState(), worker: 'up', ...over };
}

export function projectDetail(over: Partial<ProjectDetail> = {}, settings: Partial<ProjectDetail['settings']> = {}): ProjectDetail {
  return {
    id: PROJECT_ID,
    name: '主稿 v3',
    channelId: 1,
    topicId: 11,
    myRole: 'editor',
    ownerId: 1,
    createdAt: 0,
    lastActivityAt: 0,
    archived: false,
    deletedAt: null,
    members: [],
    files: [
      { id: 101, path: 'main.tex', kind: 'text', size: 100, contentHash: null, updatedAt: 0 },
      { id: 102, path: 'sections/method.tex', kind: 'text', size: 100, contentHash: null, updatedAt: 0 },
    ],
    ...over,
    settings: {
      compiler: 'pdflatex', mainFileId: 101, shellEscape: 'off', autoCompile: true, formatCache: true, fastPass: true,
      memoize: false, includeOnly: null, includeOnlyBy: null, compileTimeoutMs: null, spellLang: 'en', channelRole: 'editor',
      ...settings,
    },
  };
}

/** Signs in user 1 ("Alice"), with 2 = 张三 and 3 = Bob known, and the default public settings. */
export function signIn(prefs: Partial<EditorPrefs> = {}): void {
  const self = me(1, 'Alice');
  self.editorPrefs = { ...self.editorPrefs, ...prefs };
  useSession.setState({
    status: 'authenticated',
    verified: true,
    me: self,
    users: new Map([[1, userSummary(1, 'Alice')], [2, userSummary(2, '张三')], [3, userSummary(3, 'Bob')]]),
    publicSettings: publicSettings(),
    worker: { status: 'up', engineImpl: 'fake-1' },
  });
}

/**
 * A page viewport built the way PDF.js's PageViewport constructor builds its transform (pdfjs-dist 6.4
 * build/pdf.mjs, class PageViewport; the class itself is not exported), converting with PDF.js's own
 * Util.applyTransform / applyInverseTransform. `scale` is CSS px per PDF unit.
 */
export function pdfViewport(viewBox: [number, number, number, number], scale: number, rotation: 0 | 90 | 180 | 270 = 0): ViewportLike & { width: number; height: number } {
  const [x0, y0, x1, y1] = viewBox;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const [a, b, c, d] = { 0: [1, 0, 0, -1], 90: [0, 1, 1, 0], 180: [-1, 0, 0, 1], 270: [0, -1, -1, 0] }[rotation];
  const swap = a === 0;
  const offX = (swap ? Math.abs(cy - y0) : Math.abs(cx - x0)) * scale;
  const offY = (swap ? Math.abs(cx - x0) : Math.abs(cy - y0)) * scale;
  const transform = [a * scale, b * scale, c * scale, d * scale, offX - a * scale * cx - c * scale * cy, offY - b * scale * cx - d * scale * cy];
  return {
    viewBox,
    width: (swap ? y1 - y0 : x1 - x0) * scale,
    height: (swap ? x1 - x0 : y1 - y0) * scale,
    convertToViewportPoint(x, y) {
      const p = [x, y];
      Util.applyTransform(p, transform);
      return p;
    },
    convertToPdfPoint(x, y) {
      const p = [x, y];
      Util.applyInverseTransform(p, transform);
      return p;
    },
  };
}
