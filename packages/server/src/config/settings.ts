// SettingsStore (ARCH §2.3, §10.5): the admin-tunable RuntimeSettings, one JSON row in `settings`
// (key 'runtime'), held in memory and changed without a restart.
//
// patch() = PATCH /api/admin/settings: per-field zod check → deep merge → whole-object zod check (cross-
// field rules) → write the full object back → audit_log → onChange listeners. WP1 publishes
// `settings.updated` from its route (it owns the endpoint); the compile scheduler reads get() at dispatch.

import {
  DEFAULT_RUNTIME_SETTINGS, HttpError, mergeSettings, RuntimeSettingsPatchSchema, RuntimeSettingsSchema,
} from '@labtex/shared';
import type { DeepPartial, PublicSettings, RuntimeSettings } from '@labtex/shared';
import type { Db, SettingsStore } from '../contracts.ts';
import { log } from '../log.ts';

const ROW_KEY = 'runtime';

export class SqliteSettingsStore implements SettingsStore {
  readonly #db: Db;
  readonly #now: () => number;
  readonly #listeners = new Set<(s: RuntimeSettings) => void>();
  #current: RuntimeSettings;

  constructor(db: Db, opts: { now?: () => number } = {}) {
    this.#db = db;
    this.#now = opts.now ?? Date.now;
    this.#current = deepFreeze(this.#load());
  }

  get(): RuntimeSettings {
    return this.#current;
  }

  /**
   * Applies a partial update. `by` is the acting user id; 0 (or any id ≤ 0) means the system itself
   * (startup defaults in tests, CLI), written as a NULL user in the row and the audit entry.
   * Throws HttpError('invalid', …, zod issues) when the patch or the merged result is out of range.
   */
  patch(p: DeepPartial<RuntimeSettings>, by: number): RuntimeSettings {
    const parsed = RuntimeSettingsPatchSchema.safeParse(p);
    if (!parsed.success) throw new HttpError('invalid', '设置不合法', parsed.error.issues);
    const merged = RuntimeSettingsSchema.safeParse(mergeSettings(this.#current, parsed.data));
    if (!merged.success) throw new HttpError('invalid', '设置不合法', merged.error.issues);

    const next = merged.data;
    const now = this.#now();
    const userId = by > 0 ? by : null;
    this.#db.tx(() => {
      this.#db.run(
        `INSERT INTO settings(key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        ROW_KEY, JSON.stringify(next), userId, now,
      );
      this.#db.run(
        `INSERT INTO audit_log(user_id, action, target, data, at) VALUES (?, 'settings.update', 'runtime', ?, ?)`,
        userId, JSON.stringify(parsed.data), now,
      );
    });

    this.#current = deepFreeze(next);
    for (const cb of [...this.#listeners]) {
      try {
        cb(this.#current);
      } catch (err) {
        log.error('settings listener failed', { err });
      }
    }
    return this.#current;
  }

  onChange(cb: (s: RuntimeSettings) => void): () => void {
    this.#listeners.add(cb);
    return () => {
      this.#listeners.delete(cb);
    };
  }

  /**
   * Stored settings merged over the current defaults, so keys added by a newer version get their default
   * and keys a newer version removed are dropped. A row that no longer validates (hand-edited, or a range
   * tightened since) falls back to the defaults with an error in the log rather than refusing to start:
   * the admin page must stay reachable to fix it.
   */
  #load(): RuntimeSettings {
    const row = this.#db.get<{ value: string }>(`SELECT value FROM settings WHERE key = ?`, ROW_KEY);
    if (!row) return structuredClone(DEFAULT_RUNTIME_SETTINGS);
    let stored: unknown;
    try {
      stored = JSON.parse(row.value);
    } catch (err) {
      log.error('settings row is not JSON; using defaults', { err });
      return structuredClone(DEFAULT_RUNTIME_SETTINGS);
    }
    const r = RuntimeSettingsSchema.safeParse(mergeKnown(DEFAULT_RUNTIME_SETTINGS, stored));
    if (!r.success) {
      log.error('stored settings are invalid; using defaults', { issues: r.error.issues });
      return structuredClone(DEFAULT_RUNTIME_SETTINGS);
    }
    return r.data;
  }
}

/** Copies the values of `stored` whose keys exist in `defaults` (two levels: group → key). */
function mergeKnown(defaults: RuntimeSettings, stored: unknown): RuntimeSettings {
  const out = structuredClone(defaults) as unknown as Record<string, Record<string, unknown>>;
  if (typeof stored !== 'object' || stored === null) return out as unknown as RuntimeSettings;
  for (const [group, values] of Object.entries(stored as Record<string, unknown>)) {
    const target = out[group];
    if (!target || typeof values !== 'object' || values === null) continue;
    for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
      if (Object.hasOwn(target, key)) target[key] = value;
    }
  }
  return out as unknown as RuntimeSettings;
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const child of Object.values(v)) deepFreeze(child);
  }
  return v;
}

/**
 * The subset every signed-in user sees (T.PublicSettings, §4.7): GET /api/auth/me and the
 * `settings.updated` event. `engineImpl` comes from the worker's health report (null while it is down).
 */
export function toPublicSettings(s: RuntimeSettings, engineImpl: string | null): PublicSettings {
  const { limits: l, compile: c } = s;
  return {
    site: { ...s.site },
    limits: {
      maxUploadMb: l.maxUploadMb, maxTextFileMb: l.maxTextFileMb, maxProjectMb: l.maxProjectMb, maxImportFiles: l.maxImportFiles,
      maxCollaboratorsPerProject: l.maxCollaboratorsPerProject, editorsCanInvite: l.editorsCanInvite,
      membersCanCreateChannels: l.membersCanCreateChannels, inviteMaxHours: l.inviteMaxHours,
    },
    editor: { ...s.editor },
    compile: {
      autoIdleMs: c.autoIdleMs, fastTimeoutMs: c.fastTimeoutMs, fullTimeoutMs: c.fullTimeoutMs,
      allowFullShellEscape: c.allowFullShellEscape, maxProjectTimeoutMs: c.maxProjectTimeoutMs,
      allowedCompilers: [...c.allowedCompilers], defaultCompiler: c.defaultCompiler, memoize: c.memoize,
    },
    engineImpl,
  };
}
