//! Per-job resource limits (ARCH §6.10): a delegated cgroup v2 subtree when there is one, else
//! `systemd-run --user --scope`, else plain rlimits. The choice is made once at startup (`limiter:
//! "auto"` probes in that order); `selftest` prints the probe.

use std::fs;
use std::io::{self, Write};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, anyhow};

use crate::config::LimiterChoice;
use crate::protocol::LimiterKind;
use crate::util::random_hex;

const CGROUP_FS: &str = "/sys/fs/cgroup";

/// The limits that apply to one sandboxed run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunLimits {
    pub timeout: Duration,
    pub memory_mb: u64,
    pub cpu_percent: u32,
    pub tasks_max: u32,
    pub fsize_mb: u64,
    /// Size of the sandbox's `/tmp` (a bwrap argument rather than a cgroup limit).
    pub tmp_mb: u64,
}

impl From<&crate::protocol::JobLimits> for RunLimits {
    fn from(l: &crate::protocol::JobLimits) -> Self {
        RunLimits {
            timeout: Duration::from_millis(l.timeout_ms),
            memory_mb: l.memory_mb,
            cpu_percent: l.cpu_percent,
            tasks_max: l.tasks_max,
            fsize_mb: l.fsize_mb,
            tmp_mb: l.tmp_mb,
        }
    }
}

/// The delegated cgroup the worker manages (`G` in §6.10), set up by [`init_cgroup`].
#[derive(Debug, Clone)]
pub struct CgroupRoot {
    pub path: PathBuf,
    /// Whether the `cpu` controller could be enabled (memory and pids are required).
    pub cpu: bool,
}

/// The limiter in use.
#[derive(Debug, Clone)]
pub enum Limiter {
    Cgroup(CgroupRoot),
    SystemdRun,
    Rlimit,
}

impl Limiter {
    pub fn kind(&self) -> LimiterKind {
        match self {
            Limiter::Cgroup(_) => LimiterKind::Cgroup,
            Limiter::SystemdRun => LimiterKind::SystemdRun,
            Limiter::Rlimit => LimiterKind::Rlimit,
        }
    }

    /// `systemd-run --user --scope --quiet --collect -p MemoryMax=… -p MemorySwapMax=0 -p CPUQuota=…%
    /// -p TasksMax=… --` in systemd-run mode, nothing otherwise.
    pub fn command_prefix(&self, l: &RunLimits) -> Vec<String> {
        match self {
            Limiter::SystemdRun => systemd_run_prefix(l),
            _ => Vec::new(),
        }
    }

    /// `RLIMIT_AS` = 2 × memoryMb, only in rlimit mode (§6.10).
    pub fn address_space_limit(&self, l: &RunLimits) -> Option<u64> {
        match self {
            Limiter::Rlimit => Some(l.memory_mb.saturating_mul(2 * 1024 * 1024)),
            _ => None,
        }
    }
}

pub fn systemd_run_prefix(l: &RunLimits) -> Vec<String> {
    vec![
        "systemd-run".into(),
        "--user".into(),
        "--scope".into(),
        "--quiet".into(),
        "--collect".into(),
        "-p".into(),
        format!("MemoryMax={}M", l.memory_mb),
        "-p".into(),
        "MemorySwapMax=0".into(),
        "-p".into(),
        format!("CPUQuota={}%", l.cpu_percent),
        "-p".into(),
        format!("TasksMax={}", l.tasks_max),
        "--".into(),
    ]
}

/// Picks the limiter from the configuration and the probe results (§6.10 order). Pure, so the order
/// is unit-tested; `Err` explains why an explicitly configured limiter cannot be used.
pub fn choose(
    choice: LimiterChoice,
    cgroup: &Result<(), String>,
    systemd_run: &Result<(), String>,
) -> Result<LimiterKind, String> {
    match choice {
        LimiterChoice::Auto => Ok(if cgroup.is_ok() {
            LimiterKind::Cgroup
        } else if systemd_run.is_ok() {
            LimiterKind::SystemdRun
        } else {
            LimiterKind::Rlimit
        }),
        LimiterChoice::Cgroup => cgroup
            .clone()
            .map(|()| LimiterKind::Cgroup)
            .map_err(|why| format!("limiter \"cgroup\" is configured but unavailable: {why}")),
        LimiterChoice::SystemdRun => systemd_run
            .clone()
            .map(|()| LimiterKind::SystemdRun)
            .map_err(|why| format!("limiter \"systemd-run\" is configured but unavailable: {why}")),
        LimiterChoice::Rlimit => Ok(LimiterKind::Rlimit),
    }
}

/// The cgroup this process is in (`0::/…` in `/proc/self/cgroup`), as a path under /sys/fs/cgroup.
/// A process that [`init_cgroup`] already moved into `G/supervisor` reports `G`.
pub fn own_cgroup() -> Option<PathBuf> {
    let text = fs::read_to_string("/proc/self/cgroup").ok()?;
    let rel = text.lines().find_map(|l| l.strip_prefix("0::"))?;
    let rel = rel.trim().trim_start_matches('/');
    let rel = rel.strip_suffix("/supervisor").unwrap_or(rel);
    Some(Path::new(CGROUP_FS).join(rel))
}

/// The systemd unit owning cgroup `g` (its last component when that is a `.service` or `.scope`),
/// and whether it belongs to a user manager (`…/user@<uid>.service/…`).
pub fn systemd_unit_of(g: &Path) -> Option<(String, bool)> {
    let name = g.file_name()?.to_str()?;
    if !(name.ends_with(".service") || name.ends_with(".scope")) {
        return None;
    }
    let user = g.components().any(|c| {
        c.as_os_str()
            .to_str()
            .is_some_and(|s| s.starts_with("user@") && s.ends_with(".service"))
    }) && !name.starts_with("user@");
    Some((name.to_owned(), user))
}

/// `systemctl [--user] show -p Delegate <unit>`: `Some(true)` for `Delegate=yes`, `None` when
/// systemctl cannot answer.
pub fn systemd_delegate(unit: &str, user: bool) -> Option<bool> {
    let mut cmd = std::process::Command::new("systemctl");
    if user {
        cmd.arg("--user");
    }
    let out = cmd
        .args(["show", "-p", "Delegate", "--", unit])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let value = text.lines().find_map(|l| l.strip_prefix("Delegate="))?;
    Some(value.trim() == "yes")
}

/// Whether `g` is a delegated cgroup we can manage (§6.10): the memory and pids controllers are
/// available and `cgroup.subtree_control` is writable. Changes nothing.
///
/// Writable is not enough on its own: a user's terminal scope is usually writable by that user too,
/// and reorganising it would surprise both the user and systemd. So when `g` is a systemd unit, the
/// unit must also have `Delegate=yes` (asked through `delegated`, i.e. [`systemd_delegate`]); without
/// systemd (a container with its own cgroup namespace) writability decides.
pub fn probe_cgroup(
    g: &Path,
    delegated: &dyn Fn(&str, bool) -> Option<bool>,
) -> Result<(), String> {
    let controllers = fs::read_to_string(g.join("cgroup.controllers"))
        .map_err(|e| format!("cannot read {}/cgroup.controllers: {e}", g.display()))?;
    for needed in ["memory", "pids"] {
        if !controllers.split_whitespace().any(|c| c == needed) {
            return Err(format!(
                "the {needed} controller is not delegated to {} (available: {})",
                g.display(),
                controllers.trim()
            ));
        }
    }
    fs::OpenOptions::new()
        .write(true)
        .open(g.join("cgroup.subtree_control"))
        .map_err(|e| {
            format!(
                "{}/cgroup.subtree_control is not writable ({e}); run under a unit with Delegate=yes",
                g.display()
            )
        })?;
    if let Some((unit, user)) = systemd_unit_of(g)
        && delegated(&unit, user) == Some(false)
    {
        return Err(format!(
            "{unit} does not have Delegate=yes (systemd owns its cgroup); run the worker under a unit \
             with Delegate=yes, or `systemd-run --user --scope -p Delegate=yes …` in development"
        ));
    }
    Ok(())
}

/// Whether `systemd-run --user --scope` works (a user session with a systemd user manager).
pub fn probe_systemd_run() -> Result<(), String> {
    let out = std::process::Command::new("systemd-run")
        .args([
            "--user",
            "--scope",
            "--quiet",
            "--collect",
            "-p",
            "MemoryMax=64M",
            "true",
        ])
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("cannot run systemd-run: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!(
            "systemd-run --user failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

/// The outcome of [`probe`]: the limiter `serve` would use, the delegated cgroup when that is
/// `cgroup`, and a human-readable account of the probe (for logs and `selftest`).
#[derive(Debug, Clone)]
pub struct Probe {
    pub kind: LimiterKind,
    pub cgroup: Option<PathBuf>,
    pub report: Vec<String>,
}

/// Picks the limiter without changing anything (§6.10 order). `selftest` stops here: it runs as
/// the unit's `ExecStartPre=`, in the same cgroup the main process is started in afterwards, and if
/// it enabled controllers in `G/cgroup.subtree_control` systemd could no longer place `serve` in
/// `G` ("no internal processes": spawning fails with `EBUSY`).
pub fn probe(choice: LimiterChoice) -> Result<Probe> {
    let mut report = Vec::new();
    let g = own_cgroup();
    let cgroup = match &g {
        // Only probe when cgroup mode could be chosen: the probe asks systemd over D-Bus.
        Some(g) if matches!(choice, LimiterChoice::Auto | LimiterChoice::Cgroup) => {
            probe_cgroup(g, &systemd_delegate)
        }
        Some(_) => Err("not probed".to_owned()),
        None => Err("this process is not in a cgroup v2 hierarchy".to_owned()),
    };
    report.push(match &cgroup {
        Ok(()) => format!("cgroup: usable ({})", g.as_ref().unwrap().display()),
        Err(why) => format!("cgroup: no — {why}"),
    });
    // Only probe systemd-run when it could be chosen.
    let systemd_run = if cgroup.is_ok() && choice == LimiterChoice::Auto {
        Err("not probed (cgroup comes first)".to_owned())
    } else if matches!(choice, LimiterChoice::Auto | LimiterChoice::SystemdRun) {
        probe_systemd_run()
    } else {
        Err("not probed".to_owned())
    };
    report.push(match &systemd_run {
        Ok(()) => "systemd-run --user --scope: usable".to_owned(),
        Err(why) => format!("systemd-run --user --scope: no — {why}"),
    });
    let kind = choose(choice, &cgroup, &systemd_run).map_err(|e| anyhow!(e))?;
    report.push(format!("chosen: {}", kind_name(kind)));
    Ok(Probe {
        kind,
        cgroup: g.filter(|_| kind == LimiterKind::Cgroup),
        report,
    })
}

/// Probes and sets up the limiter for `serve`. In cgroup mode this moves every process of `G` (this
/// one, and in development the `cargo` that started it) into `G/supervisor/`, removes leftover
/// `job-*` groups of an earlier run, and enables `+memory +pids +cpu` for the children. Returns the
/// limiter and the probe report.
pub fn setup(choice: LimiterChoice) -> Result<(Limiter, Vec<String>)> {
    let p = probe(choice)?;
    let limiter = match (p.kind, &p.cgroup) {
        (LimiterKind::Cgroup, Some(g)) => Limiter::Cgroup(init_cgroup(g)?),
        (LimiterKind::Cgroup, None) => return Err(anyhow!("cgroup mode without a cgroup")),
        (LimiterKind::SystemdRun, _) => Limiter::SystemdRun,
        (LimiterKind::Rlimit, _) => Limiter::Rlimit,
    };
    Ok((limiter, p.report))
}

/// The limiter `selftest` runs its compile checks with, for a probe result: everything but cgroup
/// mode works without setting anything up; cgroup mode would need [`init_cgroup`], which `selftest`
/// must not run (see [`probe`]), so its checks fall back to rlimits.
pub fn without_setup(kind: LimiterKind) -> Limiter {
    match kind {
        LimiterKind::SystemdRun => Limiter::SystemdRun,
        LimiterKind::Cgroup | LimiterKind::Rlimit => Limiter::Rlimit,
    }
}

pub fn kind_name(k: LimiterKind) -> &'static str {
    match k {
        LimiterKind::Cgroup => "cgroup",
        LimiterKind::SystemdRun => "systemd-run",
        LimiterKind::Rlimit => "rlimit",
    }
}

fn write_file(path: &Path, value: &str) -> io::Result<()> {
    let mut f = fs::OpenOptions::new().write(true).open(path)?;
    f.write_all(value.as_bytes())
}

/// Sets up `G` for job sub-groups (§6.10, verified on this machine in §0.5 item 3).
pub fn init_cgroup(g: &Path) -> Result<CgroupRoot> {
    let supervisor = g.join("supervisor");
    match fs::create_dir(&supervisor) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => {
            return Err(e).with_context(|| format!("creating {}", supervisor.display()));
        }
        _ => {}
    }
    // "No internal processes": G may only enable controllers for its children once it holds no
    // processes itself. New processes can appear while we move (threads are moved with their
    // process), so repeat a few times.
    for _ in 0..10 {
        let procs = fs::read_to_string(g.join("cgroup.procs"))
            .with_context(|| format!("reading {}/cgroup.procs", g.display()))?;
        let pids: Vec<&str> = procs.split_whitespace().collect();
        if pids.is_empty() {
            break;
        }
        for pid in pids {
            // A process that exited meanwhile is fine to skip.
            let _ = write_file(&supervisor.join("cgroup.procs"), pid);
        }
    }
    // Leftovers of an earlier run of the worker in the same cgroup.
    if let Ok(rd) = fs::read_dir(g) {
        for e in rd.filter_map(Result::ok) {
            let name = e.file_name();
            if name.to_str().is_some_and(|n| n.starts_with("job-")) {
                let _ = write_file(&e.path().join("cgroup.kill"), "1");
                std::thread::sleep(Duration::from_millis(20));
                let _ = fs::remove_dir(e.path());
            }
        }
    }
    let available = fs::read_to_string(g.join("cgroup.controllers")).unwrap_or_default();
    let has = |c: &str| available.split_whitespace().any(|x| x == c);
    for c in ["memory", "pids"] {
        write_file(&g.join("cgroup.subtree_control"), &format!("+{c}"))
            .with_context(|| format!("enabling the {c} controller in {}", g.display()))?;
    }
    let cpu = has("cpu") && write_file(&g.join("cgroup.subtree_control"), "+cpu").is_ok();
    Ok(CgroupRoot {
        path: g.to_owned(),
        cpu,
    })
}

/// Resource usage of a finished job group.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CgroupStats {
    pub cpu_ms: Option<u64>,
    pub mem_peak_mb: Option<u64>,
    pub oom_kills: u64,
}

/// `G/job-<name>`: one sandboxed run.
#[derive(Debug)]
pub struct JobCgroup {
    path: PathBuf,
    procs: OwnedFd,
}

impl CgroupRoot {
    /// `mkdir G/job-<label>-<rand>` with `memory.max`, `memory.swap.max = 0`, `pids.max`, `cpu.max`,
    /// and `cgroup.procs` opened for the `pre_exec` hook.
    pub fn create_job(&self, label: &str, l: &RunLimits) -> Result<JobCgroup> {
        let path = self.path.join(format!("job-{label}-{}", random_hex(3)));
        fs::create_dir(&path).with_context(|| format!("creating {}", path.display()))?;
        let setup = || -> Result<OwnedFd> {
            write_file(&path.join("memory.max"), &format!("{}M", l.memory_mb))
                .context("memory.max")?;
            // Absent when the kernel has no swap accounting; there is then no swap to limit.
            match write_file(&path.join("memory.swap.max"), "0") {
                Err(e) if e.kind() != io::ErrorKind::NotFound => {
                    return Err(e).context("memory.swap.max");
                }
                _ => {}
            }
            write_file(&path.join("pids.max"), &l.tasks_max.to_string()).context("pids.max")?;
            if self.cpu {
                write_file(
                    &path.join("cpu.max"),
                    &format!("{} 100000", u64::from(l.cpu_percent) * 1000),
                )
                .context("cpu.max")?;
            }
            let procs = fs::OpenOptions::new()
                .write(true)
                .open(path.join("cgroup.procs"))
                .context("cgroup.procs")?;
            Ok(procs.into())
        };
        match setup() {
            Ok(procs) => Ok(JobCgroup { path, procs }),
            Err(e) => {
                let _ = fs::remove_dir(&path);
                Err(e)
            }
        }
    }
}

impl JobCgroup {
    pub fn procs_fd(&self) -> BorrowedFd<'_> {
        self.procs.as_fd()
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Kills every process in the group (`cgroup.kill`, kernel ≥ 5.14; else SIGKILL to each pid).
    pub fn kill(&self) {
        if write_file(&self.path.join("cgroup.kill"), "1").is_ok() {
            return;
        }
        if let Ok(procs) = fs::read_to_string(self.path.join("cgroup.procs")) {
            for pid in procs
                .split_whitespace()
                .filter_map(|p| p.parse::<i32>().ok())
            {
                let _ = crate::sandbox::preexec::sys::kill(pid, libc::SIGKILL);
            }
        }
    }

    fn populated(&self) -> bool {
        fs::read_to_string(self.path.join("cgroup.events"))
            .map(|t| t.lines().any(|l| l.trim() == "populated 1"))
            .unwrap_or(false)
    }

    pub fn stats(&self) -> CgroupStats {
        let read = |name: &str| fs::read_to_string(self.path.join(name)).ok();
        let field = |text: &str, key: &str| {
            text.lines().find_map(|l| {
                let (k, v) = l.split_once(' ')?;
                (k == key).then(|| v.trim().parse::<u64>().ok()).flatten()
            })
        };
        CgroupStats {
            cpu_ms: read("cpu.stat")
                .and_then(|t| field(&t, "usage_usec"))
                .map(|us| us / 1000),
            mem_peak_mb: read("memory.peak")
                .and_then(|t| t.trim().parse::<u64>().ok())
                .map(|b| b.div_ceil(1024 * 1024)),
            oom_kills: read("memory.events")
                .and_then(|t| field(&t, "oom_kill"))
                .unwrap_or(0),
        }
    }

    /// Waits until the group is empty (killing what is left after 2 s), reads its statistics and
    /// removes it.
    pub async fn finish(self) -> CgroupStats {
        let mut waited = Duration::ZERO;
        while self.populated() && waited < Duration::from_secs(2) {
            tokio::time::sleep(Duration::from_millis(20)).await;
            waited += Duration::from_millis(20);
        }
        if self.populated() {
            self.kill();
            for _ in 0..100 {
                if !self.populated() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
        let stats = self.stats();
        let path = self.path.clone();
        drop(self.procs);
        for _ in 0..50 {
            match fs::remove_dir(&path) {
                Ok(()) => break,
                Err(e) if e.raw_os_error() == Some(libc::EBUSY) => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(e) => {
                    tracing::warn!(cgroup = %path.display(), error = %e, "could not remove job cgroup");
                    break;
                }
            }
        }
        stats
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_prefers_cgroup_then_systemd_run_then_rlimit() {
        let ok = Ok(());
        let no = Err("no".to_owned());
        assert_eq!(
            choose(LimiterChoice::Auto, &ok, &ok),
            Ok(LimiterKind::Cgroup)
        );
        assert_eq!(
            choose(LimiterChoice::Auto, &no, &ok),
            Ok(LimiterKind::SystemdRun)
        );
        assert_eq!(
            choose(LimiterChoice::Auto, &no, &no),
            Ok(LimiterKind::Rlimit)
        );
    }

    #[test]
    fn selftest_never_sets_up_a_cgroup() {
        assert_eq!(
            without_setup(LimiterKind::Cgroup).kind(),
            LimiterKind::Rlimit
        );
        assert_eq!(
            without_setup(LimiterKind::SystemdRun).kind(),
            LimiterKind::SystemdRun
        );
        assert_eq!(
            without_setup(LimiterKind::Rlimit).kind(),
            LimiterKind::Rlimit
        );
    }

    #[test]
    fn explicit_choices_must_be_available() {
        let ok = Ok(());
        let no = Err("why".to_owned());
        assert!(
            choose(LimiterChoice::Cgroup, &no, &ok)
                .unwrap_err()
                .contains("why")
        );
        assert!(choose(LimiterChoice::SystemdRun, &ok, &no).is_err());
        assert_eq!(
            choose(LimiterChoice::Rlimit, &ok, &ok),
            Ok(LimiterKind::Rlimit)
        );
        assert_eq!(
            choose(LimiterChoice::SystemdRun, &no, &ok),
            Ok(LimiterKind::SystemdRun)
        );
    }

    #[test]
    fn systemd_run_prefix_carries_the_limits() {
        let l = RunLimits {
            timeout: Duration::from_secs(1),
            memory_mb: 2048,
            cpu_percent: 200,
            tasks_max: 256,
            fsize_mb: 1024,
            tmp_mb: 256,
        };
        let p = systemd_run_prefix(&l);
        assert_eq!(
            &p[..5],
            ["systemd-run", "--user", "--scope", "--quiet", "--collect"]
        );
        for want in [
            "MemoryMax=2048M",
            "MemorySwapMax=0",
            "CPUQuota=200%",
            "TasksMax=256",
        ] {
            assert!(p.iter().any(|x| x == want), "{want}");
        }
        assert_eq!(p.last().unwrap(), "--");
        assert_eq!(
            Limiter::Rlimit.address_space_limit(&l),
            Some(4096 * 1024 * 1024)
        );
        assert_eq!(Limiter::SystemdRun.address_space_limit(&l), None);
    }

    #[test]
    fn probe_cgroup_explains_a_missing_delegation() {
        let t = tempfile::tempdir().unwrap();
        let no_systemd = |_: &str, _: bool| None;
        fs::write(t.path().join("cgroup.controllers"), "cpu\n").unwrap();
        assert!(
            probe_cgroup(t.path(), &no_systemd)
                .unwrap_err()
                .contains("memory")
        );
        fs::write(t.path().join("cgroup.controllers"), "cpu memory pids\n").unwrap();
        assert!(
            probe_cgroup(t.path(), &no_systemd)
                .unwrap_err()
                .contains("subtree_control")
        );
        fs::write(t.path().join("cgroup.subtree_control"), "").unwrap();
        assert_eq!(probe_cgroup(t.path(), &no_systemd), Ok(()));
    }

    #[test]
    fn probe_cgroup_requires_delegate_yes_for_systemd_units() {
        let root = tempfile::tempdir().unwrap();
        let g = root
            .path()
            .join("user.slice/user@1000.service/app.slice/app-term-1.scope");
        fs::create_dir_all(&g).unwrap();
        fs::write(g.join("cgroup.controllers"), "memory pids\n").unwrap();
        fs::write(g.join("cgroup.subtree_control"), "").unwrap();
        // A writable terminal scope without Delegate=yes is not ours to reorganise.
        let asked = std::cell::RefCell::new(Vec::new());
        let not_delegated = |unit: &str, user: bool| {
            asked.borrow_mut().push((unit.to_owned(), user));
            Some(false)
        };
        let err = probe_cgroup(&g, &not_delegated).unwrap_err();
        assert!(err.contains("Delegate=yes"), "{err}");
        assert_eq!(*asked.borrow(), [("app-term-1.scope".to_owned(), true)]);
        assert_eq!(probe_cgroup(&g, &|_, _| Some(true)), Ok(()));
        // systemctl unavailable: writability decides.
        assert_eq!(probe_cgroup(&g, &|_, _| None), Ok(()));
    }

    #[test]
    fn systemd_units_are_recognised() {
        assert_eq!(
            systemd_unit_of(Path::new(
                "/sys/fs/cgroup/system.slice/labtex-worker.service"
            )),
            Some(("labtex-worker.service".to_owned(), false))
        );
        assert_eq!(
            systemd_unit_of(Path::new(
                "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/run-p1.scope"
            )),
            Some(("run-p1.scope".to_owned(), true))
        );
        // The user manager itself is a system unit.
        assert_eq!(
            systemd_unit_of(Path::new(
                "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service"
            )),
            Some(("user@1000.service".to_owned(), false))
        );
        assert_eq!(
            systemd_unit_of(Path::new("/sys/fs/cgroup/docker/abc")),
            None
        );
    }
}
