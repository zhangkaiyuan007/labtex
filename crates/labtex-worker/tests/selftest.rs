//! `labtex-worker selftest` as a binary (ARCH §10.1, WP5 acceptance): on this machine it reports
//! `sandbox=bwrap` and exits 0 with the fake and (warm) tectonic engines; configuration errors and a
//! bwrap that cannot build its sandbox exit non-zero. The driver also runs with an injected bwrap and
//! AppArmor sysctl, to cover Ubuntu's restriction on a machine without it. The cgroup variant
//! (`limiter=cgroup` as the `ExecStartPre=` of a `Delegate=yes` unit) is in tests/cgroup.rs.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use common::{Env, WORKER_EXE};
use labtex_worker::protocol::{EngineKind, SandboxKind};
use labtex_worker::selftest::{self, Host, Status};

fn config(dir: &std::path::Path, engine: &str, extra: &str) -> std::path::PathBuf {
    let d = dir.display();
    fs::create_dir_all(dir.join("builds")).unwrap();
    fs::write(dir.join("secret"), "s").unwrap();
    let path = dir.join(format!("{engine}.json"));
    fs::write(
        &path,
        format!(
            r#"{{ "workerId": "t", "listen": "127.0.0.1:0", "secretFile": "{d}/secret", "blobsDir": "{d}/blobs",
                 "buildsDir": "{d}/builds", "workRoot": "{d}/work", "cacheRoot": "{d}/cache",
                 "engine": "{engine}", "limiter": "rlimit"{extra} }}"#
        ),
    )
    .unwrap();
    path
}

fn selftest(args: &[&str]) -> (i32, String) {
    let out = Command::new(WORKER_EXE)
        .arg("selftest")
        .args(args)
        .output()
        .unwrap();
    let text =
        String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr);
    (out.status.code().unwrap_or(-1), text)
}

#[test]
fn selftest_reports_bwrap_and_passes_with_the_fake_engine() {
    require_bwrap!();
    let d = tempfile::tempdir().unwrap();
    let cfg = config(d.path(), "fake", "");
    let (code, out) = selftest(&["--config", cfg.to_str().unwrap()]);
    assert_eq!(code, 0, "{out}");
    assert!(out.lines().any(|l| l == "sandbox=bwrap"), "{out}");
    assert!(out.lines().any(|l| l == "limiter=rlimit"), "{out}");
    assert!(out.lines().any(|l| l == "engineImpl=fake-1"), "{out}");
    assert!(
        out.contains("[1/8] user namespace and network isolation: PASS"),
        "{out}"
    );
    assert!(
        out.contains("[2/8] bwrap options (--disable-userns, --size, --tmp-overlay): PASS"),
        "{out}"
    );
    assert!(
        out.contains("[5/8] compile a hello document: PASS"),
        "{out}"
    );
    // The scratch area is cleaned up.
    let left: Vec<_> = fs::read_dir(d.path().join("work")).unwrap().collect();
    assert!(left.is_empty(), "{left:?}");
}

#[test]
fn selftest_tectonic_compiles_hello() {
    require_bwrap!();
    let cache = std::path::PathBuf::from(std::env::var("HOME").unwrap()).join(".cache/tectonic");
    if !cache.is_dir() || !std::path::Path::new("/usr/bin/tectonic").exists() {
        eprintln!("skipping: tectonic or its cache is missing (npm run warm:tectonic)");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let cfg = config(d.path(), "tectonic", "");
    let (code, out) = selftest(&["--config", cfg.to_str().unwrap()]);
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("engineImpl=tectonic-"), "{out}");
    assert!(
        out.contains("[5/8] compile a hello document: PASS"),
        "{out}"
    );
}

/// Regression: tectonic re-checks its bundle once the cache's last check is a week old and, without
/// CA certificates in the sandbox, panicked before compiling anything (check 5 failed, and so did
/// every tectonic compile) until someone ran tectonic outside the sandbox again.
#[test]
fn selftest_tectonic_compiles_with_a_cache_last_checked_nine_days_ago() {
    require_bwrap!();
    if !Path::new("/usr/bin/tectonic").exists() {
        eprintln!("skipping: /usr/bin/tectonic is not installed");
        return;
    }
    let Some(cache) = common::aged_tectonic_cache(9) else {
        return;
    };
    let d = tempfile::tempdir().unwrap();
    let extra = format!(
        r#", "tectonic": {{ "bin": "/usr/bin/tectonic", "cacheDir": "{}" }}"#,
        cache.path().display()
    );
    let cfg = config(d.path(), "tectonic", &extra);
    let (code, out) = selftest(&["--config", cfg.to_str().unwrap()]);
    assert!(
        out.contains("[5/8] compile a hello document: PASS"),
        "{out}"
    );
    assert_eq!(code, 0, "{out}");
}

#[test]
fn selftest_fails_on_configuration_errors() {
    let d = tempfile::tempdir().unwrap();
    // sandbox none without --insecure-dev is refused, never silently allowed (R5).
    let cfg = config(d.path(), "fake", r#", "sandbox": "none""#);
    let (code, out) = selftest(&["--config", cfg.to_str().unwrap()]);
    assert_ne!(code, 0, "{out}");
    assert!(out.contains("--insecure-dev"), "{out}");
    // texlive without TeX Live (or its latexmkrc) fails with a fix.
    let cfg = config(
        d.path(),
        "texlive",
        r#", "texlive": { "root": "/nonexistent/texlive", "latexmkrc": "/nonexistent/latexmkrc" }"#,
    );
    let (code, out) = selftest(&["--config", cfg.to_str().unwrap()]);
    assert_ne!(code, 0, "{out}");
    let (code, _) = selftest(&["--config", "/nonexistent/worker.json"]);
    assert_ne!(code, 0);
}

#[test]
fn fake_tex_runs_under_its_own_name() {
    // argv[0] = fake-tex selects the fake engine (§6.8); `labtex-worker fake-tex` does the same.
    let d = tempfile::tempdir().unwrap();
    let link = d.path().join("fake-tex");
    std::os::unix::fs::symlink(WORKER_EXE, &link).unwrap();
    fs::write(d.path().join("main.tex"), common::main_tex(&["delay=0"])).unwrap();
    let st = Command::new(&link)
        .args(["--stage", "fast", "main.tex"])
        .current_dir(d.path())
        .status()
        .unwrap();
    assert!(st.success());
    assert!(
        fs::read(d.path().join("output.pdf"))
            .unwrap()
            .starts_with(b"%PDF-")
    );
    let st = Command::new(WORKER_EXE)
        .args(["fake-tex", "--memoize-extract", "output"])
        .current_dir(d.path())
        .status()
        .unwrap();
    assert!(st.success());
    let st = Command::new(WORKER_EXE).arg("bogus").status().unwrap();
    assert_eq!(st.code(), Some(2));
}

/// A `bwrap` in `dir/bin` that fails without creating anything, as bwrap does when user namespaces
/// are refused. A symlink to `false` rather than a script: writing an executable and running it while
/// other test threads fork can fail with ETXTBSY.
fn failing_bwrap(dir: &Path) -> PathBuf {
    let bin = dir.join("bin");
    fs::create_dir_all(&bin).unwrap();
    let target = ["/usr/bin/false", "/bin/false"]
        .into_iter()
        .find(|p| Path::new(p).exists())
        .expect("false(1)");
    let link = bin.join("bwrap");
    std::os::unix::fs::symlink(target, &link).unwrap();
    link
}

#[test]
fn selftest_exits_non_zero_when_bwrap_cannot_build_its_sandbox() {
    // The real binary, with a failing bwrap first on PATH: check 1 fails, everything that needs the
    // sandbox is skipped, and the process exits non-zero instead of running without a sandbox (R5).
    let d = tempfile::tempdir().unwrap();
    let cfg = config(d.path(), "fake", "");
    let bwrap = failing_bwrap(d.path());
    let path = format!(
        "{}:{}",
        bwrap.parent().unwrap().display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let out = Command::new(WORKER_EXE)
        .args(["selftest", "--config", cfg.to_str().unwrap()])
        .env("PATH", path)
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    assert_eq!(out.status.code(), Some(1), "{text}");
    assert!(
        text.contains("[1/8] user namespace and network isolation: FAIL"),
        "{text}"
    );
    assert!(
        text.contains(&format!(
            "bwrap {} could not create its sandbox",
            bwrap.display()
        )),
        "{text}"
    );
    for skipped in [
        "[2/8] bwrap options (--disable-userns, --size, --tmp-overlay): SKIP",
        "[5/8] compile a hello document: SKIP",
    ] {
        assert!(text.contains(skipped), "{text}");
    }
    // Which hint depends on the host: the AppArmor profile on Ubuntu, the generic one elsewhere.
    let restricted = fs::read_to_string(selftest::APPARMOR_SYSCTL).is_ok_and(|s| s.trim() == "1");
    if restricted {
        assert!(
            text.contains("apparmor_parser -r /etc/apparmor.d/bwrap"),
            "{text}"
        );
    } else {
        assert!(text.contains("user.max_user_namespaces"), "{text}");
    }
}

/// The selftest driver on a fake-engine configuration whose builds directory exists, so check 1 is
/// the only one that can fail.
fn run_on(host: &Host) -> (Vec<selftest::Check>, String, u8) {
    let d = tempfile::tempdir().unwrap();
    let cfg = Env::config(d.path(), EngineKind::Fake, SandboxKind::Bwrap);
    fs::create_dir_all(&cfg.builds_dir).unwrap();
    let (checks, summary) = selftest::run_checks_on(cfg, WORKER_EXE.into(), host);
    let text = selftest::render(&checks, &summary);
    let code = selftest::exit_code(&checks);
    (checks, text, code)
}

#[test]
fn selftest_driver_prints_the_apparmor_profile_fix_and_fails() {
    // Ubuntu 23.10+: bwrap fails and the sysctl says 1 (both injected).
    let d = tempfile::tempdir().unwrap();
    let bwrap = failing_bwrap(d.path());
    let sysctl = d.path().join("apparmor_restrict_unprivileged_userns");
    fs::write(&sysctl, "1\n").unwrap();
    let host = Host {
        bwrap: bwrap.to_string_lossy().into_owned(),
        apparmor_sysctl: sysctl,
    };
    let (checks, text, code) = run_on(&host);
    assert_eq!(code, 1, "{text}");
    assert_eq!(checks[0].status, Status::Fail, "{text}");
    assert!(
        checks[1..].iter().all(|c| c.status != Status::Fail),
        "only check 1 fails: {text}"
    );
    assert!(
        text.contains("Ubuntu 的 AppArmor 禁止了非特权 user namespace"),
        "{text}"
    );
    assert!(
        text.contains(&format!(
            "profile bwrap {} flags=(unconfined)",
            bwrap.display()
        )),
        "{text}"
    );
    assert!(
        text.contains("apparmor_parser -r /etc/apparmor.d/bwrap"),
        "{text}"
    );
    assert!(text.lines().any(|l| l == "sandbox=bwrap"), "{text}");
}

#[test]
fn selftest_driver_without_the_restriction_gives_the_generic_hint() {
    let d = tempfile::tempdir().unwrap();
    let sysctl = d.path().join("apparmor_restrict_unprivileged_userns");
    fs::write(&sysctl, "0\n").unwrap();
    let host = Host {
        bwrap: failing_bwrap(d.path()).to_string_lossy().into_owned(),
        apparmor_sysctl: sysctl,
    };
    let (checks, text, code) = run_on(&host);
    assert_eq!(code, 1, "{text}");
    assert_eq!(checks[0].status, Status::Fail);
    assert!(!text.contains("apparmor_parser"), "{text}");
    assert!(text.contains("user.max_user_namespaces"), "{text}");
}

#[test]
fn selftest_driver_asks_to_install_a_missing_bwrap() {
    let d = tempfile::tempdir().unwrap();
    let host = Host {
        bwrap: d
            .path()
            .join("no-such-bwrap")
            .to_string_lossy()
            .into_owned(),
        apparmor_sysctl: d.path().join("absent"),
    };
    let (checks, text, code) = run_on(&host);
    assert_eq!(code, 1, "{text}");
    assert_eq!(checks[0].status, Status::Fail);
    assert!(text.contains("install bubblewrap"), "{text}");
    assert!(!text.contains("user.max_user_namespaces"), "{text}");
}
