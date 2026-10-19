//! ARCH §9.4 "bwrap 参数": the complete sandboxed command lines (bwrap + engine argv) are pinned by
//! `tests/golden/*.txt`, one argv element per line, for a production-like configuration (§10.4):
//!
//! - texlive {fast, full} × {pdflatex, xelatex, lualatex} × shell escape {off, restricted, full};
//!   fast runs use the preamble format where the compiler allows it (lualatex never does);
//! - texlive format dumps for pdflatex and xelatex (a dump always runs with shell escape off:
//!   `FormatRequest` has no shell-escape field), plus includeOnly, a project latexmkrc and the two
//!   helpers (epstopdf, memoize-extract.pl);
//! - tectonic fast/full and the fake engine (fast, fast with a format, full, dump, extraction).
//!
//! After an intended change, regenerate with `LABTEX_BLESS=1 cargo test -p labtex-worker --test golden`
//! and review the diff.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use labtex_worker::config;
use labtex_worker::engine::{CompileArgs, DERIVED_MAIN, fake, texlive};
use labtex_worker::job::WorkerCtx;
use labtex_worker::protocol::{Compiler, DumpCompiler, EngineKind, ShellEscape, Stage};
use labtex_worker::sandbox::Launcher;
use labtex_worker::sandbox::limiter::{Limiter, RunLimits};

const SRC: &str = "/var/lib/labtex-work/projects/42/src";
const FMTBUILD: &str = "/var/lib/labtex-work/fmtbuild/0123456789abcdef";
const FMT_DIR: &str = "/var/cache/labtex-worker/fmt/texlive-2026/4b8f0a8b37777b89292364da537d75cb04d3cdac9f700494a54dd8ee4419b436-0badc0de";
const MAIN_HASH: &str = "a8d5e73c7fd6db1a84154a2bc2f64e892479c1b8e0676fac246faeced8e53b67";

fn ctx(engine: EngineKind) -> WorkerCtx {
    let (name, engine_impl) = match engine {
        EngineKind::Texlive => ("texlive", "texlive-2026"),
        EngineKind::Tectonic => ("tectonic", "tectonic-0.17.0"),
        EngineKind::Fake => ("fake", "fake-1"),
    };
    let text = format!(
        r#"{{ "workerId": "box1", "listen": "127.0.0.1:3101", "secretFile": "/etc/labtex/worker.secret",
             "blobsDir": "/var/lib/labtex/blobs", "buildsDir": "/var/lib/labtex/builds",
             "workRoot": "/var/lib/labtex-work", "cacheRoot": "/var/cache/labtex-worker",
             "engine": "{name}", "sandbox": "bwrap", "limiter": "rlimit", "tz": "Asia/Shanghai",
             "texlive": {{ "root": "/usr/local/texlive/2026", "bin": "/usr/local/texlive/2026/bin/x86_64-linux",
                           "latexmkrc": "/etc/labtex/latexmkrc", "texmfVarSeed": "/var/cache/labtex-worker/texmf-var-seed",
                           "engineImpl": "texlive-2026" }},
             "tectonic": {{ "bin": "/usr/bin/tectonic", "cacheDir": "/var/cache/labtex-worker/tectonic" }} }}"#
    );
    let cfg = config::resolve(config::parse_raw(&text).unwrap()).unwrap();
    let mut ctx = WorkerCtx::new(
        cfg,
        engine_impl.to_owned(),
        Launcher::new(Limiter::Rlimit),
        PathBuf::from("/opt/labtex/bin/labtex-worker"),
    );
    // As on a production host where the seed was warmed (§10.1).
    ctx.seed_present = true;
    ctx
}

fn limits() -> RunLimits {
    RunLimits {
        timeout: Duration::from_secs(60),
        memory_mb: 2048,
        cpu_percent: 200,
        tasks_max: 256,
        fsize_mb: 1024,
        tmp_mb: 256,
    }
}

struct Case<'a> {
    stage: Stage,
    compiler: Compiler,
    se: ShellEscape,
    use_format: bool,
    include_only: Option<&'a [String]>,
    latexmkrc: bool,
}

fn compile(ctx: &WorkerCtx, c: &Case<'_>) -> Vec<String> {
    let input = if c.use_format && c.compiler == Compiler::Xelatex {
        DERIVED_MAIN
    } else {
        "main.tex"
    };
    let args = CompileArgs {
        stage: c.stage,
        compiler: c.compiler,
        shell_escape: c.se,
        input,
        include_only: c.include_only,
        use_format: c.use_format,
        project_latexmkrc: c.latexmkrc,
    };
    let fmt_dir = c.use_format.then(|| Path::new(FMT_DIR));
    let argv = ctx.compile_argv(&args, fmt_dir);
    let fake_env = ctx.fake_env([("paper/main.tex", MAIN_HASH)], c.compiler, 2048);
    ctx.sandboxed(
        Path::new(SRC),
        "paper",
        c.se,
        fmt_dir,
        fake_env,
        argv,
        limits(),
        "job".into(),
    )
    .argv
}

fn dump(ctx: &WorkerCtx, compiler: DumpCompiler) -> Vec<String> {
    let input = match compiler {
        DumpCompiler::Pdflatex => "main.tex",
        DumpCompiler::Xelatex => DERIVED_MAIN,
    };
    let c = match compiler {
        DumpCompiler::Pdflatex => Compiler::Pdflatex,
        DumpCompiler::Xelatex => Compiler::Xelatex,
    };
    let fake_env = ctx.fake_env([("paper/main.tex", MAIN_HASH)], c, 2048);
    ctx.sandboxed(
        Path::new(FMTBUILD),
        "paper",
        ShellEscape::Off,
        None,
        fake_env,
        ctx.dump_argv(compiler, input),
        limits(),
        "fmt".into(),
    )
    .argv
}

fn helper(ctx: &WorkerCtx, dir: &str, argv: Vec<String>) -> Vec<String> {
    let fake_env = ctx.fake_env([("paper/main.tex", MAIN_HASH)], Compiler::Pdflatex, 2048);
    ctx.sandboxed(
        Path::new(SRC),
        dir,
        ShellEscape::Off,
        None,
        fake_env,
        argv,
        limits(),
        "h".into(),
    )
    .argv
}

fn all_cases() -> Vec<(String, Vec<String>)> {
    let mut out = Vec::new();
    let se_name = |se| match se {
        ShellEscape::Off => "off",
        ShellEscape::Restricted => "restricted",
        ShellEscape::Full => "full",
    };
    let compiler_name = |c| match c {
        Compiler::Pdflatex => "pdflatex",
        Compiler::Xelatex => "xelatex",
        Compiler::Lualatex => "lualatex",
    };
    let tl = ctx(EngineKind::Texlive);
    for stage in [Stage::Fast, Stage::Full] {
        for compiler in [Compiler::Pdflatex, Compiler::Xelatex, Compiler::Lualatex] {
            for se in [ShellEscape::Off, ShellEscape::Restricted, ShellEscape::Full] {
                let case = Case {
                    stage,
                    compiler,
                    se,
                    // formatCacheStages = ['fast'] by default; luaotfload's state cannot be dumped.
                    use_format: stage == Stage::Fast && compiler != Compiler::Lualatex,
                    include_only: None,
                    latexmkrc: false,
                };
                let stage_name = if stage == Stage::Fast { "fast" } else { "full" };
                out.push((
                    format!(
                        "texlive-{stage_name}-{}-{}",
                        compiler_name(compiler),
                        se_name(se)
                    ),
                    compile(&tl, &case),
                ));
            }
        }
    }
    out.push((
        "texlive-format-pdflatex".into(),
        dump(&tl, DumpCompiler::Pdflatex),
    ));
    out.push((
        "texlive-format-xelatex".into(),
        dump(&tl, DumpCompiler::Xelatex),
    ));
    let chapters = vec!["chapters/one".to_owned(), "chapters/two".to_owned()];
    out.push((
        "texlive-fast-pdflatex-include-only".into(),
        compile(
            &tl,
            &Case {
                stage: Stage::Fast,
                compiler: Compiler::Pdflatex,
                se: ShellEscape::Off,
                use_format: false,
                include_only: Some(&chapters),
                latexmkrc: false,
            },
        ),
    ));
    out.push((
        "texlive-full-pdflatex-project-latexmkrc".into(),
        compile(
            &tl,
            &Case {
                stage: Stage::Full,
                compiler: Compiler::Pdflatex,
                se: ShellEscape::Off,
                use_format: false,
                include_only: None,
                latexmkrc: true,
            },
        ),
    ));
    out.push((
        "texlive-epstopdf".into(),
        helper(&tl, "paper/figures", texlive::epstopdf_plan("plot.eps")),
    ));
    // A name that would be an option, or a Ghostscript pipe in `-sOutputFile=`, stays a file name.
    out.push((
        "texlive-epstopdf-odd-name".into(),
        helper(&tl, "paper/figures", texlive::epstopdf_plan("-|x.eps")),
    ));
    out.push((
        "texlive-memoize-extract".into(),
        helper(&tl, "paper", texlive::memoize_extract_plan()),
    ));

    let tc = ctx(EngineKind::Tectonic);
    for (name, stage) in [
        ("tectonic-fast", Stage::Fast),
        ("tectonic-full", Stage::Full),
    ] {
        let case = Case {
            stage,
            compiler: Compiler::Pdflatex,
            se: ShellEscape::Off,
            use_format: false,
            include_only: None,
            latexmkrc: false,
        };
        out.push((name.into(), compile(&tc, &case)));
    }

    let fk = ctx(EngineKind::Fake);
    for (name, stage, use_format) in [
        ("fake-fast", Stage::Fast, false),
        ("fake-fast-format", Stage::Fast, true),
        ("fake-full", Stage::Full, false),
    ] {
        let case = Case {
            stage,
            compiler: Compiler::Pdflatex,
            se: ShellEscape::Off,
            use_format,
            include_only: None,
            latexmkrc: false,
        };
        out.push((name.into(), compile(&fk, &case)));
    }
    out.push(("fake-format".into(), dump(&fk, DumpCompiler::Pdflatex)));
    out.push((
        "fake-memoize-extract".into(),
        helper(&fk, "paper", fake::memoize_extract_plan(&fk.fake_prefix())),
    ));
    out
}

fn golden_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden")
}

#[test]
fn sandboxed_command_lines_match_the_golden_files() {
    let bless = std::env::var_os("LABTEX_BLESS").is_some();
    let dir = golden_dir();
    if bless {
        fs::create_dir_all(&dir).unwrap();
    }
    let cases = all_cases();
    let mut mismatches = Vec::new();
    for (name, argv) in &cases {
        let text = argv.join("\n") + "\n";
        let path = dir.join(format!("{name}.txt"));
        if bless {
            fs::write(&path, &text).unwrap();
            continue;
        }
        match fs::read_to_string(&path) {
            Ok(want) if want == text => {}
            Ok(want) => mismatches.push(format!(
                "{name}: differs\n--- golden\n{want}--- now\n{text}"
            )),
            Err(e) => mismatches.push(format!("{name}: {e} (bless with LABTEX_BLESS=1)")),
        }
    }
    // Every golden file belongs to a case (a renamed case leaves no orphan behind).
    let names: std::collections::HashSet<String> =
        cases.iter().map(|(n, _)| format!("{n}.txt")).collect();
    for e in fs::read_dir(&dir).unwrap() {
        let f = e.unwrap().file_name().to_string_lossy().into_owned();
        if !names.contains(&f) {
            mismatches.push(format!("{f}: no such case"));
        }
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n\n"));
}

#[test]
fn golden_invariants() {
    for (name, argv) in all_cases() {
        let pos = |x: &str| argv.iter().position(|a| a == x);
        assert_eq!(argv[0], "bwrap", "{name}");
        // §6.9: --clearenv before every --setenv; --size right before the tmpfs it sizes.
        assert!(
            pos("--clearenv").unwrap() < pos("--setenv").unwrap(),
            "{name}"
        );
        for (i, a) in argv.iter().enumerate() {
            if a == "--tmpfs" {
                assert_eq!(
                    argv[i - 2],
                    "--size",
                    "{name}: --tmpfs {} without --size",
                    argv[i + 1]
                );
            }
        }
        for flag in [
            "--unshare-all",
            "--unshare-user",
            "--disable-userns",
            "--die-with-parent",
            "--new-session",
        ] {
            assert!(pos(flag).is_some(), "{name}: {flag}");
        }
        assert_eq!(argv[pos("--cap-drop").unwrap() + 1], "ALL");
        // The work directory is the only writable bind.
        let binds: Vec<&String> = argv
            .windows(3)
            .filter(|w| w[0] == "--bind")
            .map(|w| &w[2])
            .collect();
        assert_eq!(binds, ["/work"], "{name}");
        let sep = pos("--").unwrap();
        assert!(sep > pos("--chdir").unwrap(), "{name}");
        // Shell escape reaches kpathsea too.
        let se = &argv[pos("shell_escape").unwrap() + 1];
        assert!(["f", "p", "t"].contains(&se.as_str()), "{name}");
        if name.starts_with("texlive-") && name.contains("-off") {
            assert_eq!(se, "f");
            assert!(
                argv[sep..].iter().any(|a| a.contains("-no-shell-escape")),
                "{name}"
            );
        }
        // A format is mounted exactly when the engine is told to load it.
        let mounted = pos("/fmt").is_some();
        let loads = argv[sep..]
            .iter()
            .any(|a| a.contains("-fmt=preamble") || a == "/fmt/preamble.fmt");
        assert_eq!(mounted, loads, "{name}");
        assert_eq!(pos("TEXFORMATS").is_some(), loads, "{name}");
    }
}
