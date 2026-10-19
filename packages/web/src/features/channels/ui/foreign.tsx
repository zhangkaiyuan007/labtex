// Dialogs other features export for the channel pages (ARCH §8.4): the channel invite (WP1), the new paper
// and share dialogs (WP3). Loaded on demand through the features' fixed entries, typed by app/contracts.ts,
// never imported statically (each feature is its own chunk).

import { lazy, Suspense, type ComponentType, type ReactNode } from 'react';
import type {
  AuthModule, InviteDialogProps, NewProjectDialogProps, ProjectDialogProps, ProjectsModule,
} from '../../../app/contracts.ts';
import { ErrorBoundary } from '../../../app/layout/ErrorBoundary.tsx';

const loadAuth = (): Promise<AuthModule> => import('../../auth/index.ts');
const loadProjects = (): Promise<ProjectsModule> => import('../../projects/index.ts');

function lazyExport<P extends object>(load: () => Promise<ComponentType<P>>) {
  return lazy(async () => ({ default: await load() }));
}

const LazyInvite = lazyExport<InviteDialogProps>(() => loadAuth().then(m => m.InviteDialog));
const LazyNewProject = lazyExport<NewProjectDialogProps>(() => loadProjects().then(m => m.NewProjectDialog));
const LazyShare = lazyExport<ProjectDialogProps>(() => loadProjects().then(m => m.ShareDialog));

/** A failed chunk only removes the dialog (and closes it), never the page. */
function Guard({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary fallback={null}>
      <Suspense fallback={null}>{children}</Suspense>
    </ErrorBoundary>
  );
}

export function InviteChannelDialog(props: InviteDialogProps) {
  return <Guard><LazyInvite {...props} /></Guard>;
}

export function NewPaperDialog(props: NewProjectDialogProps) {
  return <Guard><LazyNewProject {...props} /></Guard>;
}

export function SharePaperDialog(props: ProjectDialogProps) {
  return <Guard><LazyShare {...props} /></Guard>;
}
