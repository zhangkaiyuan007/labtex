// Test kit for the history module: a GitHistory over a fresh SQLite database in a temporary dataDir,
// with WP0's fakes for every other module (FakeDocService holds the files, FakeEventHub records the
// events, FakeChannels the system messages). Projects and users are real rows, because
// history_commits / history_state reference them.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeepPartial, RuntimeSettings } from '@labtex/shared';
import { SqliteSettingsStore } from '../config/settings.ts';
import type { BootConfig } from '../contracts.ts';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { insertChannel, insertProject, insertUser, type FactoryUser } from '../testing/factories.ts';
import { FakeChannels, FakeDocService, FakeEventHub, FakeProjects } from '../testing/fakes.ts';
import { GitHistory, type HistoryDeps, type HistoryOptions } from './service.ts';
import { gitEnv } from './git.ts';

export interface HistoryKit {
  dataDir: string;
  db: SqliteDb;
  docs: FakeDocService;
  events: FakeEventHub;
  channels: FakeChannels;
  projects: FakeProjects;
  settings: SqliteSettingsStore;
  deps: HistoryDeps;
  history: GitHistory;
  user(p?: { displayName?: string; email?: string | null; username?: string }): FactoryUser;
  /** A project row (owned by `owner`) whose files live in the FakeDocService; returns its id. */
  project(owner: FactoryUser, files?: Record<string, string | Uint8Array>, opts?: { topicId?: number }): Promise<number>;
  /** A new GitHistory on the same database and dataDir (a restart); the old one is shut down first. */
  restart(opts?: HistoryOptions): Promise<GitHistory>;
  /** git in the project's repository, with the module's isolated environment. */
  git(projectId: number, args: string[]): string;
  close(): Promise<void>;
}

export async function historyKit(opts: HistoryOptions & { settings?: DeepPartial<RuntimeSettings> } = {}): Promise<HistoryKit> {
  const dataDir = mkdtempSync(join(tmpdir(), 'labtex-history-'));
  const db = openDb(join(dataDir, 'labtex.db'));
  migrate(db);
  const settings = new SqliteSettingsStore(db);
  if (opts.settings) settings.patch(opts.settings, 0);
  const docs = new FakeDocService({ firstFileId: 1000 });
  const events = new FakeEventHub();
  const channels = new FakeChannels();
  const projects = new FakeProjects();
  const config = { dataDir } as BootConfig;
  const deps: HistoryDeps = { config, db, settings, docs, events, channels, projects };
  let history = new GitHistory(deps, opts);

  const kit: HistoryKit = {
    dataDir, db, docs, events, channels, projects, settings, deps,
    get history() {
      return history;
    },
    user(p = {}) {
      return insertUser(db, p);
    },
    async project(o, files = {}, popts = {}) {
      const ch = insertChannel(db, o.id);
      const p = await insertProject(db, o.id, { channelId: ch.id });
      projects.add({ id: p.id, name: p.name, channelId: ch.id }, { topicId: popts.topicId ?? p.topicId });
      docs.seed(p.id, files);
      return p.id;
    },
    async restart(o = opts) {
      await history.shutdown();
      history = new GitHistory(deps, o);
      return history;
    },
    git(projectId, args) {
      return execFileSync('git', [`--git-dir=${history.repos.dir(projectId)}`, ...args], {
        env: gitEnv(join(dataDir, 'git-home')), encoding: 'utf8',
      });
    },
    async close() {
      await history.shutdown();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
  return kit;
}
