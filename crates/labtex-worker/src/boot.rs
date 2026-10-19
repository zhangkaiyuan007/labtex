//! Startup shared by `serve` and `selftest`: command-line options, the configuration (§10.4) and its
//! sandbox rule, the limiter probe (§6.10), the job context and the static part of `WorkerHealth`.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};

use crate::config::{self, Config};
use crate::job::WorkerCtx;
use crate::protocol::{
    Compiler, DumpCompiler, EngineKind, NonEmptyString, ProtocolVersion, SandboxKind, WorkerHealth,
};
use crate::sandbox::Launcher;
use crate::sandbox::limiter::{self, Limiter};
use crate::util::now_ms;

/// Per-job memory assumed when sizing slots at startup: the default `compile.memoryMb` (§10.5).
pub const DEFAULT_JOB_MEMORY_MB: u64 = 2048;
/// At most this many slots, whatever the machine (§6.10).
pub const MAX_SLOTS: u64 = 12;

/// `[--config <worker.json>] [--insecure-dev]`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Options {
    pub config: Option<String>,
    /// Allows `sandbox: "none"` with the fake engine (development and core's tests only).
    pub insecure_dev: bool,
}

impl Options {
    pub fn parse(args: &[String]) -> Result<Options> {
        let mut o = Options::default();
        let mut it = args.iter();
        while let Some(arg) = it.next() {
            match arg.as_str() {
                "--config" => o.config = Some(it.next().context("--config needs a path")?.clone()),
                "--insecure-dev" => o.insecure_dev = true,
                other => bail!("unknown argument {other:?}"),
            }
        }
        Ok(o)
    }

    pub fn config_path(&self) -> PathBuf {
        config::config_path(self.config.as_deref())
    }
}

/// JSON lines on stdout (journald collects them); `RUST_LOG` filters, `info` by default.
pub fn init_logging() {
    let _ = tracing_subscriber::fmt()
        .json()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .try_init();
}

/// `sandbox: "none"` is only allowed with the fake engine and `--insecure-dev` (§10.4): a real TeX
/// engine never runs outside bwrap, and the worker never falls back to no sandbox silently (R5).
pub fn check_sandbox_rule(cfg: &Config, insecure_dev: bool) -> Result<()> {
    if cfg.sandbox == SandboxKind::None && !(cfg.engine == EngineKind::Fake && insecure_dev) {
        bail!("sandbox \"none\" is only allowed with engine \"fake\" and --insecure-dev");
    }
    Ok(())
}

/// Loads the configuration and applies the sandbox rule.
pub fn load_config(o: &Options) -> Result<Config> {
    let cfg = config::load(&o.config_path())?;
    check_sandbox_rule(&cfg, o.insecure_dev)?;
    Ok(cfg)
}

/// `slots = max(1, min(floor(nproc / 2), floor((MemTotalMb − 2048) / memoryMb), 12))` (§6.10).
pub fn auto_slots(nproc: u64, mem_total_mb: u64, memory_mb: u64) -> u32 {
    let by_cpu = nproc / 2;
    let by_mem = mem_total_mb.saturating_sub(2048) / memory_mb.max(1);
    by_cpu.min(by_mem).clamp(1, MAX_SLOTS) as u32
}

/// [`auto_slots`] for this machine.
pub fn machine_slots() -> u32 {
    let nproc = std::thread::available_parallelism()
        .map(|n| n.get() as u64)
        .unwrap_or(1);
    auto_slots(nproc, mem_total_mb().unwrap_or(0), DEFAULT_JOB_MEMORY_MB)
}

pub fn mem_total_mb() -> Option<u64> {
    let text = fs::read_to_string("/proc/meminfo").ok()?;
    let kb: u64 = text
        .lines()
        .find_map(|l| l.strip_prefix("MemTotal:"))?
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    Some(kb / 1024)
}

/// This executable, bound into the sandbox as the fake engine.
pub fn self_exe() -> Result<PathBuf> {
    std::env::current_exe().context("locating the worker executable")
}

/// Probes and sets up the limiter (`serve`), then builds the job context. Returns the probe report
/// too.
pub fn build_ctx(cfg: Config, self_exe: PathBuf) -> Result<(WorkerCtx, Vec<String>)> {
    let (limiter, report) = limiter::setup(cfg.limiter)?;
    Ok((ctx_with(cfg, self_exe, limiter)?, report))
}

/// Builds the job context around a limiter chosen by the caller (`selftest`, tests).
pub fn ctx_with(cfg: Config, self_exe: PathBuf, limiter: Limiter) -> Result<WorkerCtx> {
    let engine_impl = config::engine_impl(&cfg);
    // texlive: the latexmkrc must be readable, its hash is part of every cache key (§6.3).
    config::rc_hash(&cfg)?;
    fs::create_dir_all(&cfg.work_root)
        .with_context(|| format!("creating workRoot {}", cfg.work_root.display()))?;
    fs::create_dir_all(&cfg.cache_root)
        .with_context(|| format!("creating cacheRoot {}", cfg.cache_root.display()))?;
    Ok(WorkerCtx::new(
        cfg,
        engine_impl,
        Launcher::new(limiter),
        self_exe,
    ))
}

/// Removes dump copies a previous process left behind (`fmtbuild/` is per process run, §6.11).
pub fn clean_fmtbuild(work_root: &Path) {
    let dir = crate::workdir::fmtbuild_dir(work_root);
    if let Err(e) = crate::fsx::remove_tree(&dir) {
        tracing::warn!(dir = %dir.display(), error = %e, "could not clear fmtbuild");
    }
}

/// The parts of `WorkerHealth` that do not change while the process runs.
pub fn static_health(ctx: &WorkerCtx, slots: u32) -> Result<WorkerHealth> {
    let cfg = &ctx.cfg;
    let non_empty = |field: &str, v: String| {
        NonEmptyString::try_from(v).with_context(|| format!("{field} must not be empty"))
    };
    Ok(WorkerHealth {
        protocol: ProtocolVersion,
        worker_id: non_empty("workerId", cfg.worker_id.clone())?,
        version: non_empty("version", env!("CARGO_PKG_VERSION").to_owned())?,
        started_at: now_ms(),
        engine: cfg.engine,
        engine_impl: non_empty("engineImpl", ctx.engine_impl.clone())?,
        rc_hash: non_empty("rcHash", config::rc_hash(cfg)?)?,
        // tectonic reports all three but runs them with XeTeX (§6.6).
        compilers: vec![Compiler::Pdflatex, Compiler::Xelatex, Compiler::Lualatex],
        format_dump: match cfg.engine {
            EngineKind::Tectonic => vec![],
            EngineKind::Texlive | EngineKind::Fake => {
                vec![DumpCompiler::Pdflatex, DumpCompiler::Xelatex]
            }
        },
        slots,
        busy: 0,
        format_busy: 0,
        sandbox: cfg.sandbox,
        limiter: ctx.launcher.limiter.kind(),
        warm_projects: 0,
        work_root_free_mb: 0,
        max_warm_projects: cfg.max_warm_projects,
        max_project_work_mb: cfg.max_project_work_mb,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_parse() {
        let args = |v: &[&str]| v.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            Options::parse(&args(&["--config", "w.json", "--insecure-dev"])).unwrap(),
            Options {
                config: Some("w.json".into()),
                insecure_dev: true
            }
        );
        assert!(Options::parse(&args(&["--config"])).is_err());
        assert!(Options::parse(&args(&["--bogus"])).is_err());
    }

    #[test]
    fn auto_slots_follows_6_10() {
        // This machine in §6.10: 16 cores, 27 GiB, 2048 MiB per job → min(8, 12, 12) = 8.
        assert_eq!(auto_slots(16, 27 * 1024, 2048), 8);
        // §10.0: 4 cores / 8 GB → 2; 8 cores / 16 GB → 4 (memory bound: (16384 − 2048) / 2048 = 7).
        assert_eq!(auto_slots(4, 8 * 1024, 2048), 2);
        assert_eq!(auto_slots(8, 16 * 1024, 2048), 4);
        assert_eq!(auto_slots(64, 512 * 1024, 2048), 12);
        assert_eq!(auto_slots(1, 1024, 2048), 1);
        assert!(machine_slots() >= 1);
    }

    #[test]
    fn sandbox_none_needs_fake_and_insecure_dev() {
        let raw = |engine: &str, sandbox: &str| {
            config::resolve(
                config::parse_raw(&format!(
                    r#"{{ "workerId": "w", "listen": "127.0.0.1:0", "secretFile": "/s", "engine": "{engine}", "sandbox": "{sandbox}" }}"#
                ))
                .unwrap(),
            )
            .unwrap()
        };
        assert!(check_sandbox_rule(&raw("fake", "none"), true).is_ok());
        assert!(check_sandbox_rule(&raw("fake", "none"), false).is_err());
        assert!(check_sandbox_rule(&raw("tectonic", "none"), true).is_err());
        assert!(check_sandbox_rule(&raw("tectonic", "bwrap"), false).is_ok());
    }
}
