//! The `serve` binary end to end, started the way core's test harness starts it
//! (`packages/server/src/testing/server.ts` → `spawnWorker`): a config file, a secret file, a free
//! port, `--insecure-dev` for the fake engine without bwrap, and SIGTERM to stop.

mod common;

use std::fs;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::{Env, WORKER_EXE, main_tex};
use labtex_worker::protocol::{
    EngineKind, JobResult, JobStatus, LimiterKind, SandboxKind, WorkerHealth,
};
use labtex_worker::sandbox::limiter::Limiter;

const SECRET: &str = "c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0";

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

struct Worker {
    child: Child,
    base: String,
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Starts `labtex-worker serve` over `env`'s directories.
async fn spawn(env: &Env, engine: &str, sandbox: &str, insecure: bool) -> Worker {
    let port = free_port();
    let d = env.dir.path();
    fs::write(d.join("secret"), format!("{SECRET}\n")).unwrap();
    let cfg = d.join("worker.json");
    fs::write(
        &cfg,
        format!(
            r#"{{ "workerId": "test", "listen": "127.0.0.1:{port}", "secretFile": "{d}/secret",
                 "blobsDir": "{d}/blobs", "buildsDir": "{d}/builds", "workRoot": "{d}/work", "cacheRoot": "{d}/cache",
                 "engine": "{engine}", "sandbox": "{sandbox}", "limiter": "rlimit", "slots": 3 }}"#,
            d = d.display()
        ),
    )
    .unwrap();
    let mut cmd = Command::new(WORKER_EXE);
    cmd.args(["serve", "--config", cfg.to_str().unwrap()]);
    if insecure {
        cmd.arg("--insecure-dev");
    }
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let w = Worker {
        child,
        base: format!("http://127.0.0.1:{port}"),
    };
    let http = reqwest::Client::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let ok = http
            .get(format!("{}/v1/health", w.base))
            .bearer_auth(SECRET)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success());
        if ok {
            return w;
        }
        assert!(Instant::now() < deadline, "the worker did not come up");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn sigterm(child: &Child) {
    let st = Command::new("kill")
        .args(["-TERM", &child.id().to_string()])
        .status()
        .unwrap();
    assert!(st.success());
}

#[tokio::test(flavor = "multi_thread")]
async fn serve_insecure_dev_runs_fake_jobs_and_stops_on_sigterm() {
    // The temporary layout only; the spawned worker reads the same directories.
    let env = Env::new(EngineKind::Fake, SandboxKind::None, Limiter::Rlimit);
    let mut w = spawn(&env, "fake", "none", true).await;
    let http = reqwest::Client::new();
    let h: WorkerHealth = http
        .get(format!("{}/v1/health", w.base))
        .bearer_auth(SECRET)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(h.slots, 3);
    assert_eq!(h.limiter, LimiterKind::Rlimit);
    assert_eq!(h.engine_impl.as_str(), "fake-1");

    let req = env.job(1, env.manifest(&[("main.tex", &main_tex(&[]))]));
    let r: JobResult = http
        .post(format!("{}/v1/jobs", w.base))
        .bearer_auth(SECRET)
        .json(&req)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(r.has_pdf);
    // Without bwrap the fake still names /work paths in SyncTeX, as in the sandbox.
    let mut synctex = String::new();
    flate2::read::GzDecoder::new(fs::File::open(env.out(&req).join("output.synctex.gz")).unwrap())
        .read_to_string(&mut synctex)
        .unwrap();
    assert!(synctex.contains("Input:1:/work/main.tex"), "{synctex}");

    sigterm(&w.child);
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(st) = w.child.try_wait().unwrap() {
            break st;
        }
        assert!(Instant::now() < deadline, "no exit after SIGTERM");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert!(status.success(), "{status:?}");
    // JSON log lines on stdout (journald), one of them the shutdown.
    let mut out = String::new();
    w.child
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut out)
        .unwrap();
    assert!(out.lines().all(|l| l.starts_with('{')), "{out}");
    assert!(
        out.contains("labtex-worker listening") && out.contains("job finished"),
        "{out}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn serve_refuses_sandbox_none_without_insecure_dev() {
    let env = Env::new(EngineKind::Fake, SandboxKind::None, Limiter::Rlimit);
    let d = env.dir.path();
    fs::write(d.join("secret"), SECRET).unwrap();
    let cfg = d.join("worker.json");
    fs::write(
        &cfg,
        format!(
            r#"{{ "workerId": "t", "listen": "127.0.0.1:0", "secretFile": "{d}/secret", "engine": "fake", "sandbox": "none" }}"#,
            d = d.display()
        ),
    )
    .unwrap();
    let out = Command::new(WORKER_EXE)
        .args(["serve", "--config", cfg.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("--insecure-dev"));
    // Unknown keys name their field.
    fs::write(
        &cfg,
        format!(
            r#"{{ "workerId": "t", "listen": "127.0.0.1:0", "secretFile": "{d}/secret", "engine": "fake", "slotz": 1 }}"#,
            d = d.display()
        ),
    )
    .unwrap();
    let out = Command::new(WORKER_EXE)
        .args(["serve", "--config", cfg.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("slotz"));
}

#[tokio::test(flavor = "multi_thread")]
async fn serve_with_bwrap_and_tectonic_config_comes_up() {
    require_bwrap!();
    if !std::path::Path::new("/usr/bin/tectonic").exists() {
        eprintln!("skipping: no tectonic");
        return;
    }
    let env = Env::new(EngineKind::Tectonic, SandboxKind::Bwrap, Limiter::Rlimit);
    let w = spawn(&env, "tectonic", "bwrap", false).await;
    let h: WorkerHealth = reqwest::Client::new()
        .get(format!("{}/v1/health", w.base))
        .bearer_auth(SECRET)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(h.engine_impl.as_str().starts_with("tectonic-"));
    assert!(h.format_dump.is_empty());
    assert_eq!(h.sandbox, SandboxKind::Bwrap);
}

#[tokio::test(flavor = "multi_thread")]
async fn serve_on_port_zero_logs_the_address_it_bound() {
    // `listen` with port 0 needs no free-port guessing: the "listening" log line names the real port.
    let env = Env::new(EngineKind::Fake, SandboxKind::None, Limiter::Rlimit);
    let d = env.dir.path();
    fs::write(d.join("secret"), SECRET).unwrap();
    let cfg = d.join("worker.json");
    fs::write(
        &cfg,
        format!(
            r#"{{ "workerId": "t", "listen": "127.0.0.1:0", "secretFile": "{d}/secret",
                 "blobsDir": "{d}/blobs", "buildsDir": "{d}/builds", "workRoot": "{d}/work", "cacheRoot": "{d}/cache",
                 "engine": "fake", "sandbox": "none", "limiter": "rlimit" }}"#,
            d = d.display()
        ),
    )
    .unwrap();
    let child = Command::new(WORKER_EXE)
        .args(["serve", "--config", cfg.to_str().unwrap(), "--insecure-dev"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut w = Worker {
        child,
        base: String::new(),
    };
    // Read the log on a thread (and keep draining it, so the worker never blocks on a full pipe).
    let stdout = w.child.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        use std::io::BufRead;
        for line in std::io::BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
        {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            if v["fields"]["message"] == "labtex-worker listening"
                && let Some(addr) = v["fields"]["listen"].as_str()
            {
                let _ = tx.send(addr.to_owned());
            }
        }
    });
    let addr = rx
        .recv_timeout(Duration::from_secs(10))
        .expect("a listening line");
    assert!(
        addr.starts_with("127.0.0.1:") && !addr.ends_with(":0"),
        "{addr}"
    );
    w.base = format!("http://{addr}");
    let h: WorkerHealth = reqwest::Client::new()
        .get(format!("{}/v1/health", w.base))
        .bearer_auth(SECRET)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(h.worker_id.as_str(), "t");
}
