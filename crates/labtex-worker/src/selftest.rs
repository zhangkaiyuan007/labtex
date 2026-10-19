//! `labtex-worker selftest [--config <worker.json>] [--insecure-dev]` (ARCH §10.1): the eight checks
//! run by `ExecStartPre` before the worker starts. Any failure exits non-zero with a fix; the worker
//! never falls back to running without a sandbox (R5).
//!
//! 1. bwrap can create a user namespace and the network is isolated (only `lo`); on failure, Ubuntu's
//!    AppArmor restriction (`kernel.apparmor_restrict_unprivileged_userns = 1`) is recognised and the
//!    commands installing an AppArmor profile for bwrap are printed; a bwrap that is not installed
//!    gets the install instructions instead;
//! 2. `--disable-userns`, `--size`, `--overlay-src/--tmp-overlay` are supported and effective;
//! 3. the limiter probe (probe only: `selftest` runs as `ExecStartPre=` in the cgroup `serve` will be
//!    started in, and must leave it as it found it);
//! 4. engine binaries, versions and `engineImpl`;
//! 5. a hello document compiles with the configured engine (through the real job path);
//! 6. texlive: xelatex and lualatex compile `\setmainfont{TeX Gyre Termes}` within
//!    [`FONT_COMPILE_LIMIT`] each;
//! 7. texlive: a memoize round trip through the real job path (the injected memoize loads without
//!    errors, writes its memos, and `memoize-extract.pl` cuts the extern out), and `epstopdf` runs in
//!    the sandbox;
//! 8. permissions: core's database and git repositories are unreadable, blobs readable, builds
//!    writable.
//!
//! The output ends with machine-readable `sandbox=…`, `limiter=…` and `engineImpl=…` lines.

use std::fs;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::boot;
use crate::config::Config;
use crate::engine::tectonic;
use crate::job::{self, WorkerCtx};
use crate::protocol::{
    BuildId, Compiler, EngineKind, FormatPolicy, JobLimits, JobRequest, JobStatus, LimiterKind,
    ManifestEntry, MemoizeReport, NonEmptyString, ProtocolVersion, SandboxKind, Sha256Hex,
    ShellEscape, Stage,
};
use crate::sandbox::RunEnd;
use crate::sandbox::bwrap::CA_CERT_DIRS;
use crate::sandbox::limiter::{self, RunLimits};
use crate::util::{CancelToken, random_hex, sha256_hex};
use crate::workdir;

/// Where Ubuntu (23.10+) exposes its restriction on unprivileged user namespaces.
pub const APPARMOR_SYSCTL: &str = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
/// Check 6's limit per compile. Settled on the first production host (checklist 8): with warm caches a 2015
/// Xeon (E5-2696 v3) took 1.6–2.2 s for xelatex and 2.8–3.7 s for lualatex, so 3 s failed the worker's start
/// at random. 7 s is about twice the slowest warm run; a cold luaotfload or fontconfig cache costs tens of seconds.
pub const FONT_COMPILE_LIMIT: Duration = Duration::from_secs(7);
const TOTAL: usize = 8;

const HELLO: &str = include_str!("../../../fixtures/tex/minimal/main.tex");
/// Check 7's document: one `\mmz` memo, so the injected memoize writes a memo and an extern.
const MEMOIZE: &str =
    "\\documentclass{article}\n\\begin{document}\n\\mmz{labtex selftest}\n\\end{document}\n";
const HELPERS: &str = "memoize round trip and epstopdf in the sandbox";
const FONTS: &str = include_str!("../../../fixtures/tex/xelatex-fonts/main.tex");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Pass,
    Warn,
    Fail,
    Skip,
}

impl Status {
    fn label(self) -> &'static str {
        match self {
            Status::Pass => "PASS",
            Status::Warn => "WARN",
            Status::Fail => "FAIL",
            Status::Skip => "SKIP",
        }
    }
}

/// One check's verdict.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Check {
    pub title: &'static str,
    pub status: Status,
    /// What was found.
    pub lines: Vec<String>,
    /// How to fix a failure (may span several lines, e.g. shell commands).
    pub fix: Option<String>,
}

impl Check {
    fn new(title: &'static str, status: Status) -> Check {
        Check {
            title,
            status,
            lines: Vec::new(),
            fix: None,
        }
    }

    fn line(mut self, l: impl Into<String>) -> Check {
        self.lines.push(l.into());
        self
    }

    fn fix(mut self, f: impl Into<String>) -> Check {
        self.fix = Some(f.into());
        self
    }

    fn skipped(title: &'static str, why: &str) -> Check {
        Check::new(title, Status::Skip).line(why)
    }
}

/// 0 when nothing failed, 1 otherwise (warnings and skips do not fail the selftest).
pub fn exit_code(checks: &[Check]) -> u8 {
    u8::from(checks.iter().any(|c| c.status == Status::Fail))
}

/// The report as printed.
pub fn render(checks: &[Check], summary: &[(String, String)]) -> String {
    let mut out = String::new();
    for (i, c) in checks.iter().enumerate() {
        out.push_str(&format!(
            "[{}/{TOTAL}] {}: {}\n",
            i + 1,
            c.title,
            c.status.label()
        ));
        for l in &c.lines {
            out.push_str(&format!("      {l}\n"));
        }
        if let Some(fix) = &c.fix {
            out.push_str("      fix:\n");
            for l in fix.lines() {
                out.push_str(&format!("        {l}\n"));
            }
        }
    }
    for (k, v) in summary {
        out.push_str(&format!("{k}={v}\n"));
    }
    let count = |s| checks.iter().filter(|c| c.status == s).count();
    out.push_str(&format!(
        "selftest: {} passed, {} warnings, {} failed, {} skipped\n",
        count(Status::Pass),
        count(Status::Warn),
        count(Status::Fail),
        count(Status::Skip)
    ));
    out
}

// ---------------------------------------------------------------------------------------------------
// Check 1: user namespace + network isolation, with the Ubuntu AppArmor diagnosis
// ---------------------------------------------------------------------------------------------------

/// What running bwrap for check 1 gave.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UsernsProbe {
    /// bwrap ran; the network interfaces seen inside.
    Ran { interfaces: Vec<String> },
    /// bwrap started but could not set up the sandbox: its stderr (or exit code).
    Failed { stderr: String },
    /// bwrap could not be started at all (not installed, not executable).
    NotRunnable { error: String },
}

/// What `selftest` inspects on the host. Injectable, so tests can stand in a failing bwrap and
/// Ubuntu's AppArmor restriction without either being present.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Host {
    /// The bwrap the worker will run (the first on `PATH`, like the sandbox's own lookup).
    pub bwrap: String,
    /// Normally [`APPARMOR_SYSCTL`].
    pub apparmor_sysctl: PathBuf,
}

impl Host {
    pub fn current() -> Host {
        Host {
            bwrap: bwrap_path(),
            apparmor_sysctl: PathBuf::from(APPARMOR_SYSCTL),
        }
    }
}

/// The commands that give bwrap an AppArmor profile allowing user namespaces (the profile is the
/// one in `deploy/apparmor-bwrap`, inlined so the fix works without the repository). A bwrap that
/// was not found on `PATH` is named by where the distribution package installs it.
pub fn apparmor_fix(bwrap_path: &str) -> String {
    let bwrap_path = if Path::new(bwrap_path).is_absolute() {
        bwrap_path
    } else {
        "/usr/bin/bwrap"
    };
    format!(
        "Run as root, then start the worker again:\n\
         \n\
         cat > /etc/apparmor.d/bwrap <<'EOF'\n\
         abi <abi/4.0>,\n\
         include <tunables/global>\n\
         \n\
         profile bwrap {bwrap_path} flags=(unconfined) {{\n\
         \x20 userns,\n\
         \n\
         \x20 include if exists <local/bwrap>\n\
         }}\n\
         EOF\n\
         apparmor_parser -r /etc/apparmor.d/bwrap\n\
         \n\
         (From a checkout: install -m 0644 deploy/apparmor-bwrap /etc/apparmor.d/bwrap && apparmor_parser -r /etc/apparmor.d/bwrap)\n\
         Do not set the sysctl to 0 instead: that lifts the restriction for every program on the host."
    )
}

/// `Some(true)` when the AppArmor restriction file says 1, `None` when it does not exist (not
/// Ubuntu, or an older kernel).
pub fn read_apparmor_restrict(path: &Path) -> Option<bool> {
    fs::read_to_string(path).ok().map(|s| s.trim() == "1")
}

/// Check 1 from a bwrap result and the AppArmor sysctl at `apparmor_sysctl` (injectable for tests).
pub fn check_userns(probe: &UsernsProbe, apparmor_sysctl: &Path, bwrap_path: &str) -> Check {
    const TITLE: &str = "user namespace and network isolation";
    match probe {
        UsernsProbe::Ran { interfaces } => {
            let others: Vec<&String> = interfaces.iter().filter(|i| *i != "lo").collect();
            if others.is_empty() {
                Check::new(TITLE, Status::Pass)
                    .line(format!("bwrap {bwrap_path}: user namespace created"))
                    .line(format!(
                        "interfaces in the sandbox: {}",
                        interfaces.join(", ")
                    ))
            } else {
                Check::new(TITLE, Status::Fail)
                    .line(format!(
                        "the sandbox can see network interfaces besides lo: {}",
                        others.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")
                    ))
                    .fix("bwrap must run with --unshare-all (a new network namespace); check that the bwrap on PATH is bubblewrap ≥ 0.11 and not a wrapper")
            }
        }
        UsernsProbe::NotRunnable { error } => {
            let mut c = Check::new(TITLE, Status::Fail).line(error.trim().to_owned());
            let mut fix = String::from(
                "install bubblewrap ≥ 0.11 so that `bwrap` is on the worker's PATH:\n\
                 Debian 13: apt install bubblewrap; Debian 12: from bookworm-backports, or build it from source (ARCH §10.1).",
            );
            if read_apparmor_restrict(apparmor_sysctl) == Some(true) {
                // Ubuntu: once installed, bwrap will hit the restriction too; say so now.
                c = c.line("this host also restricts unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns = 1): bwrap will need an AppArmor profile");
                fix.push_str("\n\nThen allow it user namespaces. ");
                fix.push_str(&apparmor_fix(bwrap_path));
            }
            c.fix(fix)
        }
        UsernsProbe::Failed { stderr } => {
            let base = Check::new(TITLE, Status::Fail).line(format!(
                "bwrap {bwrap_path} could not create its sandbox: {}",
                stderr.trim()
            ));
            if read_apparmor_restrict(apparmor_sysctl) == Some(true) {
                base.line("Ubuntu 的 AppArmor 禁止了非特权 user namespace (kernel.apparmor_restrict_unprivileged_userns = 1)")
                    .line(format!("Ubuntu's AppArmor forbids unprivileged user namespaces, so {bwrap_path} needs a profile that allows them"))
                    .fix(apparmor_fix(bwrap_path))
            } else {
                base.fix(
                    "bwrap needs unprivileged user namespaces. Check:\n\
                     - sysctl user.max_user_namespaces is greater than 0;\n\
                     - on older Debian kernels: sysctl kernel.unprivileged_userns_clone=1;\n\
                     - the worker's systemd unit does not set RestrictNamespaces= or PrivateUsers=;\n\
                     - in a container: run it with seccomp and apparmor unconfined (ARCH §10.2), or use the systemd deployment (§10.1)",
                )
            }
        }
    }
}

/// The interface names in a `/proc/net/dev` listing.
pub fn interfaces_of(proc_net_dev: &str) -> Vec<String> {
    proc_net_dev
        .lines()
        .skip(2)
        .filter_map(|l| l.split_once(':'))
        .map(|(name, _)| name.trim().to_owned())
        .filter(|n| !n.is_empty())
        .collect()
}

/// `bwrap` as found on PATH (what the worker will run), else the plain name.
pub fn bwrap_path() -> String {
    std::env::var_os("PATH")
        .and_then(|p| {
            std::env::split_paths(&p)
                .map(|d| d.join("bwrap"))
                .find(|c| c.is_file())
        })
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "bwrap".to_owned())
}

/// The minimal system binds every probe sandbox needs.
fn base_binds() -> Vec<String> {
    [
        "--die-with-parent",
        "--unshare-all",
        "--unshare-user",
        "--ro-bind",
        "/usr",
        "/usr",
        "--symlink",
        "usr/bin",
        "/bin",
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib64",
        "/lib64",
        "--ro-bind-try",
        "/etc/ld.so.cache",
        "/etc/ld.so.cache",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
    ]
    .map(String::from)
    .to_vec()
}

fn run_capture(argv: &[String]) -> Result<(i32, String, String), String> {
    let out = Command::new(&argv[0])
        .args(&argv[1..])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("cannot run {}: {e}", argv[0]))?;
    Ok((
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

/// Runs `bwrap --unshare-all --unshare-user … cat /proc/net/dev`.
pub fn probe_userns(bwrap: &str) -> UsernsProbe {
    let mut argv = vec![bwrap.to_owned()];
    argv.extend(base_binds());
    argv.extend(["--", "cat", "/proc/net/dev"].map(String::from));
    match run_capture(&argv) {
        Ok((0, stdout, _)) => UsernsProbe::Ran {
            interfaces: interfaces_of(&stdout),
        },
        Ok((code, _, stderr)) => UsernsProbe::Failed {
            stderr: if stderr.trim().is_empty() {
                format!("exit code {code}")
            } else {
                stderr
            },
        },
        Err(e) => UsernsProbe::NotRunnable { error: e },
    }
}

// ---------------------------------------------------------------------------------------------------
// Check 2: the bwrap options labtex relies on
// ---------------------------------------------------------------------------------------------------

const OPTIONS_SCRIPT: &str = r#"test -f /ovl/seed-probe || { echo "overlay: the seed file is not visible"; exit 10; }
echo x > /ovl/written || { echo "overlay: not writable"; exit 11; }
if head -c 2097152 /dev/zero > /tmp/big 2>/dev/null; then echo "--size is not enforced on /tmp"; exit 12; fi
if command -v unshare >/dev/null 2>&1 && unshare -U true 2>/dev/null; then echo "a nested user namespace could be created"; exit 13; fi
echo ok"#;

fn check_bwrap_options(bwrap: &str, scratch: &Path) -> Check {
    const TITLE: &str = "bwrap options (--disable-userns, --size, --tmp-overlay)";
    let seed = scratch.join("seed");
    if let Err(e) =
        fs::create_dir_all(&seed).and_then(|()| fs::write(seed.join("seed-probe"), b"x"))
    {
        return Check::new(TITLE, Status::Fail)
            .line(format!("cannot prepare {}: {e}", seed.display()));
    }
    let mut argv = vec![bwrap.to_owned()];
    argv.extend(base_binds());
    argv.extend(
        [
            "--disable-userns",
            "--size",
            "1048576",
            "--tmpfs",
            "/tmp",
            "--overlay-src",
            &seed.to_string_lossy(),
            "--tmp-overlay",
            "/ovl",
            "--",
            "sh",
            "-c",
            OPTIONS_SCRIPT,
        ]
        .map(String::from),
    );
    match run_capture(&argv) {
        Ok((0, _, _)) if !seed.join("written").exists() => Check::new(TITLE, Status::Pass)
            .line("nested user namespaces refused, /tmp size limited, overlay writes discarded"),
        Ok((0, _, _)) => Check::new(TITLE, Status::Fail)
            .line("a write to the overlay reached the seed directory on the host"),
        Ok((_, stdout, stderr)) => {
            let unknown = stderr
                .lines()
                .find(|l| l.contains("Unknown option") || l.contains("unrecognized option"));
            let c = Check::new(TITLE, Status::Fail);
            match unknown {
                Some(l) => c.line(format!("bwrap: {}", l.trim())).fix(
                    "labtex needs bubblewrap ≥ 0.11 (--disable-userns, --overlay-src/--tmp-overlay, --size).\n\
                     Debian 12: install bubblewrap from bookworm-backports, or build it from source; then check `bwrap --version`.",
                ),
                None => c
                    .line(format!("{} {}", stdout.trim(), stderr.trim()).trim().to_owned())
                    .fix("bwrap accepted the options but they did not take effect; check the bubblewrap version (≥ 0.11)"),
            }
        }
        Err(e) => Check::new(TITLE, Status::Fail).line(e),
    }
}

// ---------------------------------------------------------------------------------------------------
// Checks 4–7: the engine
// ---------------------------------------------------------------------------------------------------

fn first_line(argv: &[&str]) -> Result<String, String> {
    let argv: Vec<String> = argv.iter().map(|s| (*s).to_owned()).collect();
    let (code, stdout, stderr) = run_capture(&argv)?;
    let text = if stdout.trim().is_empty() {
        stderr
    } else {
        stdout
    };
    let line = text
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim()
        .to_owned();
    if code == 0 {
        Ok(line)
    } else {
        Err(format!("{} exited with {code}: {line}", argv[0]))
    }
}

fn check_engine(cfg: &Config, engine_impl: &str) -> Check {
    const TITLE: &str = "engine binaries and version";
    match cfg.engine {
        EngineKind::Fake => Check::new(TITLE, Status::Pass)
            .line("fake engine: this executable, run as /opt/labtex/fake-tex")
            .line(format!("engineImpl: {engine_impl}")),
        EngineKind::Tectonic => {
            let bin = cfg.tectonic.bin.to_string_lossy().into_owned();
            match first_line(&[&bin, "--version"]) {
                Ok(v) => {
                    let mut c = Check::new(TITLE, Status::Pass)
                        .line(format!("{bin}: {v}"))
                        .line(format!("engineImpl: {engine_impl}"));
                    let cache = &cfg.tectonic.cache_dir;
                    let warm = fs::read_dir(cache).is_ok_and(|mut d| d.next().is_some());
                    c = if warm {
                        c.line(format!("cache: {}", cache.display()))
                    } else {
                        Check {
                            status: Status::Warn,
                            ..c
                        }
                        .line(format!("cache {} is empty or missing", cache.display()))
                        .fix("fill it once, with network: npm run warm:tectonic")
                    };
                    // Bound into the sandbox; tectonic panics without them once its cache is a week
                    // past the last bundle check (sandbox/bwrap.rs, CA_CERT_DIRS).
                    if !CA_CERT_DIRS.iter().any(|d| Path::new(d).is_dir()) {
                        c.status = Status::Warn;
                        let fix = match c.fix.take() {
                            Some(f) => format!("{f}\n{}", tectonic::CA_CERTIFICATES_HINT),
                            None => tectonic::CA_CERTIFICATES_HINT.to_owned(),
                        };
                        c = c
                            .line(format!(
                                "no CA certificates in {}",
                                CA_CERT_DIRS.join(" or ")
                            ))
                            .fix(fix);
                    }
                    c
                }
                Err(e) => Check::new(TITLE, Status::Fail).line(e).fix(format!(
                    "install tectonic or set tectonic.bin in the worker config (now {bin})"
                )),
            }
        }
        EngineKind::Texlive => {
            let bin = &cfg.texlive.bin;
            let tool = |name: &str| bin.join(name).to_string_lossy().into_owned();
            let mut c = Check::new(TITLE, Status::Pass);
            let mut missing = Vec::new();
            match first_line(&[&tool("pdftex"), "--version"]) {
                Ok(v) => c = c.line(format!("pdftex: {v}")),
                Err(e) => missing.push(e),
            }
            match first_line(&[&tool("latexmk"), "-v"]) {
                Ok(v) => c = c.line(format!("latexmk: {v}")),
                Err(e) => missing.push(e),
            }
            for name in [
                "pdflatex",
                "xelatex",
                "lualatex",
                "xetex",
                "memoize-extract.pl",
                "epstopdf",
            ] {
                if !bin.join(name).exists() {
                    missing.push(format!("{} is missing", bin.join(name).display()));
                }
            }
            c = c.line(format!("engineImpl: {engine_impl}"));
            if !cfg.texlive.latexmkrc.is_file() {
                missing.push(format!(
                    "latexmkrc {} is missing",
                    cfg.texlive.latexmkrc.display()
                ));
            }
            if missing.is_empty() {
                c
            } else {
                let mut c = Check {
                    status: Status::Fail,
                    ..c
                };
                for m in missing {
                    c = c.line(m);
                }
                c.fix("install TeX Live 2026 scheme-full (deploy/texlive.profile) and point texlive.root / texlive.bin at it; install deploy/latexmkrc as /etc/labtex/latexmkrc")
            }
        }
    }
}

fn hash_of(text: &str) -> String {
    sha256_hex(text.as_bytes())
}

/// A scratch copy of the configuration whose blobs, builds, work and cache directories live in
/// `dir`, so the checks never touch real projects.
fn scratch_config(cfg: &Config, dir: &Path) -> Config {
    let mut c = cfg.clone();
    c.blobs_dir = dir.join("blobs");
    c.builds_dir = dir.join("builds");
    c.work_root = dir.join("work");
    c.cache_root = dir.join("cache");
    c
}

/// Compiles `text` as `main.tex` through the real job path: `Ok(duration, memoize report)` when it gave
/// a PDF without errors, else a description of what came back.
async fn compile(
    ctx: &Arc<WorkerCtx>,
    project: u64,
    text: &str,
    compiler: Compiler,
    memoize: bool,
) -> Result<(Duration, Option<MemoizeReport>), String> {
    let cfg = &ctx.cfg;
    let hash = hash_of(text);
    let blob = workdir::blob_path(&cfg.blobs_dir, &hash);
    fs::create_dir_all(blob.parent().expect("blob dir")).map_err(|e| e.to_string())?;
    fs::write(&blob, text).map_err(|e| e.to_string())?;
    let job_id = format!("{:0>8}-{}", project, &random_hex(2));
    let req = JobRequest {
        protocol: ProtocolVersion,
        job_id: BuildId::try_from(job_id.as_str()).map_err(|e| e.to_string())?,
        project_id: std::num::NonZeroU64::new(project).expect("non-zero"),
        stage: Stage::Fast,
        compiler,
        main_path: NonEmptyString::try_from("main.tex").expect("non-empty"),
        shell_escape: ShellEscape::Off,
        include_only: None,
        format_policy: FormatPolicy::Off,
        memoize,
        allow_project_latexmkrc: false,
        manifest: vec![ManifestEntry {
            path: NonEmptyString::try_from("main.tex").expect("non-empty"),
            hash: Sha256Hex::try_from(hash).map_err(|e| e.to_string())?,
            size: text.len() as u64,
        }],
        out_dir: NonEmptyString::try_from(format!("{project}/{job_id}.tmp")).expect("non-empty"),
        limits: JobLimits {
            timeout_ms: 60_000,
            memory_mb: boot::DEFAULT_JOB_MEMORY_MB,
            cpu_percent: 200,
            tasks_max: 256,
            fsize_mb: 1024,
            tmp_mb: 256,
            output_max_mb: 300,
        },
    };
    let t = Instant::now();
    let r = job::run_job(ctx.clone(), req, CancelToken::new()).await;
    let took = t.elapsed();
    // A PDF alone is not enough: tectonic runs with -Z continue-on-errors and writes one past errors
    // such as a file missing from its cache.
    if r.status == JobStatus::Finished && r.has_pdf && r.scan.errors == 0 {
        Ok((took, r.memoize))
    } else {
        let tail: String = r
            .stdout_tail
            .lines()
            .rev()
            .take(12)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        // tectonic's panic for want of CA certificates, wherever it is in the output (check_hello).
        let ca = if tectonic::lacks_ca_certificates(&r.stdout_tail) {
            "\ntectonic: No CA certificates were loaded from the system"
        } else {
            ""
        };
        Err(format!(
            "status {:?}, reason {:?}, hasPdf {}, errors {}{}\n{tail}{ca}",
            r.status,
            r.reason,
            r.has_pdf,
            r.scan.errors,
            r.error.map(|e| format!(", {e}")).unwrap_or_default()
        ))
    }
}

async fn check_hello(ctx: &Arc<WorkerCtx>) -> Check {
    const TITLE: &str = "compile a hello document";
    let compiler = match ctx.cfg.engine {
        EngineKind::Tectonic => Compiler::Xelatex,
        _ => Compiler::Pdflatex,
    };
    match compile(ctx, 1, HELLO, compiler, false).await {
        Ok((t, _)) => Check::new(TITLE, Status::Pass).line(format!(
            "{} produced a PDF in {} ms",
            ctx.engine_impl,
            t.as_millis()
        )),
        Err(e) => {
            let fix = match ctx.cfg.engine {
                EngineKind::Tectonic if tectonic::lacks_ca_certificates(&e) => {
                    tectonic::CA_CERTIFICATES_HINT
                }
                EngineKind::Tectonic => {
                    "tectonic runs with --only-cached: fill its cache once with network (npm run warm:tectonic)"
                }
                EngineKind::Texlive => {
                    "see the engine output above; the TeX Live installation or the sandbox binds (texlive.root) are wrong"
                }
                EngineKind::Fake => {
                    "the fake engine failed; the worker executable must be readable by the worker user"
                }
            };
            let mut c = Check::new(TITLE, Status::Fail);
            for l in e.lines() {
                c = c.line(l.to_owned());
            }
            c.fix(fix)
        }
    }
}

async fn check_fonts(ctx: &Arc<WorkerCtx>) -> Check {
    const TITLE: &str = "font lookup speed (xelatex, lualatex)";
    if ctx.cfg.engine != EngineKind::Texlive {
        return Check::skipped(TITLE, "texlive only");
    }
    let mut c = Check::new(TITLE, Status::Pass);
    for (i, compiler) in [Compiler::Xelatex, Compiler::Lualatex]
        .into_iter()
        .enumerate()
    {
        match compile(ctx, 2 + i as u64, FONTS, compiler, false).await {
            Ok((t, _)) if t <= FONT_COMPILE_LIMIT => {
                c = c.line(format!("{compiler:?}: {} ms", t.as_millis()));
            }
            Ok((t, _)) => {
                c.status = Status::Fail;
                c = c.line(format!(
                    "{compiler:?}: {} ms (limit {} ms)",
                    t.as_millis(),
                    FONT_COMPILE_LIMIT.as_millis()
                ));
            }
            Err(e) => {
                c.status = Status::Fail;
                c = c.line(format!("{compiler:?}: {e}"));
            }
        }
    }
    if c.status == Status::Fail {
        c = c.fix(
            "the font caches are not warm: link TeX Live's fontconfig file and rebuild the caches (ARCH §10.1):\n\
             ln -s /usr/local/texlive/2026/texmf-var/fonts/conf/texlive-fontconfig.conf /etc/fonts/conf.d/09-texlive.conf && fc-cache -fsv\n\
             sudo -u labtex-worker env TEXMFVAR=<texmfVarSeed> XDG_CACHE_HOME=<texmfVarSeed>/cache sh -c 'luaotfload-tool -u && fc-cache -v'",
        );
    }
    c
}

async fn check_helpers(ctx: &Arc<WorkerCtx>, scratch: &Path) -> Check {
    const TITLE: &str = HELPERS;
    if ctx.cfg.engine != EngineKind::Texlive {
        return Check::skipped(TITLE, "texlive only");
    }
    let work = scratch.join("helpers");
    if let Err(e) = fs::create_dir_all(&work) {
        return Check::new(TITLE, Status::Fail).line(e.to_string());
    }
    let mut c = Check::new(TITLE, Status::Pass);
    // memoize: TeX Live 2026 broke the plain injection, and extraction once ran with the wrong
    // arguments and without PDF::API2; each of those gives errors, no PDF or nothing extracted here.
    match compile(ctx, 4, MEMOIZE, Compiler::Pdflatex, true).await {
        Ok((t, Some(m))) if m.injected && m.extracted >= 1 && m.error.is_none() => {
            c = c.line(format!(
                "memoize: {} extern(s) extracted, {} ms",
                m.extracted,
                t.as_millis()
            ));
        }
        Ok((_, m)) => {
            c.status = Status::Fail;
            c = c.line(format!("memoize: compiled, but {m:?}"));
        }
        Err(e) => {
            c.status = Status::Fail;
            c = c.line("memoize:");
            for l in e.lines() {
                c = c.line(l.to_owned());
            }
        }
    }
    let argv = ["epstopdf", "--version"];
    let cmd = ctx.sandboxed(
        &work,
        "",
        ShellEscape::Off,
        None,
        Vec::new(),
        argv.map(String::from).to_vec(),
        RunLimits {
            timeout: Duration::from_secs(30),
            memory_mb: 512,
            cpu_percent: 100,
            tasks_max: 64,
            fsize_mb: 16,
            tmp_mb: 16,
        },
        "selftest".into(),
    );
    match ctx.launcher.run(cmd, &CancelToken::new()).await {
        Ok(o)
            if o.end
                == (RunEnd::Exited {
                    code: Some(0),
                    signal: None,
                }) =>
        {
            let v = o
                .output
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("")
                .trim()
                .to_owned();
            c = c.line(format!("{}: {v}", argv[0]));
        }
        Ok(o) => {
            c.status = Status::Fail;
            c = c.line(format!(
                "{} failed ({:?}): {}",
                argv[0],
                o.end,
                o.output.trim()
            ));
        }
        Err(e) => {
            c.status = Status::Fail;
            c = c.line(format!("{}: {e}", argv[0]));
        }
    }
    if c.status == Status::Fail {
        c = c.fix(
            "memoize-extract.pl and epstopdf come with TeX Live scheme-full; memoize-extract.pl needs \
             PDF::API2 (apt install libpdf-api2-perl), epstopdf needs ghostscript (apt install ghostscript). \
             An error from memoize.sty itself means engine::MEMOIZE_INJECTION no longer suits this LaTeX",
        );
    }
    c
}

// ---------------------------------------------------------------------------------------------------
// Check 8: permissions
// ---------------------------------------------------------------------------------------------------

/// What check 8 found for one path that must stay unreadable.
fn must_be_unreadable(path: &Path, is_dir: bool, own_uid: u32, c: &mut Check) {
    let Ok(meta) = fs::metadata(path) else {
        c.lines
            .push(format!("{} does not exist yet", path.display()));
        return;
    };
    let readable = if is_dir {
        fs::read_dir(path).is_ok()
    } else {
        fs::File::open(path)
            .and_then(|mut f| f.read(&mut [0u8; 1]))
            .is_ok()
    };
    if !readable {
        c.lines
            .push(format!("{} is not readable (good)", path.display()));
    } else if meta.uid() == own_uid {
        // Development: core and worker run as the same user, so the check cannot hold.
        if c.status == Status::Pass {
            c.status = Status::Warn;
        }
        c.lines.push(format!(
            "{} is readable: it belongs to the worker's own user (a single-user development setup)",
            path.display()
        ));
    } else {
        c.status = Status::Fail;
        c.lines
            .push(format!("{} is readable by the worker", path.display()));
        c.fix = Some(
            "core's data must not be readable by the labtex group: run core with UMask=0077 (labtex-core.service), \
             chmod 0600 labtex.db* and 0700 git/ git-home/ tmp/, and run the worker as labtex-worker (ARCH §3.1, §10.1)"
                .into(),
        );
    }
}

/// Check 8 against `data_dir` (`<dataDir>`, the parent of `blobsDir`).
pub fn check_permissions(cfg: &Config) -> Check {
    // /proc/self belongs to the effective uid.
    let own_uid = fs::metadata("/proc/self")
        .map(|m| m.uid())
        .unwrap_or(u32::MAX);
    check_permissions_for(cfg, own_uid)
}

/// [`check_permissions`] for a process running as `own_uid`.
pub fn check_permissions_for(cfg: &Config, own_uid: u32) -> Check {
    const TITLE: &str = "permissions";
    let mut c = Check::new(TITLE, Status::Pass);
    if own_uid == 0 {
        // Root reads everything, so the answers below would say nothing about the worker; and a
        // worker running as root would defeat the separation from core's data (§3.1).
        c.status = Status::Fail;
        return c
            .line("selftest runs as root: the permission checks only mean something as the worker's user")
            .fix("run it as the worker's user, as the unit does: sudo -u labtex-worker labtex-worker selftest --config /etc/labtex/worker.json");
    }
    if let Some(data_dir) = cfg.blobs_dir.parent() {
        must_be_unreadable(&data_dir.join("labtex.db"), false, own_uid, &mut c);
        must_be_unreadable(&data_dir.join("git"), true, own_uid, &mut c);
    }
    // A probe blob must be readable (through the labtex group in production).
    match first_blob(&cfg.blobs_dir) {
        Some(blob) => match fs::File::open(&blob).and_then(|mut f| f.read(&mut [0u8; 1])) {
            Ok(_) => c.lines.push(format!("blob {} is readable", blob.display())),
            Err(e) => {
                c.status = Status::Fail;
                c.lines
                    .push(format!("cannot read blob {}: {e}", blob.display()));
                c.fix = Some("blobs/ must be 2750 labtex:labtex with files 0440, and the worker user must be in the labtex group (SupplementaryGroups=labtex)".into());
            }
        },
        None => match fs::read_dir(&cfg.blobs_dir) {
            Ok(_) => c.lines.push(format!(
                "{} is readable (no blob yet)",
                cfg.blobs_dir.display()
            )),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => c.lines.push(format!(
                "{} does not exist yet (core creates it)",
                cfg.blobs_dir.display()
            )),
            Err(e) => {
                c.status = Status::Fail;
                c.lines
                    .push(format!("cannot list {}: {e}", cfg.blobs_dir.display()));
                c.fix = Some(
                    "the worker user must be in the labtex group (SupplementaryGroups=labtex)"
                        .into(),
                );
            }
        },
    }
    // builds/ must be writable: the worker writes <projectId>/<buildId>.tmp there.
    let probe = cfg.builds_dir.join(format!(".selftest-{}", random_hex(4)));
    match fs::write(&probe, b"x").and_then(|()| fs::remove_file(&probe)) {
        Ok(()) => c
            .lines
            .push(format!("{} is writable", cfg.builds_dir.display())),
        Err(e) => {
            c.status = Status::Fail;
            c.lines
                .push(format!("cannot write in {}: {e}", cfg.builds_dir.display()));
            c.fix = Some("builds/ must be 2770 labtex:labtex and the worker user in the labtex group; the unit needs BindPaths=/var/lib/labtex/builds".into());
        }
    }
    c
}

fn first_blob(blobs: &Path) -> Option<PathBuf> {
    let a = fs::read_dir(blobs)
        .ok()?
        .filter_map(Result::ok)
        .find(|e| e.path().is_dir())?;
    let b = fs::read_dir(a.path())
        .ok()?
        .filter_map(Result::ok)
        .find(|e| e.path().is_dir())?;
    fs::read_dir(b.path())
        .ok()?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .find(|p| p.is_file())
}

// ---------------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------------

/// Runs every check on this host. `cfg` is the loaded configuration. Nothing outside a scratch
/// directory under `workRoot` is changed: the limiter is only probed, and the compile checks use
/// their own blobs, builds, work and cache directories.
pub fn run_checks(cfg: Config, self_exe: PathBuf) -> (Vec<Check>, Vec<(String, String)>) {
    run_checks_on(cfg, self_exe, &Host::current())
}

/// [`run_checks`] with the host's bwrap and AppArmor sysctl given explicitly.
pub fn run_checks_on(
    cfg: Config,
    self_exe: PathBuf,
    host: &Host,
) -> (Vec<Check>, Vec<(String, String)>) {
    let mut checks = Vec::with_capacity(TOTAL);
    let mut summary = vec![(
        "sandbox".to_owned(),
        match cfg.sandbox {
            SandboxKind::Bwrap => "bwrap",
            SandboxKind::None => "none",
        }
        .to_owned(),
    )];
    let bwrap = host.bwrap.as_str();
    let scratch_root = cfg.work_root.join(format!("selftest-{}", random_hex(4)));
    let sandbox_ok = if cfg.sandbox == SandboxKind::Bwrap {
        let c1 = check_userns(&probe_userns(bwrap), &host.apparmor_sysctl, bwrap);
        let ok = c1.status != Status::Fail;
        checks.push(c1);
        checks.push(if ok {
            check_bwrap_options(bwrap, &scratch_root)
        } else {
            Check::skipped(
                "bwrap options (--disable-userns, --size, --tmp-overlay)",
                "needs check 1",
            )
        });
        ok
    } else {
        let why = "sandbox \"none\" (--insecure-dev, fake engine only)";
        checks.push(Check::skipped("user namespace and network isolation", why));
        checks.push(Check::skipped(
            "bwrap options (--disable-userns, --size, --tmp-overlay)",
            why,
        ));
        true
    };

    // 3. Limiter: only probed. Setting up cgroup mode would reorganise the unit's cgroup, after which
    //    systemd could not start `serve` in it (see `limiter::probe`).
    let ctx = match limiter::probe(cfg.limiter) {
        Ok(probe) => {
            let mut c = Check::new("limiter", Status::Pass);
            c.lines = probe.report;
            match probe.kind {
                LimiterKind::Rlimit => {
                    c.status = Status::Warn;
                    c = c.line("rlimit only: no per-job memory or process accounting (the admin page shows a warning)")
                        .fix("run the worker under a systemd unit with Delegate=yes (deploy/labtex-worker.service)");
                }
                LimiterKind::Cgroup => {
                    c = c.line(
                        "checks 5–7 run with rlimits: the cgroup is set up by `serve`, not here",
                    );
                }
                LimiterKind::SystemdRun => {}
            }
            summary.push(("limiter".into(), limiter::kind_name(probe.kind).into()));
            let scratch_cfg = scratch_config(&cfg, &scratch_root);
            match boot::ctx_with(scratch_cfg, self_exe, limiter::without_setup(probe.kind)) {
                Ok(ctx) => {
                    checks.push(c);
                    Some(Arc::new(ctx))
                }
                Err(e) => {
                    checks.push(Check {
                        status: Status::Fail,
                        ..c.line(format!("{e:#}"))
                    });
                    None
                }
            }
        }
        Err(e) => {
            checks.push(
                Check::new("limiter", Status::Fail)
                    .line(format!("{e:#}"))
                    .fix("set \"limiter\": \"auto\" or run under a unit with Delegate=yes"),
            );
            summary.push(("limiter".into(), "unavailable".into()));
            None
        }
    };
    let engine_impl = crate::config::engine_impl(&cfg);
    checks.push(check_engine(&cfg, &engine_impl));
    summary.push(("engineImpl".into(), engine_impl));

    match (&ctx, sandbox_ok) {
        (Some(ctx), true) => {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");
            rt.block_on(async {
                checks.push(check_hello(ctx).await);
                checks.push(check_fonts(ctx).await);
                checks.push(check_helpers(ctx, &scratch_root).await);
            });
        }
        _ => {
            let why = if sandbox_ok {
                "needs check 3"
            } else {
                "needs check 1"
            };
            checks.push(Check::skipped("compile a hello document", why));
            checks.push(Check::skipped("font lookup speed (xelatex, lualatex)", why));
            checks.push(Check::skipped(HELPERS, why));
        }
    }
    checks.push(check_permissions(&cfg));
    let _ = crate::fsx::remove_tree(&scratch_root);
    (checks, summary)
}

/// `labtex-worker selftest [--config <worker.json>] [--insecure-dev]`.
pub fn main(args: &[String]) -> ExitCode {
    let opts = match boot::Options::parse(args) {
        Ok(o) => o,
        Err(e) => {
            eprintln!("labtex-worker selftest: {e:#}");
            return ExitCode::from(2);
        }
    };
    let cfg = match boot::load_config(&opts) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("labtex-worker selftest: {e:#}");
            println!("selftest: the configuration could not be loaded");
            return ExitCode::from(1);
        }
    };
    let self_exe = match boot::self_exe() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("labtex-worker selftest: {e:#}");
            return ExitCode::from(1);
        }
    };
    println!(
        "labtex-worker selftest: config {}, engine {:?}, sandbox {:?}",
        opts.config_path().display(),
        cfg.engine,
        cfg.sandbox
    );
    let (checks, summary) = run_checks(cfg, self_exe);
    print!("{}", render(&checks, &summary));
    ExitCode::from(exit_code(&checks))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sysctl(value: Option<&str>) -> (tempfile::TempDir, PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("apparmor_restrict_unprivileged_userns");
        if let Some(v) = value {
            fs::write(&p, v).unwrap();
        }
        (d, p)
    }

    #[test]
    fn userns_failure_with_apparmor_restriction_prints_the_profile_fix() {
        let (_d, path) = sysctl(Some("1\n"));
        let probe = UsernsProbe::Failed {
            stderr: "bwrap: setting up uid map: Permission denied\n".into(),
        };
        let c = check_userns(&probe, &path, "/usr/bin/bwrap");
        assert_eq!(c.status, Status::Fail);
        let text = render(std::slice::from_ref(&c), &[]);
        assert!(text.contains("AppArmor"), "{text}");
        assert!(text.contains("Ubuntu 的 AppArmor 禁止了非特权 user namespace"));
        assert!(text.contains("profile bwrap /usr/bin/bwrap flags=(unconfined)"));
        assert!(text.contains("userns,"));
        assert!(text.contains("apparmor_parser -r /etc/apparmor.d/bwrap"));
        assert!(text.contains("Permission denied"));
        assert_ne!(exit_code(&[c]), 0);
    }

    #[test]
    fn userns_failure_without_the_restriction_gives_a_generic_hint() {
        for value in [Some("0\n"), None] {
            let (_d, path) = sysctl(value);
            let probe = UsernsProbe::Failed {
                stderr: "bwrap: No permissions to create new namespace".into(),
            };
            let c = check_userns(&probe, &path, "/usr/bin/bwrap");
            assert_eq!(c.status, Status::Fail);
            let text = render(std::slice::from_ref(&c), &[]);
            assert!(!text.contains("apparmor_parser"), "{text}");
            assert!(text.contains("user.max_user_namespaces"));
            assert_ne!(exit_code(&[c]), 0);
        }
    }

    #[test]
    fn a_missing_bwrap_is_told_to_be_installed() {
        let probe = UsernsProbe::NotRunnable {
            error: "cannot run bwrap: No such file or directory (os error 2)".into(),
        };
        let (_d, off) = sysctl(None);
        let c = check_userns(&probe, &off, "bwrap");
        assert_eq!(c.status, Status::Fail);
        let text = render(std::slice::from_ref(&c), &[]);
        assert!(text.contains("install bubblewrap"), "{text}");
        assert!(!text.contains("user.max_user_namespaces"), "{text}");
        assert!(!text.contains("apparmor_parser"), "{text}");
        // On Ubuntu the profile will be needed next; it names where the package installs bwrap.
        let (_d, on) = sysctl(Some("1\n"));
        let text = render(&[check_userns(&probe, &on, "bwrap")], &[]);
        assert!(text.contains("install bubblewrap"), "{text}");
        assert!(
            text.contains("profile bwrap /usr/bin/bwrap flags=(unconfined)"),
            "{text}"
        );
    }

    #[test]
    fn userns_success_requires_an_isolated_network() {
        let (_d, path) = sysctl(Some("1"));
        let ok = UsernsProbe::Ran {
            interfaces: vec!["lo".into()],
        };
        let c = check_userns(&ok, &path, "/usr/bin/bwrap");
        assert_eq!(c.status, Status::Pass);
        assert_eq!(exit_code(&[c]), 0);
        let leaky = UsernsProbe::Ran {
            interfaces: vec!["lo".into(), "eth0".into()],
        };
        let c = check_userns(&leaky, &path, "/usr/bin/bwrap");
        assert_eq!(c.status, Status::Fail);
        assert!(c.lines[0].contains("eth0"));
    }

    #[test]
    fn proc_net_dev_parsing() {
        let text = "Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0\n";
        assert_eq!(interfaces_of(text), ["lo"]);
    }

    #[test]
    fn warnings_and_skips_do_not_fail() {
        let checks = [
            Check::new("a", Status::Pass),
            Check::new("b", Status::Warn),
            Check::new("c", Status::Skip),
        ];
        assert_eq!(exit_code(&checks), 0);
        let out = render(&checks, &[("sandbox".into(), "bwrap".into())]);
        assert!(out.contains("\nsandbox=bwrap\n"));
        assert!(out.contains("1 passed, 1 warnings, 0 failed, 1 skipped"));
    }

    #[test]
    fn permissions_check_on_a_fresh_data_dir() {
        let d = tempfile::tempdir().unwrap();
        let mut cfg = crate::config::resolve(
            crate::config::parse_raw(
                r#"{ "workerId": "w", "listen": "127.0.0.1:0", "secretFile": "/s", "engine": "fake" }"#,
            )
            .unwrap(),
        )
        .unwrap();
        cfg.blobs_dir = d.path().join("blobs");
        cfg.builds_dir = d.path().join("builds");
        fs::create_dir_all(&cfg.builds_dir).unwrap();
        let c = check_permissions(&cfg);
        assert_eq!(c.status, Status::Pass, "{c:?}");
        // Our own database file is readable: a development setup, a warning.
        fs::write(d.path().join("labtex.db"), b"x").unwrap();
        let c = check_permissions(&cfg);
        assert_eq!(c.status, Status::Warn, "{c:?}");
        // builds/ missing: the worker cannot write its outputs.
        cfg.builds_dir = d.path().join("nope/builds");
        assert_eq!(check_permissions(&cfg).status, Status::Fail);
    }

    #[test]
    fn permissions_check_refuses_to_judge_as_root() {
        let d = tempfile::tempdir().unwrap();
        let mut cfg = crate::config::resolve(
            crate::config::parse_raw(
                r#"{ "workerId": "w", "listen": "127.0.0.1:0", "secretFile": "/s", "engine": "fake" }"#,
            )
            .unwrap(),
        )
        .unwrap();
        cfg.blobs_dir = d.path().join("blobs");
        cfg.builds_dir = d.path().join("builds");
        let c = check_permissions_for(&cfg, 0);
        assert_eq!(c.status, Status::Fail);
        assert!(c.fix.unwrap().contains("sudo -u labtex-worker"));
    }
}
