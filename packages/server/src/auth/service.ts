// AuthCore: the auth module's state shared by its routes (ARCH §11 WP1) — the AuthService of §2.3 plus
// what the routes need: the two abuse limiters, the bootstrap invite, who is online, the worker's engine
// name for PublicSettings, and the event wiring:
//   - EventHub.onPresence → `user.presence` (audience: every enabled non-guest, plus the guests who may see
//     that user, §4.3) and users.last_seen_at;
//   - SettingsStore.onChange → `settings.updated` with the public subset (every signed-in user).
//
// One AuthCore exists per Deps object. createAuth() makes it; authRoutes() reuses it, or makes one itself
// when a test replaced deps.auth with a fake, so the routes always have their state.

import { execFile } from 'node:child_process';
import { HttpError, INVITE_LOOKUP_RATE_PER_MIN, LOGIN_RATE_PER_MIN } from '@labtex/shared';
import type { BootInfo, PublicSettings, RuntimeSettings, ServerEvent, WorkerHealth } from '@labtex/shared';
import { toPublicSettings } from '../config/settings.ts';
import { VERSION } from '../config/version.ts';
import type { AuthService, Deps, TokenInfo } from '../contracts.ts';
import { log } from '../log.ts';
import { BootstrapInvite } from './invites.ts';
import { SlidingWindowLimiter, type RateLimitResult } from './rate-limit.ts';
import { AccessTokens, TOKEN_FAILURES_PER_MIN } from './tokens.ts';
import { enabledNonGuestIds, enabledUserIds } from './users.ts';
import { guestsSeeing } from './visibility.ts';

const MINUTE = 60_000;
/** How long a worker health answer is reused for PublicSettings.engineImpl and the admin page. */
const WORKER_CACHE_MS = 5_000;
/** GET /api/auth/me waits at most this long for a fresh worker answer before using the cached one. */
const WORKER_WAIT_MS = 300;
/** The admin page may wait longer: it shows the whole health report. */
const WORKER_WAIT_ADMIN_MS = 1_000;

export interface AuthCoreOptions {
  now?: () => number;
}

const cores = new WeakMap<Deps, AuthCore>();

/** The AuthCore of `deps`, created on first use. */
export function authCoreFor(deps: Deps, opts: AuthCoreOptions = {}): AuthCore {
  let core = cores.get(deps);
  if (!core) {
    core = new AuthCore(deps, opts);
    cores.set(deps, core);
  }
  return core;
}

export class AuthCore implements AuthService {
  readonly deps: Deps;
  readonly now: () => number;
  /** POST /api/auth/login (and the old-password check of POST /api/me/password): per client IP + username. */
  readonly loginLimiter: SlidingWindowLimiter;
  /** GET /api/invites/lookup/:token: per client IP. */
  readonly lookupLimiter: SlidingWindowLimiter;
  readonly bootstrap: BootstrapInvite;
  /** Personal access tokens (§7.6): the routes of /api/me/tokens and verifyAccessToken. */
  readonly tokens: AccessTokens;
  /** Users with an open event stream (presence 'online'), kept from EventHub.onPresence. */
  readonly #online = new Set<number>();
  #worker: { at: number; health: WorkerHealth | null } | null = null;
  #workerProbe: Promise<WorkerHealth | null> | null = null;
  #gitVersion: Promise<string> | null = null;

  constructor(deps: Deps, opts: AuthCoreOptions = {}) {
    this.deps = deps;
    this.now = opts.now ?? Date.now;
    this.loginLimiter = new SlidingWindowLimiter({ limit: LOGIN_RATE_PER_MIN, windowMs: MINUTE, now: this.now });
    this.lookupLimiter = new SlidingWindowLimiter({ limit: INVITE_LOOKUP_RATE_PER_MIN, windowMs: MINUTE, now: this.now });
    this.bootstrap = new BootstrapInvite(this.now);
    this.tokens = new AccessTokens(deps.db,
      new SlidingWindowLimiter({ limit: TOKEN_FAILURES_PER_MIN, windowMs: MINUTE, now: this.now }), this.now);
    deps.events.onPresence((userId, online) => this.#onPresence(userId, online));
    deps.settings.onChange(s => this.#onSettings(s));
  }

  // ------------------------------------------------------------------------------------ AuthService

  /**
   * §4.2: while the users table is empty, a one-time admin invite (24 h) whose URL main.ts prints. It is
   * kept in memory, not in `invites`: invites.created_by must reference a user and there is none yet. A
   * restart prints a new URL; the first registration consumes it.
   */
  bootstrapIfEmpty(): string | null {
    const { n } = this.deps.db.get<{ n: number }>(`SELECT count(*) AS n FROM users`)!;
    if (n > 0) return null;
    const token = this.bootstrap.issue();
    return `${this.deps.config.publicUrl.replace(/\/+$/, '')}/invite/${token}`;
  }

  /** Phase two (§7.6): the owner of a personal access token, for git over HTTP and the MCP endpoint. */
  verifyAccessToken(secret: string, ip: string | null): TokenInfo | null {
    return this.tokens.verify(secret, ip, this.onlineSet());
  }

  // ------------------------------------------------------------------------------------ limits

  /** Counts a hit and throws 429 `rate_limited` (with Retry-After) once the limiter refuses it. */
  limit(limiter: SlidingWindowLimiter, key: string): void {
    const r: RateLimitResult = limiter.hit(key);
    if (r.ok) return;
    const seconds = Math.ceil(r.retryAfterMs / 1000);
    throw new HttpError('rate_limited', `尝试次数过多，请 ${seconds} 秒后再试`, { retryAfterMs: r.retryAfterMs });
  }

  // ------------------------------------------------------------------------------------ presence

  /** Users considered online: reported by presence, or holding a stream right now. */
  onlineSet(): Set<number> {
    const out = new Set(this.#online);
    try {
      for (const id of this.deps.events.connectedUserIds()) out.add(id);
    } catch (err) {
      log.warn('connectedUserIds failed', { err });
    }
    return out;
  }

  #onPresence(userId: number, online: boolean): void {
    const at = this.now();
    if (online) this.#online.add(userId);
    else this.#online.delete(userId);
    this.deps.db.run(`UPDATE users SET last_seen_at = ? WHERE id = ?`, at, userId);
    const ev: ServerEvent = { type: 'user.presence', userId, online, lastSeenAt: at };
    const audience = new Set(enabledNonGuestIds(this.deps.db));
    for (const g of guestsSeeing(this.deps, userId)) audience.add(g);
    this.deps.events.publish(ev, { kind: 'users', userIds: [...audience] });
  }

  // ------------------------------------------------------------------------------------ settings

  #onSettings(s: RuntimeSettings): void {
    // Guests are signed-in users too: PublicSettings is theirs as well (the hub's 'all' leaves them out).
    const userIds = enabledUserIds(this.deps.db);
    void this.workerHealth(WORKER_WAIT_MS).then(h => {
      this.deps.events.publish({ type: 'settings.updated', settings: toPublicSettings(s, h?.engineImpl ?? null) },
        { kind: 'users', userIds });
    });
  }

  async publicSettings(): Promise<PublicSettings> {
    const h = await this.workerHealth(WORKER_WAIT_MS);
    return toPublicSettings(this.deps.settings.get(), h?.engineImpl ?? null);
  }

  /** The epoch the SSE `hello` carries (§5.6), so the client can compare it with GET /api/auth/me's. */
  epoch(): number {
    return this.deps.events.epoch;
  }

  // ------------------------------------------------------------------------------------ worker / boot

  /**
   * The compile worker's health report (null while it is down), from CompileService.queueView(). Answers
   * younger than WORKER_CACHE_MS are reused; otherwise a fresh probe is awaited for at most `waitMs`, after
   * which the previous answer (or null) is used and the probe still refreshes the cache in the background.
   */
  async workerHealth(waitMs: number): Promise<WorkerHealth | null> {
    const cached = this.#worker;
    if (cached && this.now() - cached.at < WORKER_CACHE_MS) return cached.health;
    this.#workerProbe ??= (async () => {
      try {
        const view = await this.deps.compile.queueView();
        this.#worker = { at: this.now(), health: view.worker };
        return view.worker;
      } catch {
        this.#worker = { at: this.now(), health: null };
        return null;
      } finally {
        this.#workerProbe = null;
      }
    })();
    if (waitMs <= 0) return cached?.health ?? null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<WorkerHealth | null>(resolve => {
      timer = setTimeout(() => resolve(cached?.health ?? null), waitMs);
    });
    try {
      return await Promise.race([this.#workerProbe, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** GET /api/admin/settings `boot`: the startup facts the admin page shows read-only (DESIGN §2.9). */
  async bootInfo(): Promise<BootInfo> {
    const { config, db } = this.deps;
    const [worker, gitVersion] = await Promise.all([this.workerHealth(WORKER_WAIT_ADMIN_MS), this.gitVersion()]);
    return {
      workerUrl: config.worker.runner === 'http' ? config.worker.url : 'fake',
      worker,
      dataDir: config.dataDir,
      nodeVersion: process.versions.node,
      sqliteVersion: db.get<{ v: string }>(`SELECT sqlite_version() AS v`)?.v ?? 'unknown',
      gitVersion,
      version: VERSION,
    };
  }

  gitVersion(): Promise<string> {
    this.#gitVersion ??= new Promise(resolve => {
      execFile('git', ['--version'], { timeout: 2000 }, (err, stdout) => {
        const m = /(\d+\.\d+(?:\.\d+)?)/.exec(String(stdout));
        resolve(err || !m ? 'unknown' : m[1]!);
      });
    });
    return this.#gitVersion;
  }
}
