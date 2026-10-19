// HTTP endpoints #64–69 (ARCH §4.4). route() checks the path, the session, the declared project action
// (the project is looked up from :threadId) and the body; CommentsModule applies the finer rules.

import type { App } from '../http/app.ts';
import { route } from '../http/route.ts';
import type { CommentsModule } from './service.ts';

export function registerCommentRoutes(app: App, m: CommentsModule): void {
  route(app, 'GET /api/projects/:projectId/threads', { perm: { project: 'comment.read' } },
    ({ params, body, session }) => ({ threads: m.list(session.userId, params.projectId, body) }));

  route(app, 'POST /api/projects/:projectId/threads', { perm: { project: 'comment.write' } },
    async ({ params, body, session }) => ({ thread: await m.create(session.userId, params.projectId, body) }));

  route(app, 'POST /api/threads/:threadId/messages', { perm: { project: 'comment.write' } },
    ({ params, body, session }) => m.reply(session.userId, params.threadId, body));

  // resolved: the starter with comment.write, or comment.moderate; anchor: comment.moderate (in the module).
  route(app, 'PATCH /api/threads/:threadId', { perm: { project: 'comment.write' } },
    ({ params, body, session, projectRole }) => ({ thread: m.patch(session.userId, projectRole!, params.threadId, body) }));

  // The starter while nobody else has replied, or comment.moderate (in the module).
  route(app, 'DELETE /api/threads/:threadId', { perm: { project: 'comment.write' } },
    ({ params, session, projectRole }) => {
      m.remove(session.userId, projectRole!, params.threadId);
      return { ok: true as const };
    });

  // Plus topicAccess.canPost on the target topic (in the module).
  route(app, 'POST /api/threads/:threadId/promote', { perm: { project: 'comment.write' } },
    async ({ params, body, session }) => ({ message: await m.promote(session.userId, params.threadId, body) }));
}
