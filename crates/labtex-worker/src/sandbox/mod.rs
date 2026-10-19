//! Running one command in the sandbox under the limiter (ARCH §6.9, §6.10): spawn with the `pre_exec`
//! hook, collect a bounded tail of stdout + stderr, enforce the wall-clock timeout, honour
//! cancellation, kill the whole process tree, and read the cgroup's statistics.

pub mod bwrap;
pub mod limiter;
pub mod preexec;

use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Regex;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader};

use self::limiter::{CgroupStats, Limiter, RunLimits};
use self::preexec::{ChildLimits, sys};
use crate::util::{CancelToken, Tail};

/// `stdoutTail` is at most 8 KiB (§6.6).
pub const OUTPUT_TAIL_BYTES: usize = 8 * 1024;

static RUN_NUMBER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"Run number \d+ of rule '(?:pdf|xe|lua)latex'").expect("valid regex")
});

/// How a run ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunEnd {
    /// The process exited on its own (`code` for a normal exit, `signal` if it was killed by one we
    /// did not send).
    Exited {
        code: Option<i32>,
        signal: Option<i32>,
    },
    TimedOut,
    Cancelled,
}

#[derive(Debug, Clone)]
pub struct RunOutcome {
    pub end: RunEnd,
    /// The last 8 KiB of stdout and stderr, interleaved as read.
    pub output: String,
    /// latexmk's `Run number N of rule '…latex'` lines seen.
    pub passes: u32,
    pub elapsed: Duration,
    /// bwrap itself failed before starting the command (its first `bwrap: …` line).
    pub sandbox_error: Option<String>,
    pub stats: CgroupStats,
}

impl RunOutcome {
    /// A SIGKILL (directly, or as bwrap's `128 + 9`) that the worker did not send.
    pub fn killed_by_someone_else(&self) -> bool {
        matches!(
            self.end,
            RunEnd::Exited {
                code: Some(137),
                ..
            } | RunEnd::Exited {
                signal: Some(9),
                ..
            }
        )
    }
}

/// One command to run.
#[derive(Debug, Clone)]
pub struct Command {
    /// The full command: `bwrap … -- <engine argv>`, or the engine argv itself without a sandbox.
    pub argv: Vec<String>,
    /// Working directory and environment of the process itself. With bwrap they do not matter (bwrap
    /// clears the environment and changes directory inside); without a sandbox they are the job's.
    pub cwd: PathBuf,
    pub env: Option<Vec<(String, String)>>,
    pub limits: RunLimits,
    /// Names the job's cgroup (`job-<label>-<rand>`).
    pub label: String,
}

/// Starts sandboxed commands with the configured limiter.
#[derive(Debug, Clone)]
pub struct Launcher {
    pub limiter: Arc<Limiter>,
}

impl Launcher {
    pub fn new(limiter: Limiter) -> Self {
        Launcher {
            limiter: Arc::new(limiter),
        }
    }

    /// Runs `cmd` to completion, timeout or cancellation. Errors are failures to start it at all
    /// (missing binary, cgroup setup); the caller reports those as `sandbox` / `internal`.
    pub async fn run(&self, cmd: Command, cancel: &CancelToken) -> std::io::Result<RunOutcome> {
        let started = Instant::now();
        let mut argv = self.limiter.command_prefix(&cmd.limits);
        argv.extend(cmd.argv.iter().cloned());
        let mut c = tokio::process::Command::new(&argv[0]);
        c.args(&argv[1..])
            .current_dir(&cmd.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(env) = &cmd.env {
            c.env_clear();
            c.envs(env.iter().map(|(k, v)| (k, v)));
        }
        let cgroup = match &*self.limiter {
            Limiter::Cgroup(root) => Some(
                root.create_job(&cmd.label, &cmd.limits)
                    .map_err(|e| std::io::Error::other(format!("{e:#}")))?,
            ),
            _ => None,
        };
        let child_limits = ChildLimits {
            fsize_bytes: cmd.limits.fsize_mb.saturating_mul(1024 * 1024),
            cpu_seconds: cmd.limits.timeout.as_millis().div_ceil(1000) as u64 + 5,
            address_space_bytes: self.limiter.address_space_limit(&cmd.limits),
        };
        preexec::install(&mut c, child_limits, cgroup.as_ref().map(|g| g.procs_fd()));
        let mut child = match c.spawn() {
            Ok(child) => child,
            Err(e) => {
                if let Some(g) = cgroup {
                    g.finish().await;
                }
                return Err(e);
            }
        };
        let pgid = child.id().map(|p| p as i32);

        let tail = Arc::new(Mutex::new(Tail::new(OUTPUT_TAIL_BYTES)));
        let passes = Arc::new(Mutex::new(0u32));
        let first_stderr = Arc::new(Mutex::new(None::<String>));
        let out_task = tokio::spawn(read_lines(
            child.stdout.take(),
            tail.clone(),
            passes.clone(),
            None,
        ));
        let err_task = tokio::spawn(read_lines(
            child.stderr.take(),
            tail.clone(),
            passes.clone(),
            Some(first_stderr.clone()),
        ));

        let kill = |cgroup: &Option<limiter::JobCgroup>| {
            if let Some(g) = cgroup {
                g.kill();
            }
            if let Some(pgid) = pgid {
                let _ = sys::killpg(pgid, libc::SIGKILL);
            }
        };
        let end = tokio::select! {
            status = child.wait() => {
                let status = status?;
                RunEnd::Exited { code: status.code(), signal: status.signal() }
            }
            () = tokio::time::sleep(cmd.limits.timeout) => {
                kill(&cgroup);
                let _ = child.wait().await;
                RunEnd::TimedOut
            }
            () = cancel.cancelled() => {
                kill(&cgroup);
                let _ = child.wait().await;
                RunEnd::Cancelled
            }
        };
        // Whatever the ending, nothing of this run may survive it: the process group (outside the
        // sandbox) and, in cgroup mode, the whole group.
        if let Some(pgid) = pgid {
            let _ = sys::killpg(pgid, libc::SIGKILL);
        }
        // The pipes close when the last writer exits; do not wait forever for a straggler.
        for task in [out_task, err_task] {
            let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
        }
        let stats = match cgroup {
            Some(g) => g.finish().await,
            None => CgroupStats::default(),
        };
        let output = tail.lock().expect("tail lock").to_string_lossy();
        let first = first_stderr.lock().expect("stderr lock").clone();
        let sandbox_error = match (&end, first) {
            (RunEnd::Exited { .. }, Some(line)) if line.starts_with("bwrap: ") => Some(line),
            _ => None,
        };
        let passes = *passes.lock().expect("passes lock");
        Ok(RunOutcome {
            end,
            output,
            passes,
            elapsed: started.elapsed(),
            sandbox_error,
            stats,
        })
    }
}

async fn read_lines<R: AsyncRead + Unpin>(
    pipe: Option<R>,
    tail: Arc<Mutex<Tail>>,
    passes: Arc<Mutex<u32>>,
    first_line: Option<Arc<Mutex<Option<String>>>>,
) {
    let Some(pipe) = pipe else { return };
    let mut reader = BufReader::new(pipe);
    let mut line = Vec::with_capacity(256);
    loop {
        line.clear();
        // Bounded: a line without a newline is cut every 64 KiB.
        match (&mut reader)
            .take(64 * 1024)
            .read_until(b'\n', &mut line)
            .await
        {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let text = String::from_utf8_lossy(&line);
        if RUN_NUMBER.is_match(&text) {
            *passes.lock().expect("passes lock") += 1;
        }
        if let Some(first) = &first_line {
            let mut f = first.lock().expect("stderr lock");
            if f.is_none() {
                *f = Some(text.trim_end().chars().take(500).collect());
            }
        }
        tail.lock().expect("tail lock").push(&line);
    }
}

/// `PATH` inside the sandbox: `<dir>:/usr/bin`, or just `/usr/bin` when `dir` is `/usr/bin`.
pub fn path_env(dir: Option<&Path>) -> String {
    match dir {
        Some(d) if d != Path::new("/usr/bin") => format!("{}:/usr/bin", d.display()),
        _ => "/usr/bin".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits(timeout_ms: u64) -> RunLimits {
        RunLimits {
            timeout: Duration::from_millis(timeout_ms),
            memory_mb: 512,
            cpu_percent: 100,
            tasks_max: 64,
            fsize_mb: 16,
            tmp_mb: 16,
        }
    }

    fn sh(script: &str, timeout_ms: u64) -> Command {
        Command {
            argv: vec!["sh".into(), "-c".into(), script.into()],
            cwd: std::env::temp_dir(),
            env: None,
            limits: limits(timeout_ms),
            label: "t".into(),
        }
    }

    #[tokio::test]
    async fn collects_output_and_exit_code() {
        let l = Launcher::new(Limiter::Rlimit);
        let out = l
            .run(
                sh(
                    "echo hello; echo \"Run number 1 of rule 'pdflatex'\" >&2; exit 3",
                    5000,
                ),
                &CancelToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(
            out.end,
            RunEnd::Exited {
                code: Some(3),
                signal: None
            }
        );
        assert!(out.output.contains("hello"));
        assert_eq!(out.passes, 1);
        assert_eq!(out.sandbox_error, None);
    }

    #[tokio::test]
    async fn timeout_kills_the_process_group() {
        let l = Launcher::new(Limiter::Rlimit);
        let t = Instant::now();
        let out = l
            .run(sh("sleep 30 & sleep 30; wait", 300), &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(out.end, RunEnd::TimedOut);
        assert!(t.elapsed() < Duration::from_secs(3), "{:?}", t.elapsed());
    }

    #[tokio::test]
    async fn cancel_stops_the_run() {
        let l = Launcher::new(Limiter::Rlimit);
        let cancel = CancelToken::new();
        let c2 = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            c2.cancel();
        });
        let out = l.run(sh("sleep 30", 30_000), &cancel).await.unwrap();
        assert_eq!(out.end, RunEnd::Cancelled);
    }

    #[tokio::test]
    async fn rlimits_apply_to_the_child() {
        let l = Launcher::new(Limiter::Rlimit);
        let out = l
            .run(
                sh(
                    "ulimit -f; ulimit -n; ulimit -c; cat /proc/self/oom_score_adj",
                    5000,
                ),
                &CancelToken::new(),
            )
            .await
            .unwrap();
        let lines: Vec<&str> = out.output.lines().collect();
        // sh reports RLIMIT_FSIZE in 512-byte blocks: 16 MiB = 32768.
        assert_eq!(lines, ["32768", "1024", "0", "1000"]);
    }

    #[test]
    fn path_env_avoids_duplicates() {
        assert_eq!(path_env(None), "/usr/bin");
        assert_eq!(path_env(Some(Path::new("/usr/bin"))), "/usr/bin");
        assert_eq!(
            path_env(Some(Path::new("/usr/local/texlive/2026/bin/x86_64-linux"))),
            "/usr/local/texlive/2026/bin/x86_64-linux:/usr/bin"
        );
    }
}
