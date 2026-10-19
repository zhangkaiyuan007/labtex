//! The cgroup limiter (ARCH §6.10, §9.4 "限制器"), run as `npm run test:cgroup`:
//!
//! ```text
//! systemd-run --user --scope --quiet -p Delegate=yes cargo test -p labtex-worker -- --ignored cgroup
//! ```
//!
//! Outside a delegated cgroup these tests fail with an explanation instead of silently passing. The
//! last one starts its own transient `Delegate=yes` service through the systemd user manager, the way
//! `deploy/labtex-worker.service` runs `selftest` before `serve`.

mod common;

use std::process::Command;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use common::{Env, WORKER_EXE, main_tex};
use labtex_worker::config::LimiterChoice;
use labtex_worker::protocol::{EngineKind, JobFailReason, JobStatus, LimiterKind, SandboxKind};
use labtex_worker::sandbox::limiter::{self, Limiter};

/// The limiter is set up once per process: it moves the process into `G/supervisor` (§6.10).
fn cgroup_limiter() -> Limiter {
    static L: OnceLock<Result<Limiter, String>> = OnceLock::new();
    L.get_or_init(|| {
        let (l, report) = limiter::setup(LimiterChoice::Auto).map_err(|e| format!("{e:#}"))?;
        if l.kind() == LimiterKind::Cgroup {
            Ok(l)
        } else {
            Err(format!(
                "limiter auto chose {:?}, not cgroup; run under `systemd-run --user --scope -p Delegate=yes`:\n{}",
                l.kind(),
                report.join("\n")
            ))
        }
    })
    .clone()
    .unwrap_or_else(|e| panic!("{e}"))
}

fn env() -> Env {
    Env::new(EngineKind::Fake, SandboxKind::Bwrap, cgroup_limiter())
}

#[tokio::test]
#[ignore = "needs a delegated cgroup: npm run test:cgroup"]
async fn cgroup_oom_is_reported_with_peak_memory() {
    require_bwrap!();
    let env = env();
    let mut req = env.job(1, env.manifest(&[("main.tex", &main_tex(&["oom"]))]));
    req.limits.memory_mb = 64;
    let r = env.run(req).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert_eq!(r.reason, Some(JobFailReason::Oom), "{r:?}");
    assert!(!r.has_pdf);
    let peak = r.timings.mem_peak_mb.expect("memPeakMb in cgroup mode");
    assert!(peak <= 64, "peak {peak} MB above memory.max");
    assert!(r.timings.cpu_ms.is_some());
}

#[tokio::test]
#[ignore = "needs a delegated cgroup: npm run test:cgroup"]
async fn cgroup_jobs_report_usage_and_leave_no_group_behind() {
    require_bwrap!();
    let env = env();
    let r = env
        .run(env.job(2, env.manifest(&[("main.tex", &main_tex(&[]))])))
        .await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(r.has_pdf);
    assert!(
        r.timings.cpu_ms.is_some() && r.timings.mem_peak_mb.is_some(),
        "{:?}",
        r.timings
    );
    let Limiter::Cgroup(root) = &*env.ctx.launcher.limiter else {
        unreachable!()
    };
    // Job groups are removed once the job ends (only supervisor/ remains, plus other tests' jobs).
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let jobs: Vec<String> = std::fs::read_dir(&root.path)
            .unwrap()
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|n| n.starts_with("job-") && n.contains(r.job_id.as_str()))
            .collect();
        if jobs.is_empty() {
            break;
        }
        assert!(Instant::now() < deadline, "left behind: {jobs:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
#[ignore = "needs a delegated cgroup: npm run test:cgroup"]
async fn cgroup_timeout_kills_the_whole_group() {
    require_bwrap!();
    let env = env();
    let mut req = env.job(
        3,
        env.manifest(&[("main.tex", &main_tex(&["outcome=timeout"]))]),
    );
    req.limits.timeout_ms = 800;
    let t = Instant::now();
    let r = env.run(req).await;
    assert_eq!(r.status, JobStatus::Timeout);
    assert!(
        t.elapsed() < Duration::from_millis(1800),
        "{:?}",
        t.elapsed()
    );
}

/// `selftest` as the `ExecStartPre=` of a `Delegate=yes` unit (deploy/labtex-worker.service): it reports
/// `limiter=cgroup`, and leaves the unit's cgroup as it found it, so systemd can still start the main
/// process there. Setting the cgroup up (moving into `supervisor/`, enabling controllers) is `serve`'s
/// job; when `selftest` did it, starting the main process failed with "Device or resource busy".
#[test]
#[ignore = "needs a systemd user manager: npm run test:cgroup"]
fn cgroup_selftest_as_exec_start_pre_leaves_the_unit_startable() {
    require_bwrap!();
    let d = tempfile::tempdir().unwrap();
    let dir = d.path().display();
    std::fs::create_dir_all(d.path().join("builds")).unwrap();
    std::fs::write(d.path().join("secret"), "s").unwrap();
    let cfg = d.path().join("worker.json");
    std::fs::write(
        &cfg,
        format!(
            r#"{{ "workerId": "t", "listen": "127.0.0.1:0", "secretFile": "{dir}/secret", "blobsDir": "{dir}/blobs",
                 "buildsDir": "{dir}/builds", "workRoot": "{dir}/work", "cacheRoot": "{dir}/cache",
                 "engine": "fake", "sandbox": "bwrap", "limiter": "auto" }}"#
        ),
    )
    .unwrap();
    let out = Command::new("systemd-run")
        .args([
            "--user",
            "--wait",
            "--pipe",
            "--quiet",
            "--collect",
            "-p",
            "Delegate=yes",
        ])
        .arg("-p")
        .arg(format!(
            "ExecStartPre={WORKER_EXE} selftest --config {}",
            cfg.display()
        ))
        .args(["/bin/sh", "-c", "echo main-started"])
        .output()
        .expect("systemd-run");
    let text =
        String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{text}");
    assert!(text.lines().any(|l| l == "limiter=cgroup"), "{text}");
    assert!(
        text.contains("[5/8] compile a hello document: PASS"),
        "{text}"
    );
    assert!(text.lines().any(|l| l == "main-started"), "{text}");
}
