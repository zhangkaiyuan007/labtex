// The paper on a phone (DESIGN §2.10 论文阅读模式; ARCH §8.1): read and discuss, no editing. Header 56
// (← back to the topic, title, ⋯) and two tabs on a 44 bar — PDF (WP9's pane, without an editor) with a
// status line at the bottom ("编译 ✓ 2 分钟前 · 3 人在编辑"), and 讨论 (the paper topic). No collaboration
// connection: the people count comes from the presence summary (#47 and SSE `presence.project`, cached
// under qk.live()), the compile state from qk.compile (kept current by the PDF feature).

import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, MoreHorizontal } from 'lucide-react';
import { Suspense, useState } from 'react';
import { PageFallback } from '../../../app/layout/PageFallback.tsx';
import { links, navigate } from '../../../app/links.ts';
import { usePageTitle } from '../../../app/notify.ts';
import { IconButton, Menu, SegmentedControl, Skeleton } from '../../../app/ui/index.ts';
import { liveQuery, useCachedCompile, useProject } from '../data.ts';
import { mobileStatusText } from '../format.ts';
import { useNow } from '../hooks.ts';
import { runProjectCommand } from './commands.ts';
import { PdfPane, ProjectChatPanel } from './modules.ts';
import './workspace.css';

type Tab = 'pdf' | 'chat';

export function MobileProject({ projectId }: { projectId: number }) {
  const project = useProject(projectId);
  const p = project.data;
  usePageTitle(p ? `${p.name} · labtex` : 'labtex');
  const [tab, setTab] = useState<Tab>('pdf');
  const live = useQuery(liveQuery());
  const here = live.data?.find(x => x.projectId === projectId);
  const editing = here?.users ? here.users.filter(u => u.mode === 'editing').length : here?.userCount ?? 0;
  const status = mobileStatusText(useCachedCompile(projectId), editing, useNow());

  return (
    <div className="lt-mws" data-testid="workspace-mobile">
      <header className="lt-mws-head">
        <IconButton
          size="md"
          label="返回"
          icon={<ArrowLeft size={20} />}
          onClick={() => (p ? navigate(links.topic(p.channelId, p.topicId)) : history.back())}
        />
        <h1 className="lt-mws-title">{p ? p.name : <Skeleton width={140} height={18} />}</h1>
        <Menu
          label="更多"
          items={[
            ...(p ? [{ id: 'channel', label: '在频道中查看', onSelect: () => navigate(links.topic(p.channelId, p.topicId)) }] : []),
            { id: 'pdf', label: '下载 PDF', onSelect: () => runProjectCommand(projectId, 'download-pdf') },
            { id: 'zip', label: '下载源码 zip', onSelect: () => runProjectCommand(projectId, 'download-zip') },
          ]}
        >
          <IconButton size="md" label="更多" icon={<MoreHorizontal size={20} />} />
        </Menu>
      </header>
      <div className="lt-mws-tabs">
        <SegmentedControl<Tab> label="阅读或讨论" value={tab} onChange={setTab} options={[{ value: 'pdf', label: 'PDF' }, { value: 'chat', label: '讨论' }]} />
      </div>
      <main className="lt-mws-body">
        <Suspense fallback={<PageFallback inline />}>
          {tab === 'pdf' ? (
            <div className="lt-mws-pdf">
              <div className="lt-mws-pdf-pane"><PdfPane projectId={projectId} /></div>
              {status && <p className="lt-mws-status" data-testid="mobile-status">{status}</p>}
            </div>
          ) : p ? (
            <ProjectChatPanel projectId={projectId} topicId={p.topicId} variant="column" />
          ) : null}
        </Suspense>
      </main>
    </div>
  );
}
