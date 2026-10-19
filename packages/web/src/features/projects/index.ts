// WP3 entry (ARCH §8.4): papers, files and the collaboration session.
//
//   ProjectListPage          /projects (list/ProjectListPage.tsx)
//   ProjectPage({projectId}) /p/:projectId: the workspace layout, or the phone reading mode (workspace/)
//   FileTreePanel, ProjectSearchPanel   rail panels (files/, search/)
//   createCollabSession(projectId)      the realtime session (collab/)
//   NewProjectDialog, ProjectSettingsDialog, ShareDialog   (dialogs/)
//
// Loading the module installs the SSE handlers of project data (events.ts), the workspace's menubar items
// (workspace/commands.ts) and the persisted query keys of the feature (data.ts PERSISTED_PROJECT_KEYS), and
// schedules one clean-up of local file copies of papers the user lost while the feature was not loaded.

import type { ProjectsModule } from '../../app/contracts.ts';
import { registerPersistedQueryKeys } from '../../app/query.ts';
import { createCollabSession } from './collab/index.ts';
import { PERSISTED_PROJECT_KEYS } from './data.ts';
import { NewProjectDialog } from './dialogs/NewProjectDialog.tsx';
import { ProjectSettingsDialog } from './dialogs/ProjectSettingsDialog.tsx';
import { ShareDialog } from './dialogs/ShareDialog.tsx';
import { installProjectEvents, scheduleLocalReconcile } from './events.ts';
import { FileTreePanel } from './files/FileTreePanel.tsx';
import { ProjectListPage } from './list/ProjectListPage.tsx';
import { ProjectSearchPanel } from './search/ProjectSearchPanel.tsx';
import { registerProjectMenubar } from './workspace/commands.ts';
import { ProjectPage } from './workspace/ProjectPage.tsx';

installProjectEvents();
registerProjectMenubar();
registerPersistedQueryKeys(PERSISTED_PROJECT_KEYS);
scheduleLocalReconcile();

export {
  createCollabSession, FileTreePanel, NewProjectDialog, ProjectListPage, ProjectPage, ProjectSearchPanel, ProjectSettingsDialog, ShareDialog,
};

// Checked against the module contract (app/contracts.ts), like the router does.
const _module: ProjectsModule = {
  ProjectListPage, ProjectPage, FileTreePanel, ProjectSearchPanel, createCollabSession, NewProjectDialog, ProjectSettingsDialog, ShareDialog,
};
void _module;
