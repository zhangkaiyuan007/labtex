// Helpers for specs: data straight into the e2e database, and JSON API calls with the CSRF header.
//
// seedProject() writes the rows the projects module would (testing/factories.ts: owner, paper topic, folders,
// doc_state per text file), so a spec that is about something else — the latency harness, say — does not depend
// on the project creation UI. Core is running meanwhile; the rows are new, so no cache holds stale answers about
// them (AccessService never caches "not found", §2.3).

import type { APIRequestContext } from '@playwright/test';
import { CSRF_HEADER } from '@labtex/shared';
import { join } from 'node:path';
import { openDb } from '../../packages/server/src/db/db.ts';
import { addProjectMember, insertChannel, insertProject } from '../../packages/server/src/testing/factories.ts';
import { E2E_PATHS, seededUsers, type SeedName } from './env.ts';

export interface SeededProject { id: number; channelId: number; topicId: number; files: Array<{ id: number; path: string }> }

export async function seedProject(p: {
  owner: SeedName;
  editors?: SeedName[];
  name?: string;
  files: Record<string, string>;
}): Promise<SeededProject> {
  const users = seededUsers();
  const db = openDb(join(E2E_PATHS.data, 'labtex.db'));
  try {
    const owner = users[p.owner].id;
    const channel = insertChannel(db, owner, { name: `${p.name ?? 'paper'} channel` });
    const project = await insertProject(db, owner, { channelId: channel.id, name: p.name, files: p.files });
    for (const e of p.editors ?? []) addProjectMember(db, project.id, users[e].id, 'editor', owner);
    return {
      id: project.id, channelId: channel.id, topicId: project.topicId,
      files: project.files.map(f => ({ id: f.id, path: f.path })),
    };
  } finally {
    db.close();
  }
}

/** A JSON API call with the context's cookies and the CSRF header (§4.1); throws on a non-2xx answer. */
export async function api<T>(request: APIRequestContext, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const res = await request.fetch(path, {
    method,
    headers: { [CSRF_HEADER]: '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { data: JSON.stringify(body) }),
  });
  if (!res.ok()) throw new Error(`${method} ${path} → ${res.status()}: ${await res.text()}`);
  return (await res.json()) as T;
}
