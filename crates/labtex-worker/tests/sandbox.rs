//! ARCH §6.9 / §6.10 / §9.4 "沙箱": what a sandboxed process can and cannot do, and how runs end
//! (timeout, crash, a sandbox that cannot start).

mod common;

use std::fs;
use std::time::{Duration, Instant};

use common::{Env, main_tex};
use labtex_worker::protocol::{
    EngineKind, JobFailReason, JobStatus, NonEmptyString, SandboxKind, ShellEscape,
};
use labtex_worker::sandbox::limiter::{Limiter, RunLimits};
use labtex_worker::sandbox::{RunEnd, RunOutcome};
use labtex_worker::util::{CancelToken, random_hex};

fn limits(tmp_mb: u64) -> RunLimits {
    RunLimits {
        timeout: Duration::from_secs(30),
        memory_mb: 1024,
        cpu_percent: 200,
        tasks_max: 64,
        fsize_mb: 1024,
        tmp_mb,
    }
}

/// Runs `sh -c script` in the §6.9 sandbox of the fake engine, with `work` bound at /work.
async fn sh(env: &Env, work: &std::path::Path, script: &str, tmp_mb: u64) -> RunOutcome {
    let cmd = env.ctx.sandboxed(
        work,
        "",
        ShellEscape::Off,
        None,
        Vec::new(),
        vec!["sh".into(), "-c".into(), script.into()],
        limits(tmp_mb),
        "sbx".into(),
    );
    env.ctx
        .launcher
        .run(cmd, &CancelToken::new())
        .await
        .expect("the sandbox starts")
}

fn exit_code(o: &RunOutcome) -> Option<i32> {
    match o.end {
        RunEnd::Exited { code, .. } => code,
        _ => None,
    }
}

#[tokio::test]
async fn no_network_inside() {
    require_bwrap!();
    let env = Env::fake();
    let o = sh(&env, env.dir.path(), "getent hosts example.com", 16).await;
    assert_ne!(exit_code(&o), Some(0), "{}", o.output);
    let o = sh(&env, env.dir.path(), "cat /proc/net/dev", 16).await;
    let ifaces: Vec<&str> = o
        .output
        .lines()
        .skip(2)
        .filter_map(|l| l.split_once(':'))
        .map(|(n, _)| n.trim())
        .collect();
    assert_eq!(ifaces, ["lo"]);
}

#[tokio::test]
async fn usr_is_read_only_and_work_is_writable() {
    require_bwrap!();
    let env = Env::fake();
    let work = env.dir.path().join("w");
    fs::create_dir(&work).unwrap();
    let o = sh(&env, &work, "echo x > /usr/x", 16).await;
    assert_ne!(exit_code(&o), Some(0));
    let o = sh(&env, &work, "echo hello > /work/x", 16).await;
    assert_eq!(exit_code(&o), Some(0), "{}", o.output);
    assert_eq!(fs::read_to_string(work.join("x")).unwrap(), "hello\n");
    // Nothing of the host's home or secrets is visible.
    let o = sh(
        &env,
        &work,
        "test -e /home || test -e /root || test -e /etc/labtex/worker.secret",
        16,
    )
    .await;
    assert_ne!(exit_code(&o), Some(0), "host paths are visible");
}

#[tokio::test]
async fn tmp_is_size_limited() {
    require_bwrap!();
    let env = Env::fake();
    // §9.4 verbatim: 300 MB into the 256 MiB /tmp fails.
    let o = sh(&env, env.dir.path(), "head -c 300M /dev/zero > /tmp/x", 256).await;
    assert_ne!(exit_code(&o), Some(0), "{}", o.output);
    let o = sh(
        &env,
        env.dir.path(),
        "head -c 1M /dev/zero > /tmp/x && test -d /tmp/home",
        256,
    )
    .await;
    assert_eq!(exit_code(&o), Some(0), "{}", o.output);
}

#[tokio::test]
async fn nested_user_namespaces_are_refused() {
    require_bwrap!();
    let env = Env::fake();
    let o = sh(&env, env.dir.path(), "unshare -U true", 16).await;
    assert_ne!(exit_code(&o), Some(0), "{}", o.output);
}

#[tokio::test]
async fn the_environment_is_the_sandbox_s_own() {
    require_bwrap!();
    let env = Env::fake();
    let o = sh(&env, env.dir.path(), "env | sort", 16).await;
    for want in [
        "HOME=/tmp/home",
        "TEXMFVAR=/texmf-var",
        "XDG_CACHE_HOME=/texmf-var/cache",
        "openout_any=p",
        "shell_escape=f",
        "TZ=UTC",
    ] {
        assert!(
            o.output.lines().any(|l| l == want),
            "{want} missing:\n{}",
            o.output
        );
    }
    assert!(
        !o.output.contains("CARGO"),
        "the host environment leaked:\n{}",
        o.output
    );
}

#[tokio::test]
async fn a_timeout_kills_everything_within_a_second() {
    require_bwrap!();
    let env = Env::fake();
    // A unique main file name makes the engine's command line findable with pgrep.
    let name = format!("timeout-{}.tex", random_hex(6));
    let mut req = env.job(
        1,
        env.manifest(&[(name.as_str(), &main_tex(&["outcome=timeout"]))]),
    );
    req.main_path = NonEmptyString::try_from(name.as_str()).unwrap();
    req.limits.timeout_ms = 1000;
    let t = Instant::now();
    let r = env.run(req).await;
    let took = t.elapsed();
    assert_eq!(r.status, JobStatus::Timeout);
    assert!(
        took < Duration::from_millis(2000),
        "killed {took:?} after start"
    );
    assert!(r.artifacts.is_empty());
    let left = std::process::Command::new("pgrep")
        .args(["-f", &name])
        .output()
        .unwrap();
    assert!(
        !left.status.success(),
        "processes survived: {}",
        String::from_utf8_lossy(&left.stdout)
    );
}

#[tokio::test]
async fn a_crash_is_a_finished_run_without_pdf() {
    require_bwrap!();
    let env = Env::fake();
    let req = env.job(
        2,
        env.manifest(&[("main.tex", &main_tex(&["outcome=crash"]))]),
    );
    let r = env.run(req.clone()).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(!r.has_pdf);
    assert_ne!(r.exit_code, Some(0));
    assert_eq!(r.reason, None);
    // The partial log is still collected for the user.
    assert!(env.out(&req).join("output.log").is_file());
}

#[tokio::test]
async fn failed_and_errors_outcomes() {
    require_bwrap!();
    let env = Env::fake();
    let r = env.run(env.job(3, env.fixture("error"))).await;
    assert_eq!(r.status, JobStatus::Finished);
    assert!(r.has_pdf);
    assert_eq!(r.exit_code, Some(1));
    assert_eq!(r.scan.errors, 1, "{r:?}");
    let r = env
        .run(env.job(
            4,
            env.manifest(&[("main.tex", &main_tex(&["outcome=failed"]))]),
        ))
        .await;
    assert_eq!(r.status, JobStatus::Finished);
    assert!(!r.has_pdf);
    assert_eq!(r.scan.errors, 1);
}

#[tokio::test]
async fn oom_under_rlimits_ends_without_pdf() {
    require_bwrap!();
    let env = Env::fake();
    let mut req = env.job(5, env.manifest(&[("main.tex", &main_tex(&["oom"]))]));
    req.limits.memory_mb = 64;
    let r = env.run(req).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(
        !r.has_pdf,
        "RLIMIT_AS = 2 × memoryMb refuses the allocation"
    );
    // Exact OOM accounting needs the cgroup limiter (tests/cgroup.rs).
    assert_eq!(r.timings.mem_peak_mb, None);
}

#[tokio::test]
async fn a_sandbox_that_cannot_start_is_reported_as_such() {
    require_bwrap!();
    // tectonic with a cache directory that does not exist: bwrap cannot bind it.
    let env = Env::custom(
        EngineKind::Tectonic,
        SandboxKind::Bwrap,
        Limiter::Rlimit,
        |c| {
            c.tectonic.cache_dir = "/nonexistent/labtex-tectonic-cache".into();
        },
    );
    let r = env.run(env.job(1, env.fixture("minimal"))).await;
    assert_eq!(r.status, JobStatus::Error, "{r:?}");
    assert_eq!(r.reason, Some(JobFailReason::Sandbox));
    assert!(
        r.error.as_deref().unwrap_or("").starts_with("bwrap: "),
        "{r:?}"
    );
}

#[tokio::test]
async fn shell_escape_is_handed_to_kpathsea() {
    require_bwrap!();
    let env = Env::fake();
    for (se, want) in [
        (ShellEscape::Off, "f"),
        (ShellEscape::Restricted, "p"),
        (ShellEscape::Full, "t"),
    ] {
        let cmd = env.ctx.sandboxed(
            env.dir.path(),
            "",
            se,
            None,
            Vec::new(),
            vec!["sh".into(), "-c".into(), "echo $shell_escape".into()],
            limits(16),
            "se".into(),
        );
        let o = env
            .ctx
            .launcher
            .run(cmd, &CancelToken::new())
            .await
            .unwrap();
        assert_eq!(o.output.trim(), want);
    }
}
