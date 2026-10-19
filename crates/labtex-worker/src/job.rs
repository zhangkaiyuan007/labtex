//! One compile job and one format dump, end to end (ARCH §6.7–§6.12): validate, sync the warm
//! directory, derive the main file, decide on the format, run the engine in the sandbox (with the
//! silent fallback), extract memoize externs, collect artifacts, keep or restore `aux-good`, evict.
//!
//! The project lock is held while the warm directory changes (sync, derived file, EPS conversion;
//! then extraction, collection and `after`), not while the engine runs: a format dump of the same
//! project only needs the lock for its hard-link copy, so it can run alongside the compile (§6.11).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::collect;
use crate::config::Config;
use crate::engine::{self, CompileArgs, DERIVED_MAIN, fake, tectonic, texlive};
use crate::fake_tex;
use crate::fmt::{self, DumpOutcome, FormatVerdict, Lookup, Scope, Split};
use crate::fsx::{self, Dir, Probe};
use crate::paths;
use crate::protocol::{
    Compiler, DumpCompiler, EngineKind, FormatHint, FormatPolicy, FormatReport, FormatRequest,
    FormatResult, FormatState, FormatStatus, JobFailReason, JobRequest, JobResult, JobStatus,
    JobTimings, LimiterKind, LogScan, MemoizeReport, ProtocolVersion, SandboxKind, ShellEscape,
    Stage,
};
use crate::sandbox::bwrap::{self, SandboxSpec};
use crate::sandbox::limiter::RunLimits;
use crate::sandbox::preexec::sys;
use crate::sandbox::{self, Launcher, OUTPUT_TAIL_BYTES, RunEnd, RunOutcome};
use crate::util::{CancelToken, now_ms, random_hex, tail_str};
use crate::workdir::{self, EvictPolicy, PrepareError, PrepareInput, Project};

/// Helper runs (EPS conversion, memoize extraction) get at most this long.
const HELPER_TIMEOUT: Duration = Duration::from_secs(60);
/// How much of the main file is read into memory.
const MAX_TEXT_BYTES: u64 = 64 * 1024 * 1024;
/// How much of a log the fallback check reads.
const LOG_CHECK_BYTES: u64 = 4 * 1024 * 1024;
/// `FormatResult.logTail` and `dump.log`: the last 4 KiB.
const DUMP_LOG_TAIL: usize = 4 * 1024;

/// Per-project async locks (§6.7: "对 pid 加锁").
#[derive(Debug, Default)]
pub struct ProjectLocks {
    map: Mutex<HashMap<u64, Arc<tokio::sync::Mutex<()>>>>,
}

impl ProjectLocks {
    pub fn get(&self, project: u64) -> Arc<tokio::sync::Mutex<()>> {
        self.map
            .lock()
            .expect("locks")
            .entry(project)
            .or_default()
            .clone()
    }
}

/// Everything a job needs from the running worker.
#[derive(Debug)]
pub struct WorkerCtx {
    pub cfg: Config,
    pub engine_impl: String,
    pub launcher: Launcher,
    /// This executable; bound into the sandbox as the fake engine.
    pub self_exe: PathBuf,
    /// Whether the TeX Live TEXMFVAR seed exists (checked once at startup): overlay it at
    /// `/texmf-var`, else a small tmpfs.
    pub seed_present: bool,
    pub locks: ProjectLocks,
    pub evict: EvictPolicy,
    /// Projects with a job or dump in progress, never evicted.
    active: Mutex<HashMap<u64, usize>>,
    /// `DELETE /v1/projects/:id` that arrived while the project was active: done when it is not.
    pending_drop: Mutex<HashSet<u64>>,
}

/// Marks a project active for as long as it lives.
pub struct ActiveGuard<'a> {
    ctx: &'a WorkerCtx,
    project: u64,
}

impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        let mut a = self.ctx.active.lock().expect("active");
        if let Some(n) = a.get_mut(&self.project) {
            *n -= 1;
            if *n == 0 {
                a.remove(&self.project);
            }
        }
    }
}

impl WorkerCtx {
    pub fn new(cfg: Config, engine_impl: String, launcher: Launcher, self_exe: PathBuf) -> Self {
        let evict = EvictPolicy {
            max_warm_projects: cfg.max_warm_projects,
            max_usage: 0.8,
            max_idle_ms: 24 * 3600 * 1000,
        };
        let seed_present = cfg
            .texlive
            .texmf_var_seed
            .as_deref()
            .is_some_and(Path::is_dir);
        WorkerCtx {
            cfg,
            engine_impl,
            launcher,
            self_exe,
            seed_present,
            locks: ProjectLocks::default(),
            evict,
            active: Mutex::new(HashMap::new()),
            pending_drop: Mutex::new(HashSet::new()),
        }
    }

    pub fn activate(&self, project: u64) -> ActiveGuard<'_> {
        *self
            .active
            .lock()
            .expect("active")
            .entry(project)
            .or_insert(0) += 1;
        ActiveGuard { ctx: self, project }
    }

    pub fn is_active(&self, project: u64) -> bool {
        self.active.lock().expect("active").contains_key(&project)
    }

    pub fn project(&self, id: u64) -> Project {
        Project::new(&self.cfg.work_root, id)
    }

    /// `cacheRoot/fmt/<engineImpl>`.
    pub fn fmt_dir(&self) -> PathBuf {
        fmt::engine_dir(&self.cfg.cache_root, &self.engine_impl)
    }

    pub fn engine(&self) -> EngineKind {
        self.cfg.engine
    }

    /// Memoize is injected and extracted for TeX Live (and the fake engine that stands in for it),
    /// never for tectonic (§6.8).
    fn memoize_supported(&self) -> bool {
        self.engine() != EngineKind::Tectonic
    }

    /// Deletes a project's warm directory (`DELETE /v1/projects/:id`). Format candidates are keyed by
    /// preamble, shared between projects, and stay. If a job or dump is running, the directory goes
    /// as soon as it ends.
    pub async fn drop_project(&self, id: u64) {
        let lock = self.locks.get(id);
        let _held = lock.lock().await;
        if self.is_active(id) {
            self.pending_drop.lock().expect("pending").insert(id);
            return;
        }
        if let Err(e) = fsx::remove_tree(&self.project(id).dir) {
            tracing::warn!(project = id, error = %e, "could not delete a warm directory");
        }
    }

    /// Carries out a deferred [`drop_project`](Self::drop_project) once the project is idle.
    async fn finish_pending_drop(&self, id: u64) {
        if !self.pending_drop.lock().expect("pending").contains(&id) {
            return;
        }
        let lock = self.locks.get(id);
        let _held = lock.lock().await;
        if self.is_active(id) {
            return;
        }
        self.pending_drop.lock().expect("pending").remove(&id);
        if let Err(e) = fsx::remove_tree(&self.project(id).dir) {
            tracing::warn!(project = id, error = %e, "could not delete a warm directory");
        }
    }

    /// How the fake engine is invoked: by its bind-mount name in the sandbox, through the `fake-tex`
    /// subcommand without one.
    pub fn fake_prefix(&self) -> Vec<String> {
        match self.cfg.sandbox {
            SandboxKind::Bwrap => vec![bwrap::FAKE_TEX.to_owned()],
            SandboxKind::None => vec![
                self.self_exe.to_string_lossy().into_owned(),
                "fake-tex".to_owned(),
            ],
        }
    }

    /// The tectonic binary as seen inside the sandbox (bound under /opt when it is outside /usr).
    fn tectonic_in_sandbox(&self) -> String {
        let bin = &self.cfg.tectonic.bin;
        if bin.starts_with("/usr/") || self.cfg.sandbox == SandboxKind::None {
            bin.to_string_lossy().into_owned()
        } else {
            bwrap::TECTONIC_BIN_MOUNT.to_owned()
        }
    }

    /// Wraps `engine_argv` in the sandbox (§6.9) with this engine's binds; `work` is bound at
    /// `/work` and `dir` is the working directory below it.
    #[allow(clippy::too_many_arguments)]
    pub fn sandboxed(
        &self,
        work: &Path,
        dir: &str,
        shell_escape: ShellEscape,
        fmt_dir: Option<&Path>,
        fake_env: Vec<(String, String)>,
        engine_argv: Vec<String>,
        limits: RunLimits,
        label: String,
    ) -> sandbox::Command {
        let cfg = &self.cfg;
        if cfg.sandbox == SandboxKind::None {
            // Development only (fake engine with --insecure-dev): run directly in the directory.
            let mut env = vec![
                ("PATH".to_owned(), "/usr/bin:/bin".to_owned()),
                (
                    "HOME".to_owned(),
                    std::env::temp_dir().to_string_lossy().into_owned(),
                ),
                ("LANG".to_owned(), "C.UTF-8".to_owned()),
                ("TZ".to_owned(), cfg.tz.clone()),
                (fake::ENV_WORK_DIR.to_owned(), bwrap::work_dir(dir)),
            ];
            env.extend(fake_env);
            return sandbox::Command {
                argv: engine_argv,
                cwd: if dir.is_empty() {
                    work.to_owned()
                } else {
                    work.join(dir)
                },
                env: Some(env),
                limits,
                label,
            };
        }
        let texlive = self.engine() == EngineKind::Texlive;
        let tectonic = self.engine() == EngineKind::Tectonic;
        let path_env = if texlive {
            sandbox::path_env(Some(&cfg.texlive.bin))
        } else {
            sandbox::path_env(None)
        };
        let seed = cfg
            .texlive
            .texmf_var_seed
            .as_deref()
            .filter(|_| texlive && self.seed_present);
        let tectonic_bin = (tectonic && !cfg.tectonic.bin.starts_with("/usr/"))
            .then_some(cfg.tectonic.bin.as_path());
        let chdir = bwrap::work_dir(dir);
        let argv = bwrap::build(&SandboxSpec {
            path_env: &path_env,
            tz: &cfg.tz,
            shell_escape,
            use_format: fmt_dir.is_some(),
            tectonic_cache: tectonic.then_some(cfg.tectonic.cache_dir.as_path()),
            ca_certificates: tectonic,
            tectonic_bin,
            extra_env: &fake_env,
            tex_root: texlive.then_some(cfg.texlive.root.as_path()),
            latexmkrc: texlive.then_some(cfg.texlive.latexmkrc.as_path()),
            fake_exe: (self.engine() == EngineKind::Fake).then_some(self.self_exe.as_path()),
            texmf_var_seed: seed,
            fmt_dir,
            tmp_mb: limits.tmp_mb,
            work,
            chdir: &chdir,
            argv: &engine_argv,
        });
        sandbox::Command {
            argv,
            cwd: PathBuf::from("/"),
            env: None,
            limits,
            label,
        }
    }

    /// The engine argv for a compile.
    pub fn compile_argv(&self, args: &CompileArgs<'_>, fmt_dir: Option<&Path>) -> Vec<String> {
        match self.engine() {
            EngineKind::Texlive => texlive::plan(args),
            EngineKind::Tectonic => {
                tectonic::plan(&self.tectonic_in_sandbox(), args.stage, args.input)
            }
            EngineKind::Fake => {
                let fmt_path = match (self.cfg.sandbox, fmt_dir) {
                    (SandboxKind::None, Some(d)) => {
                        d.join("preamble.fmt").to_string_lossy().into_owned()
                    }
                    _ => format!("{}/preamble.fmt", bwrap::FMT_MOUNT),
                };
                fake::plan(&self.fake_prefix(), args, &fmt_path)
            }
        }
    }

    /// The engine argv for a format dump.
    pub fn dump_argv(&self, compiler: DumpCompiler, input: &str) -> Vec<String> {
        match self.engine() {
            EngineKind::Fake => fake::dump_plan(&self.fake_prefix(), input),
            _ => texlive::dump_plan(compiler, input),
        }
    }

    /// What the fake engine needs to know (§6.15); nothing for real engines.
    pub fn fake_env<'a>(
        &self,
        files: impl IntoIterator<Item = (&'a str, &'a str)>,
        compiler: Compiler,
        memory_mb: u64,
    ) -> Vec<(String, String)> {
        if self.engine() != EngineKind::Fake {
            return Vec::new();
        }
        vec![
            (fake::ENV_DIGEST.to_owned(), fake_tex::digest12(files)),
            (fake::ENV_MEMORY_MB.to_owned(), memory_mb.to_string()),
            (
                fake::ENV_COMPILER.to_owned(),
                texlive::engine_bin(compiler).to_owned(),
            ),
        ]
    }

    fn work_usage(&self) -> f64 {
        match sys::statvfs(&self.cfg.work_root) {
            Ok((total, avail)) if total > 0 => 1.0 - avail as f64 / total as f64,
            _ => 0.0,
        }
    }

    /// LRU eviction after a job (§6.7), sparing active and locked projects and `current`.
    fn evict_others(&self, current: u64) {
        let mut try_remove = |id: u64| {
            if id == current || self.is_active(id) {
                return false;
            }
            let lock = self.locks.get(id);
            let Ok(_held) = lock.try_lock() else {
                return false;
            };
            !self.is_active(id) && fsx::remove_tree(&self.project(id).dir).is_ok()
        };
        let evicted = workdir::evict(
            &self.cfg.work_root,
            &self.evict,
            &mut try_remove,
            &|| self.work_usage(),
            now_ms(),
        );
        if !evicted.is_empty() {
            tracing::info!(projects = ?evicted, "evicted warm project directories");
        }
    }
}

/// A failure that ends a job with `status: 'error'`.
#[derive(Debug)]
struct Fail {
    reason: JobFailReason,
    message: String,
}

impl Fail {
    fn new(reason: JobFailReason, message: impl Into<String>) -> Fail {
        Fail {
            reason,
            message: message.into(),
        }
    }

    fn internal(e: impl std::fmt::Display) -> Fail {
        Fail::new(JobFailReason::Internal, e.to_string())
    }
}

fn empty_result(req: &JobRequest) -> JobResult {
    JobResult {
        protocol: ProtocolVersion,
        job_id: req.job_id.clone(),
        status: JobStatus::Error,
        reason: None,
        exit_code: None,
        has_pdf: false,
        artifacts: Vec::new(),
        cold_start: false,
        memoize: None,
        format: FormatReport {
            state: FormatState::Disabled,
            key: None,
            hint: None,
        },
        scan: LogScan {
            errors: 0,
            warnings: 0,
            passes: 0,
        },
        timings: JobTimings {
            sync_ms: 0,
            engine_ms: 0,
            collect_ms: 0,
            total_ms: 0,
            files_written: 0,
            cpu_ms: None,
            mem_peak_mb: None,
        },
        stdout_tail: String::new(),
        error: None,
    }
}

/// Checks every path in the request before anything touches the file system (§3.4, §6.6, §6.7).
pub fn validate_request(req: &JobRequest) -> Result<(), paths::BadPath> {
    let main = req.main_path.as_str();
    paths::validate(main)?;
    let main_dir = paths::main_dir(main);
    paths::validate_out_dir(
        req.out_dir.as_str(),
        req.project_id.get(),
        req.job_id.as_str(),
    )?;
    let mut seen: HashSet<&str> = HashSet::new();
    let mut dirs: HashSet<&str> = HashSet::new();
    for m in &req.manifest {
        let p = m.path.as_str();
        paths::validate(p)?;
        paths::check_not_reserved(p, main_dir, req.allow_project_latexmkrc)?;
        if !seen.insert(p) {
            return Err(paths::BadPath {
                path: p.to_owned(),
                why: "listed twice in the manifest",
            });
        }
        let mut cut = p;
        while let Some(i) = cut.rfind('/') {
            cut = &cut[..i];
            dirs.insert(cut);
        }
    }
    if let Some(clash) = seen.iter().find(|p| dirs.contains(*p)) {
        return Err(paths::BadPath {
            path: (*clash).to_owned(),
            why: "both a file and a directory in the manifest",
        });
    }
    if !seen.contains(main) {
        return Err(paths::BadPath {
            path: main.to_owned(),
            why: "the main file is not in the manifest",
        });
    }
    if req.stage == Stage::Fast
        && let Some(list) = &req.include_only
    {
        for name in list {
            paths::validate_include_only(name.as_str())?;
        }
    }
    Ok(())
}

/// The format to use, if any, and what to report (§6.11).
struct FormatChoice {
    report: FormatReport,
    used: Option<UsedFormat>,
}

struct UsedFormat {
    dir: PathBuf,
    key: String,
    /// End of the dumped part (0-based line), for the fallback check.
    m: usize,
    /// xelatex: the main file with `\endofdump` inserted.
    transformed: Option<String>,
}

fn decide_format(
    ctx: &WorkerCtx,
    req: &JobRequest,
    text: &str,
    manifest: &BTreeMap<String, String>,
) -> FormatChoice {
    let include_only =
        req.stage == Stage::Fast && req.include_only.as_ref().is_some_and(|l| !l.is_empty());
    let report = |state, key: Option<String>, hint| FormatReport { state, key, hint };
    let none = |state, hint| FormatChoice {
        report: report(state, None, Some(hint)),
        used: None,
    };
    if req.format_policy == FormatPolicy::Off {
        let hint = if include_only {
            FormatHint::IncludeOnly
        } else {
            FormatHint::PolicyOff
        };
        return none(FormatState::Disabled, hint);
    }
    if ctx.engine() == EngineKind::Tectonic {
        return none(FormatState::Unsupported, FormatHint::Engine);
    }
    if include_only {
        return none(FormatState::Disabled, FormatHint::IncludeOnly);
    }
    let d = match fmt::split(text, req.compiler) {
        Split::Unsupported(h) => return none(FormatState::Unsupported, h),
        Split::Disabled(h) => return none(FormatState::Disabled, h),
        Split::Dumpable(d) => d,
    };
    let key = fmt::base_key(&ctx.engine_impl, req.compiler, &d.dumpable);
    match fmt::lookup(
        &ctx.fmt_dir(),
        &key,
        req.project_id.get(),
        manifest,
        now_ms(),
    ) {
        Lookup::Used(dir) => FormatChoice {
            report: report(FormatState::Used, Some(key.clone()), None),
            used: Some(UsedFormat {
                dir,
                key,
                m: d.m,
                transformed: d.transformed,
            }),
        },
        Lookup::Failed => FormatChoice {
            report: report(FormatState::Failed, Some(key), None),
            used: None,
        },
        Lookup::Missing => FormatChoice {
            report: report(FormatState::Missing, Some(key), None),
            used: None,
        },
    }
}

/// Writes `.labtex-main.tex` next to the main file when the engine has to compile something else
/// than the main file as it is, or removes a stale one. Returns the file name to compile.
///
/// That is the case for a `transformed` text (memoize injection, `\endofdump`; §6.8), and for a main
/// file whose name is not [plain](engine::is_plain_file_name): then the derived file is a byte copy
/// (`main_bytes`), so that name never reaches latexmk's shell or an engine's option parser.
fn place_derived<'a>(
    src: &Dir,
    main_dir: &str,
    main_base: &'a str,
    main_bytes: &[u8],
    transformed: Option<&str>,
) -> io::Result<&'a str> {
    let rel = paths::join(main_dir, DERIVED_MAIN);
    let derived = match transformed {
        Some(text) => Some(text.as_bytes()),
        None => (!engine::is_plain_file_name(main_base)).then_some(main_bytes),
    };
    match derived {
        Some(bytes) => {
            src.write_bytes(&rel, bytes)?;
            Ok(DERIVED_MAIN)
        }
        None => {
            src.remove_all(&rel)?;
            Ok(main_base)
        }
    }
}

/// Runs the compile (no fallback) and returns its outcome; `Err` when the sandbox could not be
/// started at all.
#[allow(clippy::too_many_arguments)]
async fn run_engine(
    ctx: &WorkerCtx,
    req: &JobRequest,
    src_path: &Path,
    input: &str,
    fmt_dir: Option<&Path>,
    timeout: Duration,
    project_latexmkrc: bool,
    cancel: &CancelToken,
) -> io::Result<RunOutcome> {
    let main = req.main_path.as_str();
    let include_only: Option<Vec<String>> = req
        .include_only
        .as_ref()
        .map(|l| l.iter().map(|s| s.as_str().to_owned()).collect());
    let args = CompileArgs {
        stage: req.stage,
        compiler: req.compiler,
        shell_escape: req.shell_escape,
        input,
        include_only: include_only.as_deref(),
        use_format: fmt_dir.is_some(),
        project_latexmkrc,
    };
    let argv = ctx.compile_argv(&args, fmt_dir);
    let mut limits = RunLimits::from(&req.limits);
    limits.timeout = timeout;
    let cmd = ctx.sandboxed(
        src_path,
        paths::main_dir(main),
        req.shell_escape,
        fmt_dir,
        job_fake_env(ctx, req),
        argv,
        limits,
        req.job_id.as_str().to_owned(),
    );
    ctx.launcher.run(cmd, cancel).await
}

fn job_fake_env(ctx: &WorkerCtx, req: &JobRequest) -> Vec<(String, String)> {
    ctx.fake_env(
        req.manifest
            .iter()
            .map(|m| (m.path.as_str(), m.hash.as_str())),
        req.compiler,
        req.limits.memory_mb,
    )
}

/// How a helper run ended.
#[derive(Debug, PartialEq, Eq)]
enum HelperEnd {
    Done,
    /// The job was cancelled: says nothing about the helper's input.
    Cancelled,
    /// The sandbox could not be started: nothing ran.
    NotStarted(String),
    /// It ran and failed (non-zero exit, a signal, or the 60 s limit); a line for `stdoutTail`.
    Failed(String),
}

/// Runs a short helper (epstopdf, memoize extraction) in the job's sandbox.
async fn run_helper(
    ctx: &WorkerCtx,
    req: &JobRequest,
    src_path: &Path,
    dir: &str,
    what: &str,
    argv: Vec<String>,
    cancel: &CancelToken,
) -> HelperEnd {
    let mut limits = RunLimits::from(&req.limits);
    limits.timeout = limits.timeout.min(HELPER_TIMEOUT);
    let cmd = ctx.sandboxed(
        src_path,
        dir,
        req.shell_escape,
        None,
        job_fake_env(ctx, req),
        argv,
        limits,
        format!("{}-helper", req.job_id.as_str()),
    );
    match ctx.launcher.run(cmd, cancel).await {
        Ok(o)
            if o.end
                == (RunEnd::Exited {
                    code: Some(0),
                    signal: None,
                }) =>
        {
            HelperEnd::Done
        }
        Ok(o) if o.end == RunEnd::Cancelled => HelperEnd::Cancelled,
        Ok(o) => HelperEnd::Failed(format!(
            "{what} failed ({:?}): {}",
            o.end,
            tail_str(o.output.trim(), 300)
        )),
        Err(e) => HelperEnd::NotStarted(format!("{what} could not start: {e}")),
    }
}

fn read_log(src: &Dir, main_dir: &str) -> String {
    src.read_regular(&paths::join(main_dir, "output.log"), LOG_CHECK_BYTES)
        .ok()
        .flatten()
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default()
}

fn has_regular(src: &Dir, rel: &str) -> bool {
    matches!(src.probe(rel), Ok(Probe::File(..)))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(f)
        .await
        .expect("blocking task panicked")
}

/// How far the engine got.
enum EngineRun {
    /// Cancelled before the engine started.
    NotStarted,
    /// bwrap or the limiter could not start the process.
    StartFailed(String),
    /// It ran (to its end, a timeout or a cancellation).
    Done(RunOutcome),
}

/// Runs one compile job (`POST /v1/jobs`) to its `JobResult`. Never fails: problems become
/// `status: 'error'` with a reason.
pub async fn run_job(ctx: Arc<WorkerCtx>, req: JobRequest, cancel: CancelToken) -> JobResult {
    let t0 = Instant::now();
    let mut r = empty_result(&req);
    let mut notes: Vec<String> = Vec::new();
    let mut output = String::new();
    if let Err(fail) = job_inner(&ctx, &req, &cancel, &mut r, &mut notes, &mut output).await {
        r.status = JobStatus::Error;
        r.reason = Some(fail.reason);
        r.has_pdf = false;
        r.error = Some(fail.message);
    }
    ctx.finish_pending_drop(req.project_id.get()).await;
    r.timings.total_ms = t0.elapsed().as_millis() as u64;
    r.stdout_tail = stdout_tail(&output, &notes);
    tracing::info!(
        job = %req.job_id, project = req.project_id.get(), stage = ?req.stage,
        status = ?r.status, reason = ?r.reason, cold = r.cold_start, format = ?r.format.state,
        files_written = r.timings.files_written, engine_ms = r.timings.engine_ms,
        total_ms = r.timings.total_ms, "job finished"
    );
    r
}

/// The engine output's tail plus the worker's own notes, within 8 KiB (the notes are kept whole).
fn stdout_tail(output: &str, notes: &[String]) -> String {
    let notes = notes.join("\n");
    let budget = OUTPUT_TAIL_BYTES.saturating_sub(notes.len() + 1);
    let mut tail = tail_str(output, budget).to_owned();
    if !notes.is_empty() {
        if !tail.is_empty() && !tail.ends_with('\n') {
            tail.push('\n');
        }
        tail.push_str(&notes);
    }
    tail_str(&tail, OUTPUT_TAIL_BYTES).to_owned()
}

async fn job_inner(
    ctx: &Arc<WorkerCtx>,
    req: &JobRequest,
    cancel: &CancelToken,
    r: &mut JobResult,
    notes: &mut Vec<String>,
    output: &mut String,
) -> Result<(), Fail> {
    validate_request(req).map_err(|e| Fail::new(JobFailReason::BadPath, e.to_string()))?;
    let pid = req.project_id.get();
    let main = req.main_path.as_str();
    let main_dir = paths::main_dir(main).to_owned();
    let main_base = paths::main_base(main).to_owned();
    let engine = ctx.engine();
    let memoize_on = req.memoize && ctx.memoize_supported();
    let _active = ctx.activate(pid);

    let out_dir = ctx.cfg.builds_dir.join(req.out_dir.as_str());
    if let Some(parent) = out_dir.parent() {
        fs::create_dir_all(parent).map_err(Fail::internal)?;
    }
    fs::create_dir(&out_dir)
        .map_err(|e| Fail::internal(format!("creating {}: {e}", out_dir.display())))?;

    let project = ctx.project(pid);
    let src_path = project.src_path();
    let lock = ctx.locks.get(pid);
    let manifest: BTreeMap<String, String> = req
        .manifest
        .iter()
        .map(|m| (m.path.as_str().to_owned(), m.hash.as_str().to_owned()))
        .collect();

    // --- sync (under the project lock) ---------------------------------------------------------
    let guard = lock.lock().await;
    let t_sync = Instant::now();
    // tectonic names its outputs after the file it compiles: the main file, or the derived copy when
    // the main file's name is not plain (tectonic never compiles a transformed text, §6.8).
    let tectonic_input = if engine::is_plain_file_name(&main_base) {
        main_base.as_str()
    } else {
        DERIVED_MAIN
    };
    let stem = tectonic::output_stem(tectonic_input).to_owned();
    let extra_stale: Vec<String> = if engine == EngineKind::Tectonic {
        workdir::STALE_OUTPUTS
            .iter()
            .map(|e| format!("{stem}.{e}"))
            .collect()
    } else {
        Vec::new()
    };
    let prepared = {
        let project = project.clone();
        let engine_impl = ctx.engine_impl.clone();
        let compiler = req.compiler;
        let main_path = main.to_owned();
        let manifest = req.manifest.clone();
        let blobs = ctx.cfg.blobs_dir.clone();
        let convert_eps = engine == EngineKind::Texlive && req.shell_escape == ShellEscape::Off;
        let extra_stale = extra_stale.clone();
        blocking(move || {
            workdir::prepare(
                &project,
                &PrepareInput {
                    engine_impl: &engine_impl,
                    compiler,
                    main_path: &main_path,
                    memoize: memoize_on,
                    manifest: &manifest,
                    blobs_dir: &blobs,
                    convert_eps,
                    extra_stale: &extra_stale,
                },
            )
        })
        .await
    };
    let prepared = match prepared {
        Ok(p) => p,
        Err(PrepareError::BlobMissing(m)) => return Err(Fail::new(JobFailReason::BlobMissing, m)),
        Err(PrepareError::Io(e)) => return Err(Fail::internal(format!("sync: {e}"))),
    };
    r.cold_start = prepared.cold;
    r.timings.files_written = prepared.files_written;
    let mut state = prepared.state;
    let src = prepared.src;

    // Derived main file and format decision.
    let main_bytes = src
        .read_regular(main, MAX_TEXT_BYTES)
        .map_err(Fail::internal)?
        .ok_or_else(|| Fail::internal("the main file is not a regular file after sync"))?;
    let main_text = String::from_utf8_lossy(&main_bytes).into_owned();
    // A main file loading memoize itself is transformed even with the TikZ cache off (§6.8).
    let memo_text = if ctx.memoize_supported() {
        engine::inject_memoize(&main_text, memoize_on)
    } else {
        None
    };
    let loads_memoize = engine::loads_memoize(&main_text);
    let injected = memoize_on && memo_text.is_some() && !loads_memoize;
    let mut memo_report = memoize_on.then_some(MemoizeReport {
        injected,
        extracted: 0,
        error: None,
    });
    let choice = decide_format(
        ctx,
        req,
        memo_text.as_deref().unwrap_or(&main_text),
        &manifest,
    );
    r.format = choice.report.clone();
    let derived = match &choice.used {
        Some(UsedFormat {
            transformed: Some(t),
            ..
        }) => Some(t.as_str()),
        _ => memo_text.as_deref(),
    };
    let input = place_derived(&src, &main_dir, &main_base, &main_bytes, derived)
        .map_err(|e| Fail::internal(format!("writing {DERIVED_MAIN}: {e}")))?
        .to_owned();
    debug_assert!(engine != EngineKind::Tectonic || input == tectonic_input);
    // memoize's memo directories: TeX cannot create them, and memoize's mkdir needs shell escape (§6.8).
    if engine != EngineKind::Tectonic {
        for d in engine::memo_dirs(injected, loads_memoize) {
            let rel = paths::join(&main_dir, d);
            // A project file of that name stays: ensure_dir would replace it.
            if manifest.contains_key(&rel) {
                continue;
            }
            if let Err(e) = src.ensure_dir(&rel) {
                notes.push(format!("labtex: {rel}: could not create it: {e}"));
            }
        }
    }
    // A project latexmkrc only runs when the site allows it (§6.8).
    let project_latexmkrc = req.allow_project_latexmkrc
        && engine == EngineKind::Texlive
        && has_regular(&src, &paths::join(&main_dir, "latexmkrc"));

    // EPS pre-conversion (texlive, shell escape off), in the same sandbox. A conversion that does not
    // finish leaves no PDF behind, so the next job queues it again (`workdir::eps_queue`); one that
    // ran and failed is remembered for this content and not retried until the file changes.
    for eps in &prepared.eps {
        if cancel.is_cancelled() {
            break;
        }
        let (dir, name) = (paths::main_dir(eps), paths::main_base(eps));
        let end = run_helper(
            ctx,
            req,
            &src_path,
            dir,
            "epstopdf",
            texlive::epstopdf_plan(name),
            cancel,
        )
        .await;
        if end == HelperEnd::Done {
            continue;
        }
        // A half-written PDF must not pass for a conversion.
        let converted = paths::join(dir, &texlive::eps_converted_name(name));
        if let Err(e) = src.remove_all(&converted) {
            notes.push(format!("labtex: {converted}: could not remove it: {e}"));
        }
        match end {
            HelperEnd::Cancelled => break,
            HelperEnd::NotStarted(note) => notes.push(format!("labtex: {eps}: {note}")),
            HelperEnd::Failed(note) => {
                notes.push(format!(
                    "labtex: {eps}: {note} (not tried again until the file changes)"
                ));
                if let Some(hash) = state.files.get(eps) {
                    state.eps_failed.insert(eps.clone(), hash.clone());
                }
            }
            HelperEnd::Done => unreachable!(),
        }
    }
    r.timings.sync_ms = t_sync.elapsed().as_millis() as u64;
    drop(guard);

    // --- engine (no lock) ------------------------------------------------------------------------
    let t_engine = Instant::now();
    let timeout = Duration::from_millis(req.limits.timeout_ms);
    let fmt_dir = choice.used.as_ref().map(|u| u.dir.as_path());
    let mut ran = if cancel.is_cancelled() {
        EngineRun::NotStarted
    } else {
        match run_engine(
            ctx,
            req,
            &src_path,
            &input,
            fmt_dir,
            timeout,
            project_latexmkrc,
            cancel,
        )
        .await
        {
            Ok(o) => EngineRun::Done(o),
            Err(e) => EngineRun::StartFailed(format!("cannot start the sandbox: {e}")),
        }
    };
    let mut cpu_ms = None;
    let mut mem_peak_mb = None;
    if let EngineRun::Done(o) = &ran {
        cpu_ms = o.stats.cpu_ms;
        mem_peak_mb = o.stats.mem_peak_mb;
    }

    // Silent fallback (§6.11): the format produced nothing usable; rerun without it, same job. The
    // format is marked failed (for this project, `fmt::mark_failed`) only when it is to blame: the
    // log says so, or the rerun gives the PDF the format run did not. A fatal error in the body ends
    // both runs without a PDF and leaves the format alone.
    let verdict = match (&choice.used, &ran) {
        (Some(used), EngineRun::Done(o))
            if matches!(o.end, RunEnd::Exited { .. }) && o.sandbox_error.is_none() =>
        {
            fmt::judge_format_run(
                has_regular(&src, &paths::join(&main_dir, "output.pdf")),
                &read_log(&src, &main_dir),
                &main_base,
                used.m,
            )
        }
        _ => FormatVerdict::Fine,
    };
    if let (Some(used), EngineRun::Done(o)) = (&choice.used, &ran)
        && verdict != FormatVerdict::Fine
    {
        r.format.state = FormatState::Fallback;
        output.push_str(&o.output);
        let first = o.clone();
        let guard = lock.lock().await;
        // Start over from the last good aux files, and let nothing of the failed run pass as new.
        let reset = (|| -> io::Result<String> {
            workdir::restore_aux(&project, &state)?;
            workdir::remove_stale_outputs(&src, &main_dir, &extra_stale, &|p| {
                manifest.contains_key(p)
            })?;
            Ok(place_derived(
                &src,
                &main_dir,
                &main_base,
                &main_bytes,
                memo_text.as_deref(),
            )?
            .to_owned())
        })();
        drop(guard);
        let input = reset.map_err(|e| Fail::internal(format!("before the fallback: {e}")))?;
        let left = timeout.saturating_sub(t_engine.elapsed());
        ran = if left.is_zero() {
            EngineRun::Done(RunOutcome {
                end: RunEnd::TimedOut,
                output: String::new(),
                ..first
            })
        } else {
            match run_engine(
                ctx,
                req,
                &src_path,
                &input,
                None,
                left,
                project_latexmkrc,
                cancel,
            )
            .await
            {
                Ok(o2) => {
                    cpu_ms = match (cpu_ms, o2.stats.cpu_ms) {
                        (Some(a), Some(b)) => Some(a + b),
                        (a, b) => a.or(b),
                    };
                    mem_peak_mb = mem_peak_mb.max(o2.stats.mem_peak_mb);
                    EngineRun::Done(o2)
                }
                Err(e) => EngineRun::StartFailed(format!("cannot start the sandbox: {e}")),
            }
        };
        let rerun_has_pdf = matches!(&ran, EngineRun::Done(o2)
            if matches!(o2.end, RunEnd::Exited { .. }) && o2.sandbox_error.is_none())
            && has_regular(&src, &paths::join(&main_dir, "output.pdf"));
        if fmt::blame_format(verdict, rerun_has_pdf) {
            let pid = req.project_id.get();
            if let Err(e) = fmt::mark_failed(&ctx.fmt_dir(), &used.key, &used.dir, pid) {
                tracing::warn!(error = %e, "could not mark the format candidate failed");
            }
            notes.push("labtex: the preamble format did not work; compiled without it".into());
        } else {
            notes.push(
                "labtex: no PDF with the preamble format; compiled without it, which gave none either, so the format is kept"
                    .into(),
            );
        }
    }
    r.timings.engine_ms = t_engine.elapsed().as_millis() as u64;
    if ctx.launcher.limiter.kind() == LimiterKind::Cgroup {
        r.timings.cpu_ms = cpu_ms;
        r.timings.mem_peak_mb = mem_peak_mb;
    }

    // --- outcome ---------------------------------------------------------------------------------
    let mut clean = false; // the engine ran to its own end without being killed
    match &ran {
        EngineRun::NotStarted => {
            r.status = JobStatus::Cancelled;
            r.reason = Some(JobFailReason::Killed);
        }
        EngineRun::StartFailed(msg) => {
            r.status = JobStatus::Error;
            r.reason = Some(JobFailReason::Sandbox);
            r.error = Some(msg.clone());
        }
        EngineRun::Done(o) => {
            output.push_str(&o.output);
            match o.end {
                RunEnd::Cancelled => {
                    r.status = JobStatus::Cancelled;
                    r.reason = Some(JobFailReason::Killed);
                }
                RunEnd::TimedOut => r.status = JobStatus::Timeout,
                RunEnd::Exited { code, .. } => {
                    if let Some(err) = &o.sandbox_error {
                        r.status = JobStatus::Error;
                        r.reason = Some(JobFailReason::Sandbox);
                        r.error = Some(err.clone());
                    } else {
                        r.status = JobStatus::Finished;
                        r.exit_code = code;
                        r.reason = if o.stats.oom_kills > 0 {
                            Some(JobFailReason::Oom)
                        } else if o.killed_by_someone_else() {
                            Some(JobFailReason::Killed)
                        } else {
                            None
                        };
                        clean = r.reason.is_none();
                        r.scan.passes = match req.stage {
                            Stage::Fast => 1,
                            Stage::Full => o.passes.max(1),
                        };
                    }
                }
            }
        }
    }

    // --- after (under the lock again) -------------------------------------------------------------
    let guard = lock.lock().await;
    if clean
        && memoize_on
        && let Some(report) = &mut memo_report
        && has_regular(&src, &paths::join(&main_dir, "output.mmz"))
    {
        // Must happen before the next prepare deletes output.pdf (§6.7).
        let before = workdir::count_memo_externs(&src, &main_dir);
        let argv = match engine {
            EngineKind::Fake => fake::memoize_extract_plan(&ctx.fake_prefix()),
            _ => texlive::memoize_extract_plan(),
        };
        match run_helper(
            ctx,
            req,
            &src_path,
            &main_dir,
            "memoize-extract",
            argv,
            cancel,
        )
        .await
        {
            HelperEnd::Done => {}
            HelperEnd::Cancelled => report.error = Some("memoize-extract: cancelled".into()),
            HelperEnd::NotStarted(e) | HelperEnd::Failed(e) => report.error = Some(e),
        }
        let after = workdir::count_memo_externs(&src, &main_dir);
        report.extracted = after.saturating_sub(before) as u32;
    }
    r.memoize = memo_report;

    let t_collect = Instant::now();
    if r.status == JobStatus::Finished {
        let names: Vec<_> = if engine == EngineKind::Tectonic {
            collect::source_names(&stem)
                .into_iter()
                .filter(|(_, name)| {
                    !workdir::is_untouched_input(&src, &state, &paths::join(&main_dir, name))
                })
                .collect()
        } else {
            collect::source_names("output")
        };
        let src2 = src.try_clone().map_err(Fail::internal)?;
        let (main_dir2, out_dir2) = (main_dir.clone(), out_dir.clone());
        let output_max = req.limits.output_max_mb.saturating_mul(1024 * 1024);
        let collected = blocking(move || {
            let c = collect::collect(&src2, &main_dir2, &names, &out_dir2, output_max)?;
            let scan = collect::scan_collected_log(&out_dir2);
            Ok::<_, io::Error>((c, scan))
        })
        .await;
        let (collected, (errors, warnings)) =
            collected.map_err(|e| Fail::internal(format!("collecting artifacts: {e}")))?;
        notes.extend(collected.notes);
        r.artifacts = collected.artifacts;
        r.has_pdf = collected.has_pdf;
        r.scan.errors = errors;
        r.scan.warnings = warnings;
        if collected.too_large {
            r.status = JobStatus::Error;
            r.reason = Some(JobFailReason::OutputTooLarge);
            r.has_pdf = false;
            r.error = Some(format!(
                "artifacts exceed outputMaxMb ({} MB)",
                req.limits.output_max_mb
            ));
            clean = false;
        }
    }
    r.timings.collect_ms = t_collect.elapsed().as_millis() as u64;

    let (after_notes, src_too_big) = {
        let project = project.clone();
        let limit = ctx.cfg.max_project_work_mb.saturating_mul(1024 * 1024);
        blocking(move || {
            let n = workdir::after(&project, &mut state, clean);
            let too_big = project
                .src()
                .and_then(|d| fsx::tree_size(&d))
                .is_ok_and(|size| size > limit);
            (n, too_big)
        })
        .await
    };
    match after_notes {
        Ok(n) => notes.extend(n),
        Err(e) => notes.push(format!("labtex: keeping aux files failed: {e}")),
    }
    // A project whose directory grew past maxProjectWorkMb starts cold next time (§6.7).
    if src_too_big {
        let _ = fsx::remove_tree(&project.dir);
        notes.push(format!(
            "labtex: the work directory exceeded {} MB and was cleared",
            ctx.cfg.max_project_work_mb
        ));
    }
    drop(guard);
    drop(_active);
    let ctx2 = ctx.clone();
    blocking(move || ctx2.evict_others(pid)).await;
    Ok(())
}

/// Dumps a preamble format (`POST /v1/formats`, §6.11). `Err` is a bad request (core bug).
pub async fn run_format(
    ctx: Arc<WorkerCtx>,
    req: FormatRequest,
    cancel: CancelToken,
) -> Result<FormatResult, String> {
    let t0 = Instant::now();
    let main = req.main_path.as_str();
    paths::validate(main).map_err(|e| e.to_string())?;
    let result = |status, log: &str| FormatResult {
        protocol: ProtocolVersion,
        key: req.key.clone(),
        status,
        duration_ms: t0.elapsed().as_millis() as u64,
        log_tail: tail_str(log, DUMP_LOG_TAIL).to_owned(),
    };
    if ctx.engine() == EngineKind::Tectonic {
        return Ok(result(
            FormatStatus::Unsupported,
            "tectonic has no format cache",
        ));
    }
    let pid = req.project_id.get();
    let compiler = match req.compiler {
        DumpCompiler::Pdflatex => Compiler::Pdflatex,
        DumpCompiler::Xelatex => Compiler::Xelatex,
    };
    let main_dir = paths::main_dir(main).to_owned();
    let main_base = paths::main_base(main).to_owned();
    let build = workdir::fmtbuild_dir(&ctx.cfg.work_root).join(random_hex(8));
    let (status, log) = {
        let _active = ctx.activate(pid);
        let outcome = dump_in(&ctx, &req, compiler, &build, &main_dir, &main_base, &cancel).await;
        if let Err(e) = fsx::remove_tree(&build) {
            tracing::warn!(dir = %build.display(), error = %e, "could not remove a dump directory");
        }
        outcome
    };
    ctx.finish_pending_drop(pid).await;
    // A failed dump is not pushed to anyone; it only shows in the worker's log (§6.11 step 4).
    tracing::info!(project = pid, key = %req.key, status = ?status, "format dump");
    let ctx2 = ctx.clone();
    blocking(move || {
        if let Err(e) = fmt::gc(
            &ctx2.cfg.cache_root,
            &ctx2.engine_impl,
            ctx2.cfg.fmt_cache_max_mb,
        ) {
            tracing::warn!(error = %e, "format cache gc failed");
        }
    })
    .await;
    Ok(result(status, &log))
}

async fn dump_in(
    ctx: &WorkerCtx,
    req: &FormatRequest,
    compiler: Compiler,
    build: &Path,
    main_dir: &str,
    main_base: &str,
    cancel: &CancelToken,
) -> (FormatStatus, String) {
    let pid = req.project_id.get();
    let main = req.main_path.as_str();
    // 1. Hard-link copy of the sources, under the project lock only for this step.
    let st = {
        let lock = ctx.locks.get(pid);
        let _guard = lock.lock().await;
        let project = ctx.project(pid);
        let build = build.to_owned();
        blocking(move || workdir::link_sources(&project, &build)).await
    };
    let st = match st {
        Ok(Some(st)) => st,
        Ok(None) => {
            return (
                FormatStatus::Stale,
                "no warm directory for the project".into(),
            );
        }
        Err(e) => return (FormatStatus::Failed, format!("copying sources: {e}")),
    };
    if st.main_path != main || st.compiler != Some(compiler) || st.engine_impl != ctx.engine_impl {
        return (
            FormatStatus::Stale,
            "the warm directory was compiled with another main file or compiler".into(),
        );
    }
    // 2. Split again; a different key means the preamble changed since core asked.
    let Ok(dir) = Dir::open(build) else {
        return (
            FormatStatus::Failed,
            "cannot open the dump directory".into(),
        );
    };
    let bytes = match dir.read_regular(main, MAX_TEXT_BYTES) {
        Ok(Some(b)) => b,
        _ => return (FormatStatus::Stale, "the main file is missing".into()),
    };
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let memo_text = if ctx.memoize_supported() {
        engine::inject_memoize(&text, st.memoize)
    } else {
        None
    };
    let d = match fmt::split(memo_text.as_deref().unwrap_or(&text), compiler) {
        Split::Dumpable(d) => d,
        Split::Unsupported(h) | Split::Disabled(h) => {
            return (FormatStatus::Unsupported, format!("not dumpable: {h:?}"));
        }
    };
    let key = fmt::base_key(&ctx.engine_impl, compiler, &d.dumpable);
    if key != req.key.as_str() {
        return (FormatStatus::Stale, "the preamble changed".into());
    }
    let derived = d.transformed.as_deref().or(memo_text.as_deref());
    let input = match place_derived(&dir, main_dir, main_base, &bytes, derived) {
        Ok(i) => i.to_owned(),
        Err(e) => return (FormatStatus::Failed, format!("writing {DERIVED_MAIN}: {e}")),
    };
    // 3. The dump, in the same sandbox and limits as a compile.
    let fake_env = ctx.fake_env(
        st.files.iter().map(|(p, h)| (p.as_str(), h.as_str())),
        compiler,
        req.limits.memory_mb,
    );
    let cmd = ctx.sandboxed(
        build,
        main_dir,
        ShellEscape::Off,
        None,
        fake_env,
        ctx.dump_argv(req.compiler, &input),
        RunLimits::from(&req.limits),
        format!("fmt-{pid}"),
    );
    let started = Instant::now();
    let outcome = match ctx.launcher.run(cmd, cancel).await {
        Ok(o) => o,
        Err(e) => {
            return (
                FormatStatus::Failed,
                format!("cannot start the sandbox: {e}"),
            );
        }
    };
    if outcome.end == RunEnd::Cancelled {
        // Preempted or cancelled: not a verdict on the preamble, so nothing is cached.
        return (FormatStatus::Failed, "cancelled".into());
    }
    let mut log = dir
        .read_regular(&paths::join(main_dir, "preamble.log"), LOG_CHECK_BYTES)
        .ok()
        .flatten()
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    if log.is_empty() {
        log = outcome.output.clone();
    }
    let log = tail_str(&log, DUMP_LOG_TAIL).to_owned();
    let fls = dir
        .read_regular(&paths::join(main_dir, "preamble.fls"), LOG_CHECK_BYTES)
        .ok()
        .flatten()
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    let deps = fmt::deps_from_fls(&fls, &st.files, main);
    let exited_ok = outcome.end
        == (RunEnd::Exited {
            code: Some(0),
            signal: None,
        })
        && outcome.sandbox_error.is_none();
    // §6.7: only a regular, single-link file goes into the shared cache.
    let fmt_file = match dir.probe(&paths::join(main_dir, "preamble.fmt")) {
        Ok(Probe::File(f, st)) if exited_ok && st.nlink == 1 && st.size > 0 => Some(f),
        _ => None,
    };
    let engine_dir = ctx.fmt_dir();
    let ms = started.elapsed().as_millis() as u64;
    // Shared with other projects only when nothing in the copy escaped the recorded deps; a failure
    // is never shared (fmt.rs, "Scope").
    let stored = match fmt_file {
        Some(mut f) => fmt::store_candidate(
            &engine_dir,
            &key,
            &deps,
            fmt::dump_scope(pid, st.files.keys(), main, &deps),
            DumpOutcome::Ok { fmt: &mut f, ms },
        )
        .map(|_| FormatStatus::Ok),
        None => fmt::store_candidate(
            &engine_dir,
            &key,
            &deps,
            Scope::Project(pid),
            DumpOutcome::Failed { log_tail: &log },
        )
        .map(|_| FormatStatus::Failed),
    };
    match stored {
        Ok(status) => (status, log),
        Err(e) => (
            FormatStatus::Failed,
            format!("storing the format: {e}\n{log}"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stdout_tail_keeps_notes_whole_within_8k() {
        let out = "x".repeat(20_000);
        let t = stdout_tail(&out, &["labtex: note".to_owned()]);
        assert!(t.len() <= OUTPUT_TAIL_BYTES);
        assert!(t.ends_with("\nlabtex: note"));
        assert_eq!(stdout_tail("a\n", &[]), "a\n");
    }
}
