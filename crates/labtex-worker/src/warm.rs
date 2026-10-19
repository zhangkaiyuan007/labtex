//! `labtex-worker tectonic-argv`: prints, as a JSON array, the sandboxed command line the worker runs
//! for a full tectonic compile of `<work>/<main>` (bwrap and its binds, §6.9, plus the §6.8 tectonic
//! argv). Nothing is run.
//!
//! `scripts/warm-tectonic.mjs` uses it to check the cache the way the worker uses it — read-only, no
//! network, the same environment — rather than with a look-alike outside the sandbox: run outside,
//! tectonic has the host's network and certificates, passes where the worker fails, and refreshes the
//! cache's bundle-check timestamp on the way, which hides the failure for another week.
//!
//! ```text
//! labtex-worker tectonic-argv --work <dir> [--bin <tectonic>] [--cache-dir <dir>] [--main <file>] [--stage full|fast]
//! ```
//!
//! `--bin` and `--cache-dir` default to `worker.dev.json`'s values (`/usr/bin/tectonic`,
//! `${HOME}/.cache/tectonic`).

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use anyhow::{Context, Result, bail};

use crate::config;
use crate::engine::{self, CompileArgs};
use crate::job::WorkerCtx;
use crate::protocol::{Compiler, ShellEscape, Stage};
use crate::sandbox::Launcher;
use crate::sandbox::limiter::{Limiter, RunLimits};

/// The parsed command line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Options {
    pub work: PathBuf,
    pub bin: String,
    pub cache_dir: String,
    pub main: String,
    pub stage: Stage,
}

impl Options {
    pub fn parse(args: &[String]) -> Result<Options> {
        let mut work = None;
        let mut o = Options {
            work: PathBuf::new(),
            bin: "/usr/bin/tectonic".into(),
            cache_dir: "${HOME}/.cache/tectonic".into(),
            main: "main.tex".into(),
            stage: Stage::Full,
        };
        let mut it = args.iter();
        while let Some(arg) = it.next() {
            let mut value = || {
                it.next()
                    .cloned()
                    .with_context(|| format!("{arg} needs a value"))
            };
            match arg.as_str() {
                "--work" => work = Some(PathBuf::from(value()?)),
                "--bin" => o.bin = value()?,
                "--cache-dir" => o.cache_dir = value()?,
                "--main" => o.main = value()?,
                "--stage" => {
                    o.stage = match value()?.as_str() {
                        "full" => Stage::Full,
                        "fast" => Stage::Fast,
                        other => bail!("--stage must be full or fast, not {other:?}"),
                    }
                }
                other => bail!("unknown argument {other:?}"),
            }
        }
        o.work = std::path::absolute(work.context("--work <dir> is required")?)
            .context("resolving --work")?;
        if !engine::is_plain_file_name(&o.main) {
            bail!("--main must be a plain file name in the work directory");
        }
        Ok(o)
    }
}

/// The argv for `o`, starting with `bwrap`.
pub fn tectonic_argv(o: &Options, self_exe: PathBuf) -> Result<Vec<String>> {
    // The worker's own configuration path: defaults, `${VAR}` expansion, absolute paths.
    let raw = serde_json::json!({
        "workerId": "tectonic-argv",
        "listen": "127.0.0.1:0",
        "secretFile": "/nonexistent",
        "engine": "tectonic",
        "sandbox": "bwrap",
        "tectonic": { "bin": o.bin, "cacheDir": o.cache_dir },
    });
    let cfg = config::resolve(config::parse_raw(&raw.to_string())?)?;
    let ctx = WorkerCtx::new(
        cfg,
        "tectonic".into(),
        Launcher::new(Limiter::Rlimit),
        self_exe,
    );
    let args = CompileArgs {
        stage: o.stage,
        compiler: Compiler::Xelatex,
        shell_escape: ShellEscape::Off,
        input: &o.main,
        include_only: None,
        use_format: false,
        project_latexmkrc: false,
    };
    // The default job limits of §6.16; only tmpMb shows in the argv.
    let limits = RunLimits {
        timeout: Duration::from_secs(120),
        memory_mb: 2048,
        cpu_percent: 200,
        tasks_max: 256,
        fsize_mb: 1024,
        tmp_mb: 256,
    };
    Ok(ctx
        .sandboxed(
            &o.work,
            "",
            ShellEscape::Off,
            None,
            Vec::new(),
            ctx.compile_argv(&args, None),
            limits,
            "warm".into(),
        )
        .argv)
}

/// `labtex-worker tectonic-argv …`.
pub fn main(args: &[String]) -> ExitCode {
    let run = || -> Result<String> {
        let o = Options::parse(args)?;
        let exe = crate::boot::self_exe()?;
        Ok(serde_json::to_string(&tectonic_argv(&o, exe)?)?)
    };
    match run() {
        Ok(json) => {
            println!("{json}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("labtex-worker tectonic-argv: {e:#}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn prints_the_worker_sandbox_for_tectonic() {
        let o = Options::parse(&args(&[
            "--work",
            "/tmp/w",
            "--cache-dir",
            "/c/tectonic",
            "--stage",
            "fast",
        ]))
        .unwrap();
        let argv = tectonic_argv(&o, PathBuf::from("/opt/labtex-worker")).unwrap();
        assert_eq!(argv[0], "bwrap");
        let pos = |x: &str| argv.iter().position(|a| a == x).unwrap();
        assert_eq!(argv[pos("/c/tectonic") + 1], "/opt/tectonic-cache");
        assert_eq!(
            argv[pos("--bind") + 1..pos("--bind") + 3],
            ["/tmp/w", "/work"]
        );
        assert!(argv.contains(&"/etc/ssl/certs".to_owned()));
        let sep = pos("--");
        assert_eq!(
            argv[sep + 1..sep + 5],
            ["/usr/bin/tectonic", "-X", "compile", "main.tex"]
        );
        assert!(argv.ends_with(&["--reruns".to_owned(), "0".to_owned()]));
    }

    #[test]
    fn refuses_bad_arguments() {
        assert!(Options::parse(&args(&[])).is_err());
        assert!(Options::parse(&args(&["--work", "/w", "--main", "-x.tex"])).is_err());
        assert!(Options::parse(&args(&["--work", "/w", "--stage", "medium"])).is_err());
        assert!(Options::parse(&args(&["--work"])).is_err());
    }
}
