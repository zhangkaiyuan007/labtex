//! Shared fixtures for the worker's integration tests: a temporary worker layout (blobs, builds, work
//! and cache directories), the fake engine bound into a real bwrap sandbox, and builders for job and
//! format requests.

#![allow(dead_code)]

use std::fs;
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use labtex_worker::config::{self, Config};
use labtex_worker::job::{self, WorkerCtx};
use labtex_worker::protocol::{
    BuildId, Compiler, DumpCompiler, EngineKind, FormatPolicy, FormatRequest, FormatResult,
    JobLimits, JobRequest, JobResult, ManifestEntry, NonEmptyString, ProtocolVersion, SandboxKind,
    Sha256Hex, ShellEscape, Stage,
};
use labtex_worker::sandbox::Launcher;
use labtex_worker::sandbox::limiter::Limiter;
use labtex_worker::util::{CancelToken, random_hex, sha256_hex};
use labtex_worker::workdir;

/// The worker binary cargo built for these tests; bound into the sandbox as the fake engine.
pub const WORKER_EXE: &str = env!("CARGO_BIN_EXE_labtex-worker");

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

pub fn fixture_dir(name: &str) -> PathBuf {
    repo_root().join("fixtures/tex").join(name)
}

/// Whether bwrap can build the §6.9 sandbox here (user namespaces available). Tests that need it
/// print why they skip instead of failing on machines without it.
pub fn bwrap_works() -> bool {
    static OK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *OK.get_or_init(|| {
        std::process::Command::new("bwrap")
            .args([
                "--unshare-all",
                "--unshare-user",
                "--disable-userns",
                "--die-with-parent",
                "--ro-bind",
                "/usr",
                "/usr",
                "--symlink",
                "usr/lib64",
                "/lib64",
                "--symlink",
                "usr/lib",
                "/lib",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--",
                "/usr/bin/true",
            ])
            .output()
            .is_ok_and(|o| o.status.success())
    })
}

#[macro_export]
macro_rules! require_bwrap {
    () => {
        if !common::bwrap_works() {
            eprintln!("skipping: bwrap cannot create a sandbox on this machine");
            return;
        }
    };
}

static JOB_COUNTER: AtomicU64 = AtomicU64::new(1);

/// A fresh, valid build id (`^[0-9a-z]{8,11}-[0-9a-z]{4}$`).
pub fn new_job_id() -> String {
    let n = JOB_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{:08x}-{}", n, &random_hex(2))
}

/// A temporary worker: its own blob store, builds and work directories.
pub struct Env {
    pub dir: tempfile::TempDir,
    pub ctx: Arc<WorkerCtx>,
}

impl Env {
    /// The fake engine in the bwrap sandbox, limited by rlimits.
    pub fn fake() -> Env {
        Env::new(EngineKind::Fake, SandboxKind::Bwrap, Limiter::Rlimit)
    }

    pub fn new(engine: EngineKind, sandbox: SandboxKind, limiter: Limiter) -> Env {
        Env::custom(engine, sandbox, limiter, |_| {})
    }

    /// Like [`Env::new`], with a chance to change the configuration first.
    pub fn custom(
        engine: EngineKind,
        sandbox: SandboxKind,
        limiter: Limiter,
        edit: impl FnOnce(&mut Config),
    ) -> Env {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut cfg = Env::config(dir.path(), engine, sandbox);
        edit(&mut cfg);
        // Core creates blobs/ and builds/; boot::build_ctx creates workRoot and cacheRoot.
        for d in [
            &cfg.blobs_dir,
            &cfg.builds_dir,
            &cfg.work_root,
            &cfg.cache_root,
        ] {
            fs::create_dir_all(d).unwrap();
        }
        let engine_impl = config::engine_impl(&cfg);
        let ctx = WorkerCtx::new(cfg, engine_impl, Launcher::new(limiter), WORKER_EXE.into());
        Env {
            dir,
            ctx: Arc::new(ctx),
        }
    }

    pub fn config(root: &Path, engine: EngineKind, sandbox: SandboxKind) -> Config {
        let engine = match engine {
            EngineKind::Fake => "fake",
            EngineKind::Tectonic => "tectonic",
            EngineKind::Texlive => "texlive",
        };
        let sandbox = match sandbox {
            SandboxKind::Bwrap => "bwrap",
            SandboxKind::None => "none",
        };
        let r = root.display();
        let text = format!(
            r#"{{ "workerId": "test", "listen": "127.0.0.1:0", "secretFile": "{r}/secret",
                 "blobsDir": "{r}/blobs", "buildsDir": "{r}/builds", "workRoot": "{r}/work", "cacheRoot": "{r}/cache",
                 "engine": "{engine}", "sandbox": "{sandbox}", "limiter": "rlimit", "tz": "UTC",
                 "texlive": {{ "latexmkrc": "{latexmkrc}" }},
                 "tectonic": {{ "bin": "/usr/bin/tectonic", "cacheDir": "${{HOME}}/.cache/tectonic" }} }}"#,
            latexmkrc = repo_root().join("deploy/latexmkrc").display(),
        );
        config::resolve(config::parse_raw(&text).expect("config parses")).expect("config resolves")
    }

    pub fn cfg(&self) -> &Config {
        &self.ctx.cfg
    }

    /// Stores `bytes` in the blob store; returns its hash.
    pub fn put(&self, bytes: &[u8]) -> Sha256Hex {
        let hash = sha256_hex(bytes);
        let path = workdir::blob_path(&self.cfg().blobs_dir, &hash);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
        Sha256Hex::try_from(hash).unwrap()
    }

    pub fn entry(&self, path: &str, bytes: &[u8]) -> ManifestEntry {
        ManifestEntry {
            path: NonEmptyString::try_from(path).unwrap(),
            hash: self.put(bytes),
            size: bytes.len() as u64,
        }
    }

    pub fn manifest(&self, files: &[(&str, &str)]) -> Vec<ManifestEntry> {
        files
            .iter()
            .map(|(p, text)| self.entry(p, text.as_bytes()))
            .collect()
    }

    /// Every file of `fixtures/tex/<name>`, stored as blobs.
    pub fn fixture(&self, name: &str) -> Vec<ManifestEntry> {
        let root = fixture_dir(name);
        let mut out = Vec::new();
        let mut stack = vec![root.clone()];
        while let Some(d) = stack.pop() {
            for e in fs::read_dir(&d).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    stack.push(p);
                } else {
                    let rel = p
                        .strip_prefix(&root)
                        .unwrap()
                        .to_string_lossy()
                        .into_owned();
                    out.push(self.entry(&rel, &fs::read(&p).unwrap()));
                }
            }
        }
        out.sort_by(|a, b| a.path.cmp(&b.path));
        out
    }

    /// A fast pdflatex job of `main.tex` with formats off and generous limits.
    pub fn job(&self, project: u64, manifest: Vec<ManifestEntry>) -> JobRequest {
        let job_id = new_job_id();
        JobRequest {
            protocol: ProtocolVersion,
            job_id: BuildId::try_from(job_id.as_str()).unwrap(),
            project_id: NonZeroU64::new(project).unwrap(),
            stage: Stage::Fast,
            compiler: Compiler::Pdflatex,
            main_path: NonEmptyString::try_from("main.tex").unwrap(),
            shell_escape: ShellEscape::Off,
            include_only: None,
            format_policy: FormatPolicy::Off,
            memoize: false,
            allow_project_latexmkrc: false,
            manifest,
            out_dir: NonEmptyString::try_from(format!("{project}/{job_id}.tmp")).unwrap(),
            limits: limits(30_000),
        }
    }

    /// The same request under a new job id (and `outDir`).
    pub fn again(&self, req: &JobRequest) -> JobRequest {
        let job_id = new_job_id();
        let mut r = req.clone();
        r.job_id = BuildId::try_from(job_id.as_str()).unwrap();
        r.out_dir = NonEmptyString::try_from(format!("{}/{job_id}.tmp", req.project_id)).unwrap();
        r
    }

    pub async fn run(&self, req: JobRequest) -> JobResult {
        job::run_job(self.ctx.clone(), req, CancelToken::new()).await
    }

    pub fn format_request(&self, project: u64, key: &str, compiler: DumpCompiler) -> FormatRequest {
        FormatRequest {
            protocol: ProtocolVersion,
            project_id: NonZeroU64::new(project).unwrap(),
            compiler,
            main_path: NonEmptyString::try_from("main.tex").unwrap(),
            key: NonEmptyString::try_from(key).unwrap(),
            limits: limits(30_000),
        }
    }

    pub async fn dump(&self, req: FormatRequest) -> FormatResult {
        job::run_format(self.ctx.clone(), req, CancelToken::new())
            .await
            .expect("a valid format request")
    }

    /// `workRoot/projects/<pid>/src`, the directory bound at `/work`.
    pub fn src(&self, project: u64) -> PathBuf {
        self.ctx.project(project).src_path()
    }

    pub fn project_dir(&self, project: u64) -> PathBuf {
        self.ctx.project(project).dir
    }

    /// `buildsDir/<outDir>` of a request.
    pub fn out(&self, req: &JobRequest) -> PathBuf {
        self.cfg().builds_dir.join(req.out_dir.as_str())
    }
}

pub fn limits(timeout_ms: u64) -> JobLimits {
    JobLimits {
        timeout_ms,
        memory_mb: 1024,
        cpu_percent: 200,
        tasks_max: 128,
        fsize_mb: 256,
        tmp_mb: 64,
        output_max_mb: 64,
    }
}

/// A main file with `%!fake` directives on top of a small two-section document.
pub fn main_tex(directives: &[&str]) -> String {
    let mut s = String::new();
    for d in directives {
        s.push_str("%!fake ");
        s.push_str(d);
        s.push('\n');
    }
    s.push_str("\\documentclass{article}\n\\begin{document}\n\\section{A}\nx\n\\section{B}\ny\n\\end{document}\n");
    s
}

/// tectonic's own cache (`worker.dev.json`'s `tectonic.cacheDir`).
pub fn tectonic_cache() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".cache/tectonic")
}

/// A copy of tectonic's cache whose bundle check is `days` old: the state that makes tectonic try the
/// network again (it re-checks after a week) and panic in the sandbox without CA certificates. Data
/// files are hard-linked (copied across file systems); the `bundles/hashes/*.lock` files, which hold
/// the time of the last check as Unix seconds, are written anew so the real cache is not touched.
/// `None` (with the reason printed) when there is no cache to copy.
pub fn aged_tectonic_cache(days: u64) -> Option<tempfile::TempDir> {
    let src = tectonic_cache();
    if !src.join("bundles/hashes").is_dir() {
        eprintln!(
            "skipping: no tectonic cache at {} (npm run warm:tectonic)",
            src.display()
        );
        return None;
    }
    // Under the target directory, which is usually on the same file system as $HOME.
    let dst = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    fn copy_tree(from: &Path, to: &Path) {
        fs::create_dir_all(to).unwrap();
        for e in fs::read_dir(from).unwrap() {
            let e = e.unwrap();
            let (f, t) = (e.path(), to.join(e.file_name()));
            if e.file_type().unwrap().is_dir() {
                copy_tree(&f, &t);
            } else if fs::hard_link(&f, &t).is_err() {
                fs::copy(&f, &t).unwrap();
            }
        }
    }
    copy_tree(&src, dst.path());
    let then = std::time::SystemTime::now() - std::time::Duration::from_secs(days * 86_400);
    let secs = then
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    for e in fs::read_dir(dst.path().join("bundles/hashes")).unwrap() {
        let p = e.unwrap().path();
        if p.extension().is_some_and(|x| x == "lock") {
            fs::remove_file(&p).unwrap(); // a hard link to the real lock: never write through it
            fs::write(&p, secs.to_string()).unwrap();
            fs::File::options()
                .write(true)
                .open(&p)
                .unwrap()
                .set_modified(then)
                .unwrap();
        }
    }
    Some(dst)
}
