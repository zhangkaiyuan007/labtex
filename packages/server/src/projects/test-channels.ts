// Tests only: a ChannelService fake that keeps the paper topics in the database (WP2's real one does), so the
// projects routes can be exercised before WP2 lands — ProjectSummary.topicId, system lines, topic moves.
// Every call is still recorded by FakeChannels.

import type { Deps } from '../contracts.ts';
import { FakeChannels } from '../testing/fakes.ts';

export class DbChannels extends FakeChannels {
  readonly #deps: () => Deps;

  /** `deps` is read lazily: pass `() => server.deps` before the server exists. */
  constructor(deps: () => Deps) {
    super({ messages: undefined });
    this.#deps = deps;
  }

  override ensureProjectTopic(projectId: number, channelId: number, title: string, by: number): number {
    super.ensureProjectTopic(projectId, channelId, title, by);
    const db = this.#deps().db;
    const existing = db.get<{ id: number }>(`SELECT id FROM topics WHERE project_id = ?`, projectId);
    if (existing) return existing.id;
    return db.run(`INSERT INTO topics(channel_id, kind, title, project_id, created_by, created_at) VALUES (?, 'paper', ?, ?, ?, ?)`,
      channelId, title, projectId, by, Date.now()).lastInsertRowid;
  }

  override renameProjectTopic(projectId: number, title: string): void {
    super.renameProjectTopic(projectId, title);
    this.#deps().db.run(`UPDATE topics SET title = ? WHERE project_id = ?`, title, projectId);
  }

  override moveProjectTopic(projectId: number, toChannelId: number, by: number): void {
    super.moveProjectTopic(projectId, toChannelId, by);
    const db = this.#deps().db;
    const t = db.get<{ id: number }>(`SELECT id FROM topics WHERE project_id = ?`, projectId);
    if (!t) return;
    db.run(`UPDATE topics SET channel_id = ? WHERE id = ?`, toChannelId, t.id);
    db.run(`UPDATE messages SET channel_id = ? WHERE topic_id = ?`, toChannelId, t.id);
  }
}
