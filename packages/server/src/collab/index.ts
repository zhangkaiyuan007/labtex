// WP3 · 协同（Hocuspocus）— module entry (ARCH §2.4, §5).
//
//   createCollab(deps) → { docs: DocService, presence: PresenceService, collab: CollabAdmin, attachCollab(server) }
//
// main.ts builds it after the projects module and calls attachCollab() once core listens. Everything lives on
// one Collab instance (collab/hocuspocus.ts): the Hocuspocus server and its hooks, the DocService over it
// (collab/docs.ts) and the presence summary (collab/presence.ts).

import type * as http from 'node:http';
import type { CollabAdmin, Deps, DocService, PresenceService } from '../contracts.ts';
import { Collab, type CollabOptions } from './hocuspocus.ts';

export { Collab, COLLAB_DEFLATE_OPTIONS, COLLAB_IDLE_TIMEOUT_S, COLLAB_PER_MESSAGE_DEFLATE, crosswsOptions } from './hocuspocus.ts';
export type { CollabContext, CollabOptions } from './hocuspocus.ts';
export { LabtexDocService, fileEntry, type FileRow } from './docs.ts';
export { CollabPresence } from './presence.ts';
export { replaceRange, pruneRecent, originUserId, initialYState } from './text.ts';

const instances = new WeakMap<Deps, Collab>();
let testDefaults: CollabOptions = {};

/**
 * Tests only: options for every Collab created afterwards (main.ts calls createCollab(deps) without any),
 * e.g. shortened heartbeats. Pass {} to go back to the production values.
 */
export function setCollabDefaultsForTests(opts: CollabOptions): void {
  testDefaults = opts;
}

export function createCollab(deps: Deps, opts: CollabOptions = {}): {
  docs: DocService;
  presence: PresenceService;
  collab: CollabAdmin;
  attachCollab(server: http.Server): void;
} {
  const c = new Collab(deps, { ...testDefaults, ...opts });
  instances.set(deps, c);
  return { docs: c.docs, presence: c.presence, collab: c.admin, attachCollab: server => c.attach(server) };
}

/**
 * The Collab instance built for `deps` (WP3-internal: the projects routes use it for moves, folders and
 * project-wide disconnects). Null when the collab module was replaced by fakes.
 */
export function collabOf(deps: Deps): Collab | null {
  return instances.get(deps) ?? null;
}
