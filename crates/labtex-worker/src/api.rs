//! The worker's HTTP API (ARCH §6.6): `/v1/*` behind a Bearer secret, slot accounting, and graceful
//! shutdown.
//!
//! | method | path | answer |
//! |---|---|---|
//! | GET | `/v1/health` | `WorkerHealth` |
//! | POST | `/v1/jobs` | `JobResult` when the job ends; 409 if the project already runs one, 503 when no slot is free |
//! | POST | `/v1/jobs/:jobId/cancel` | 204, also for unknown jobs; the job itself answers `cancelled` |
//! | POST | `/v1/formats` | `FormatResult`; 503 when a dump is already running or no slot is free |
//! | POST | `/v1/formats/:projectId/cancel` | 204 |
//! | DELETE | `/v1/projects/:projectId` | 204; the warm directory goes (after the running job, if any) |
//!
//! A job runs in its own task: if core drops the connection the job is cancelled, but it still
//! finishes its bookkeeping (aux restore, state.json) before the slot is released.
//!
//! Shutdown (SIGTERM): new jobs and dumps get 503 `shutting_down`, running ones get 30 s, then they
//! are cancelled (which kills their process groups / cgroups) and the server stops once they have
//! answered.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as UrlPath, Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::json;

use crate::boot;
use crate::config;
use crate::job::{self, WorkerCtx};
use crate::protocol::{FormatRequest, JobRequest, WorkerHealth};
use crate::sandbox::preexec::sys;
use crate::util::{CancelToken, DropGuard, constant_time_eq};
use crate::workdir;

/// How long running jobs may continue after SIGTERM before they are killed (§11 WP5).
pub const DRAIN_GRACE: Duration = Duration::from_secs(30);
/// After the kill, how long to wait for the jobs to answer before stopping anyway.
const KILL_GRACE: Duration = Duration::from_secs(10);
/// Request bodies (a manifest of a large project) up to this size.
const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Default)]
struct Slots {
    busy: u32,
    format_busy: u32,
    /// jobId → (projectId, cancel)
    jobs: HashMap<String, (u64, CancelToken)>,
    /// Projects with a compile job running (409 for a second one).
    projects: HashSet<u64>,
    /// projectId → cancel, for the (at most one) running dump.
    formats: HashMap<u64, CancelToken>,
}

/// Shared state of the HTTP server.
#[derive(Debug)]
pub struct AppState {
    pub ctx: Arc<WorkerCtx>,
    secret: String,
    base_health: WorkerHealth,
    slots: Mutex<Slots>,
    draining: AtomicBool,
    drain_grace: Duration,
}

/// Frees a job's or dump's slot when dropped, so a panicking job cannot leak it.
struct SlotRelease {
    state: Arc<AppState>,
    kind: SlotKind,
}

enum SlotKind {
    Job { job_id: String, project: u64 },
    Format { project: u64 },
}

impl Drop for SlotRelease {
    fn drop(&mut self) {
        let mut s = self.state.slots.lock().expect("slots");
        match &self.kind {
            SlotKind::Job { job_id, project } => {
                s.busy = s.busy.saturating_sub(1);
                s.jobs.remove(job_id);
                s.projects.remove(project);
            }
            SlotKind::Format { project } => {
                s.format_busy = s.format_busy.saturating_sub(1);
                s.formats.remove(project);
            }
        }
    }
}

fn error(status: StatusCode, code: &str, message: impl std::fmt::Display) -> Response {
    let message = message.to_string();
    (status, Json(json!({ "error": code, "message": message }))).into_response()
}

impl AppState {
    /// `base_health` is the static part of `/v1/health` ([`boot::static_health`]); its `slots` is the
    /// number of concurrent jobs + dumps accepted.
    pub fn new(ctx: Arc<WorkerCtx>, secret: String, base_health: WorkerHealth) -> AppState {
        AppState {
            ctx,
            secret,
            base_health,
            slots: Mutex::new(Slots::default()),
            draining: AtomicBool::new(false),
            drain_grace: DRAIN_GRACE,
        }
    }

    /// Shortens the SIGTERM grace period (tests).
    pub fn with_drain_grace(mut self, grace: Duration) -> AppState {
        self.drain_grace = grace;
        self
    }

    fn slots(&self) -> u32 {
        self.base_health.slots
    }

    /// The live `/v1/health`.
    pub fn health(&self) -> WorkerHealth {
        let mut h = self.base_health.clone();
        {
            let s = self.slots.lock().expect("slots");
            h.busy = s.busy;
            h.format_busy = s.format_busy;
        }
        let root = &self.ctx.cfg.work_root;
        h.warm_projects = std::fs::read_dir(workdir::projects_dir(root))
            .map(|d| {
                d.filter_map(Result::ok)
                    .filter(|e| e.path().is_dir())
                    .count() as u32
            })
            .unwrap_or(0);
        h.work_root_free_mb = sys::statvfs(root).map_or(0, |(_, avail)| avail / (1024 * 1024));
        h
    }

    fn idle(&self) -> bool {
        let s = self.slots.lock().expect("slots");
        s.busy == 0 && s.format_busy == 0
    }

    async fn wait_idle(&self, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        while !self.idle() {
            if Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        true
    }

    /// SIGTERM handling: refuse new work, let running work finish within the grace period, then
    /// cancel it and wait for it to answer.
    pub async fn drain(&self) {
        self.draining.store(true, Ordering::SeqCst);
        tracing::info!(
            grace_ms = self.drain_grace.as_millis() as u64,
            "draining: no new jobs"
        );
        if self.wait_idle(self.drain_grace).await {
            return;
        }
        let tokens: Vec<CancelToken> = {
            let s = self.slots.lock().expect("slots");
            s.jobs
                .values()
                .map(|(_, t)| t.clone())
                .chain(s.formats.values().cloned())
                .collect()
        };
        tracing::warn!(
            running = tokens.len(),
            "grace period over: killing running jobs"
        );
        for t in tokens {
            t.cancel();
        }
        if !self.wait_idle(KILL_GRACE).await {
            tracing::error!("jobs did not end after being killed; stopping anyway");
        }
    }
}

/// The `/v1` router.
pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/v1/health", get(health))
        .route("/v1/jobs", post(post_job))
        .route("/v1/jobs/{job_id}/cancel", post(cancel_job))
        .route("/v1/formats", post(post_format))
        .route("/v1/formats/{project_id}/cancel", post(cancel_format))
        .route("/v1/projects/{project_id}", delete(delete_project))
        .fallback(|| async { error(StatusCode::NOT_FOUND, "not_found", "no such endpoint") })
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_bearer,
        ))
        .with_state(state)
}

/// Rejects requests without `Authorization: Bearer <secret>` (§6.6) with 401.
async fn require_bearer(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let presented = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    match presented {
        Some(token) if constant_time_eq(token.as_bytes(), state.secret.as_bytes()) => {
            next.run(req).await
        }
        _ => error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "missing or wrong Bearer token",
        ),
    }
}

async fn health(State(state): State<Arc<AppState>>) -> Json<WorkerHealth> {
    Json(state.health())
}

async fn post_job(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let req: JobRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(e) => return error(StatusCode::BAD_REQUEST, "bad_request", e),
    };
    let project = req.project_id.get();
    let job_id = req.job_id.as_str().to_owned();
    let cancel = CancelToken::new();
    {
        let mut s = state.slots.lock().expect("slots");
        if state.draining.load(Ordering::SeqCst) {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "shutting_down",
                "the worker is stopping",
            );
        }
        // A second job for the same project means core's single-flight broke (§6.4): 409.
        if s.projects.contains(&project) || s.jobs.contains_key(&job_id) {
            return error(
                StatusCode::CONFLICT,
                "project_busy",
                format!("project {project} already has a job running"),
            );
        }
        if s.busy + s.format_busy >= state.slots() {
            return error(StatusCode::SERVICE_UNAVAILABLE, "busy", "no free slot");
        }
        s.busy += 1;
        s.projects.insert(project);
        s.jobs.insert(job_id.clone(), (project, cancel.clone()));
    }
    let release = SlotRelease {
        state: state.clone(),
        kind: SlotKind::Job { job_id, project },
    };
    let ctx = state.ctx.clone();
    let token = cancel.clone();
    let task = tokio::spawn(async move {
        let _release = release;
        job::run_job(ctx, req, token).await
    });
    // Core went away (connection dropped): stop the job; the task still cleans up after it.
    let on_disconnect = DropGuard::new(move || cancel.cancel());
    let result = task.await;
    on_disconnect.disarm();
    match result {
        Ok(r) => Json(r).into_response(),
        Err(e) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("job task failed: {e}"),
        ),
    }
}

async fn cancel_job(
    State(state): State<Arc<AppState>>,
    UrlPath(job_id): UrlPath<String>,
) -> StatusCode {
    let token = state
        .slots
        .lock()
        .expect("slots")
        .jobs
        .get(&job_id)
        .map(|(_, t)| t.clone());
    if let Some(t) = token {
        tracing::info!(job = %job_id, "cancel requested");
        t.cancel();
    }
    StatusCode::NO_CONTENT
}

async fn post_format(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let req: FormatRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(e) => return error(StatusCode::BAD_REQUEST, "bad_request", e),
    };
    let project = req.project_id.get();
    let cancel = CancelToken::new();
    {
        let mut s = state.slots.lock().expect("slots");
        if state.draining.load(Ordering::SeqCst) {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "shutting_down",
                "the worker is stopping",
            );
        }
        // At most one dump per worker, and it takes a slot (§6.10).
        if s.format_busy >= 1 || s.busy + s.format_busy >= state.slots() {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "busy",
                "no free slot for a format dump",
            );
        }
        s.format_busy += 1;
        s.formats.insert(project, cancel.clone());
    }
    let release = SlotRelease {
        state: state.clone(),
        kind: SlotKind::Format { project },
    };
    let ctx = state.ctx.clone();
    let token = cancel.clone();
    let task = tokio::spawn(async move {
        let _release = release;
        job::run_format(ctx, req, token).await
    });
    let on_disconnect = DropGuard::new(move || cancel.cancel());
    let result = task.await;
    on_disconnect.disarm();
    match result {
        Ok(Ok(r)) => Json(r).into_response(),
        Ok(Err(msg)) => error(StatusCode::BAD_REQUEST, "bad_path", msg),
        Err(e) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("dump task failed: {e}"),
        ),
    }
}

/// `:projectId` must be a database id (1 ..= 2^53 − 1).
fn parse_project_id(raw: &str) -> Option<u64> {
    raw.parse::<u64>()
        .ok()
        .filter(|&id| (1..=crate::protocol::MAX_SAFE_INTEGER).contains(&id))
        .filter(|id| id.to_string() == raw)
}

async fn cancel_format(
    State(state): State<Arc<AppState>>,
    UrlPath(raw): UrlPath<String>,
) -> Response {
    let Some(project) = parse_project_id(&raw) else {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "projectId must be a positive integer",
        );
    };
    let token = state
        .slots
        .lock()
        .expect("slots")
        .formats
        .get(&project)
        .cloned();
    if let Some(t) = token {
        t.cancel();
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn delete_project(
    State(state): State<Arc<AppState>>,
    UrlPath(raw): UrlPath<String>,
) -> Response {
    let Some(project) = parse_project_id(&raw) else {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "projectId must be a positive integer",
        );
    };
    state.ctx.drop_project(project).await;
    tracing::info!(project, "warm directory dropped");
    StatusCode::NO_CONTENT.into_response()
}

/// Serves `/v1` on `listener` until `shutdown` resolves, then drains (see [`AppState::drain`]).
pub async fn serve_on(
    listener: tokio::net::TcpListener,
    state: Arc<AppState>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let drain_state = state.clone();
    let shutdown = async move {
        shutdown.await;
        drain_state.drain().await;
    };
    axum::serve(listener, router(state))
        .with_graceful_shutdown(shutdown)
        .await
}

/// SIGTERM or Ctrl-C.
pub async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    tokio::select! {
        () = ctrl_c => {},
        () = term => {},
    }
    tracing::info!("shutdown signal received");
}

/// `labtex-worker serve [--config <worker.json>] [--insecure-dev]`.
pub fn serve_main(args: &[String]) -> Result<()> {
    let opts = boot::Options::parse(args)?;
    boot::init_logging();
    let cfg = boot::load_config(&opts)?;
    let secret = config::read_secret(&cfg.secret_file)?;
    let listen: SocketAddr = cfg.listen;
    let slots = if cfg.slots > 0 {
        cfg.slots
    } else {
        boot::machine_slots()
    };
    // The limiter probe moves this process into G/supervisor in cgroup mode: do it before any
    // runtime threads exist, so every thread moves with the process.
    let (ctx, report) = boot::build_ctx(cfg, boot::self_exe()?)?;
    for line in &report {
        tracing::info!(probe = %line, "limiter");
    }
    boot::clean_fmtbuild(&ctx.cfg.work_root);
    let ctx = Arc::new(ctx);
    let health = boot::static_health(&ctx, slots)?;
    let state = Arc::new(AppState::new(ctx.clone(), secret, health));

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind(listen)
            .await
            .with_context(|| format!("binding {listen}"))?;
        // The bound address, so a `listen` with port 0 (tests, development) shows the real port.
        let bound = listener.local_addr().unwrap_or(listen);
        tracing::info!(
            listen = %bound,
            worker_id = %ctx.cfg.worker_id,
            engine = %ctx.engine_impl,
            slots,
            sandbox = ?ctx.cfg.sandbox,
            limiter = ?ctx.launcher.limiter.kind(),
            "labtex-worker listening"
        );
        serve_on(listener, state, shutdown_signal()).await?;
        tracing::info!("labtex-worker stopped");
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_ids_are_strict() {
        assert_eq!(parse_project_id("12"), Some(12));
        for bad in ["0", "-1", "012", "1e3", "x", "", "9007199254740992"] {
            assert_eq!(parse_project_id(bad), None, "{bad}");
        }
    }
}
