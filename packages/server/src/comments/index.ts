// WP8 · 批注 — module entry (ARCH §2.4, §8.7): the fixed exports createComments and commentRoutes.
//
// createComments() builds the module and starts the anchor check (docs.onDocStored / onProjectChanged);
// commentRoutes() mounts #64–69 on the same instance. When a test replaces the CommentService with a fake,
// the routes still get a working module of their own, without the store hooks.

import type { App } from '../http/app.ts';
import type { CommentService, Deps } from '../contracts.ts';
import { registerCommentRoutes } from './routes.ts';
import { CommentsModule } from './service.ts';

const modules = new WeakMap<Deps, CommentsModule>();

export function createComments(deps: Deps): CommentService {
  const m = new CommentsModule(deps);
  m.start();
  modules.set(deps, m);
  return m;
}

/** §4.4 #64–69. */
export function commentRoutes(app: App, deps: Deps): void {
  registerCommentRoutes(app, modules.get(deps) ?? new CommentsModule(deps));
}
