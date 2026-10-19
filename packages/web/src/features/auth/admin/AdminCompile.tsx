// /admin/compile (编译队列, DESIGN §2.9): WP9's AdminCompilePanel, a fixed export of the pdf feature (ARCH
// §8.4). Loaded on demand, so the admin page does not pull the pdf feature in for the other sections; a
// failure to load only replaces this section with a retry.

import { lazy, Suspense, type ComponentType } from 'react';
import type { PdfModule } from '../../../app/contracts.ts';
import { ErrorBoundary } from '../../../app/layout/ErrorBoundary.tsx';
import { Button, Skeleton } from '../../../app/ui/index.ts';

const AdminCompilePanel = lazy(async (): Promise<{ default: ComponentType }> => {
  const m: PdfModule = await import('../../pdf/index.ts');
  return { default: m.AdminCompilePanel };
});

export function AdminCompile() {
  return (
    <ErrorBoundary
      fallback={
        <div className="lt-adminpage-error" role="alert">
          <span>编译队列没能加载。</span>
          <Button size="sm" onClick={() => location.reload()}>重新加载</Button>
        </div>
      }
    >
      <Suspense fallback={<Skeleton lines={6} label="正在加载编译队列" />}>
        <AdminCompilePanel />
      </Suspense>
    </ErrorBoundary>
  );
}
