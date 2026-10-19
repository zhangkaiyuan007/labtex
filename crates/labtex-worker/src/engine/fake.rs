//! The fake engine's command lines (ARCH §6.8, §6.15). The engine itself is `fake_tex.rs`, run as the
//! worker executable bound at `/opt/labtex/fake-tex` inside the sandbox.

use super::CompileArgs;
use crate::protocol::Stage;

/// Environment variables through which the worker hands the fake engine what a real engine would
/// read from the project or its limits. Not part of §6.9's list; only set for the fake engine.
pub const ENV_DIGEST: &str = "LABTEX_FAKE_DIGEST";
pub const ENV_MEMORY_MB: &str = "LABTEX_FAKE_MEMORY_MB";
/// The project's compiler, named in the log banner and latexmk-style `Run number` lines.
pub const ENV_COMPILER: &str = "LABTEX_FAKE_COMPILER";
/// Overrides the directory written into SyncTeX `Input:` lines when there is no sandbox (`/work/…`).
pub const ENV_WORK_DIR: &str = "LABTEX_FAKE_WORK_DIR";

/// `fake-tex --stage <fast|full> [--fmt /fmt/preamble.fmt] [--include-only a,b] <input>`.
/// `prefix` is the program: `["/opt/labtex/fake-tex"]` in the sandbox, `[<exe>, "fake-tex"]` without;
/// `fmt_path` is where the format is seen from the engine (`/fmt/preamble.fmt` in the sandbox).
pub fn plan(prefix: &[String], a: &CompileArgs<'_>, fmt_path: &str) -> Vec<String> {
    let mut v = prefix.to_vec();
    v.push("--stage".into());
    v.push(
        match a.stage {
            Stage::Fast => "fast",
            Stage::Full => "full",
        }
        .into(),
    );
    if a.use_format {
        v.push("--fmt".into());
        v.push(fmt_path.into());
    }
    if let Some(list) = a.include_only
        && !list.is_empty()
        && a.stage == Stage::Fast
    {
        v.push("--include-only".into());
        v.push(list.join(","));
    }
    v.push(a.input.into());
    v
}

/// `fake-tex --ini --jobname preamble <input>`.
pub fn dump_plan(prefix: &[String], input: &str) -> Vec<String> {
    let mut v = prefix.to_vec();
    v.extend(["--ini", "--jobname", "preamble", input].map(String::from));
    v
}

/// `fake-tex --memoize-extract output`, standing in for `memoize-extract.pl output`.
pub fn memoize_extract_plan(prefix: &[String]) -> Vec<String> {
    let mut v = prefix.to_vec();
    v.extend(["--memoize-extract", "output"].map(String::from));
    v
}
