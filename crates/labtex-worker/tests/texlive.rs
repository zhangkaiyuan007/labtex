//! Real TeX Live compiles (ARCH §9.1 "texlive 真实编译"): `#[ignore]`, and they only run where
//! `latexmk` is found under the configured TeX Live (`LABTEX_TEXLIVE_ROOT`, default
//! `/usr/local/texlive/2026`). The production checklist (PRODUCTION-CHECKLIST.md) lists what to run
//! there.
//!
//! A case that needs more than latexmk, pdflatex and the LaTeX base (xelatex, ctex, mylatexformat, a
//! font) runs only when that TeX Live has it, and prints a `skipping` line naming what is missing
//! otherwise: a scheme-basic install (the development machine's `~/.local/texlive/2026`) runs the
//! pdflatex cases and skips the rest. On the production TeX Live (scheme-full) no line may say
//! `skipping` (PRODUCTION-CHECKLIST.md §0).
//!
//! `cargo test -p labtex-worker -- --ignored texlive`

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;

use common::Env;
use labtex_worker::job;
use labtex_worker::protocol::{
    Compiler, DumpCompiler, EngineKind, FormatPolicy, FormatState, FormatStatus, JobStatus,
    NonEmptyString, SandboxKind, Stage,
};
use labtex_worker::sandbox::limiter::Limiter;
use labtex_worker::util::CancelToken;

fn texlive_root() -> Option<PathBuf> {
    let root = PathBuf::from(
        std::env::var("LABTEX_TEXLIVE_ROOT").unwrap_or_else(|_| "/usr/local/texlive/2026".into()),
    );
    let latexmk = root.join("bin/x86_64-linux/latexmk");
    if latexmk.exists() && common::bwrap_works() {
        Some(root)
    } else {
        eprintln!(
            "skipping: no latexmk at {} (TeX Live is not installed here)",
            latexmk.display()
        );
        None
    }
}

/// What a case needs from the TeX Live beyond latexmk, pdflatex and the LaTeX base, which every
/// scheme installs (a TeX Live without those is broken, and the case fails instead of skipping).
struct Needs {
    /// Programs in `bin/x86_64-linux`.
    programs: &'static [&'static str],
    /// Files kpsewhich must find: packages, `.ltx` sources, fonts.
    files: &'static [&'static str],
}

impl Needs {
    const NOTHING: Needs = Needs {
        programs: &[],
        files: &[],
    };

    /// The programs and files this TeX Live lacks; empty when the case can run.
    fn missing(&self, root: &Path) -> Vec<&'static str> {
        let bin = root.join("bin/x86_64-linux");
        let programs = self.programs.iter().filter(|p| !bin.join(p).is_file());
        let files = self.files.iter().filter(|f| {
            !Command::new(bin.join("kpsewhich"))
                .arg(f)
                .output()
                .is_ok_and(|o| o.status.success() && !o.stdout.trim_ascii().is_empty())
        });
        programs.chain(files).copied().collect()
    }
}

/// Whether the case `what` can run here; prints the `skipping` line when it cannot.
fn can_run(root: &Path, what: &str, needs: &Needs) -> bool {
    let missing = needs.missing(root);
    if !missing.is_empty() {
        eprintln!(
            "skipping {what}: {} lacks {}",
            root.display(),
            missing.join(", ")
        );
    }
    missing.is_empty()
}

fn env(root: &Path) -> Env {
    Env::custom(
        EngineKind::Texlive,
        SandboxKind::Bwrap,
        Limiter::Rlimit,
        |c| {
            c.texlive.root = root.to_owned();
            c.texlive.bin = root.join("bin/x86_64-linux");
        },
    )
}

#[tokio::test]
#[ignore = "needs TeX Live: cargo test -- --ignored texlive"]
async fn texlive_fast_and_full_compile_the_fixtures() {
    let Some(root) = texlive_root() else { return };
    let env = env(&root);
    const XELATEX_FONTS: Needs = Needs {
        programs: &["xelatex"],
        files: &["fontspec.sty", "texgyretermes-regular.otf"],
    };
    const ZH_CTEX: Needs = Needs {
        programs: &["xelatex"],
        files: &["ctex.sty"],
    };
    const BIBTEX: Needs = Needs {
        programs: &["bibtex"],
        files: &["plain.bst"],
    };
    const EPS: Needs = Needs {
        programs: &["epstopdf"],
        files: &["epstopdf-base.sty"],
    };
    for (i, (name, compiler, needs)) in [
        ("minimal", Compiler::Pdflatex, &Needs::NOTHING),
        ("refs-bib", Compiler::Pdflatex, &BIBTEX),
        ("multi-file", Compiler::Pdflatex, &Needs::NOTHING),
        ("xelatex-fonts", Compiler::Xelatex, &XELATEX_FONTS),
        ("zh-ctex", Compiler::Xelatex, &ZH_CTEX),
        ("eps", Compiler::Pdflatex, &EPS),
    ]
    .into_iter()
    .enumerate()
    {
        if !can_run(&root, &format!("fixture {name}"), needs) {
            continue;
        }
        for stage in [Stage::Fast, Stage::Full] {
            let mut req = env.job(i as u64 + 1, env.fixture(name));
            req.stage = stage;
            req.compiler = compiler;
            req.limits.timeout_ms = 180_000;
            let r = env.run(req.clone()).await;
            assert_eq!(r.status, JobStatus::Finished, "{name} {stage:?}: {r:?}");
            assert!(r.has_pdf, "{name} {stage:?}: {}", r.stdout_tail);
            if stage == Stage::Full && name == "refs-bib" {
                assert!(env.out(&req).join("output.bbl").is_file(), "bibtex ran");
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs TeX Live: cargo test -- --ignored texlive"]
async fn texlive_format_dump_and_use() {
    let Some(root) = texlive_root() else { return };
    let env = env(&root);
    // The compile that reports the format missing needs only the fixture's engine and packages; the dump
    // and the compile that uses it need mylatexformat as well.
    const XELATEX_CTEX: Needs = Needs {
        programs: &["xelatex"],
        files: &["ctex.sty"],
    };
    const DUMP: Needs = Needs {
        programs: &[],
        files: &["mylatexformat.ltx"],
    };
    for (project, name, compiler, dump, needs) in [
        (
            10,
            "minimal",
            Compiler::Pdflatex,
            DumpCompiler::Pdflatex,
            &Needs::NOTHING,
        ),
        (
            11,
            "zh-ctex",
            Compiler::Xelatex,
            DumpCompiler::Xelatex,
            &XELATEX_CTEX,
        ),
    ] {
        if !can_run(&root, &format!("format of {name}"), needs) {
            continue;
        }
        let mut req = env.job(project, env.fixture(name));
        req.compiler = compiler;
        req.format_policy = FormatPolicy::Use;
        let r = env.run(req.clone()).await;
        assert_eq!(r.format.state, FormatState::Missing, "{name}");
        assert!(r.has_pdf, "{name}: {}", r.stdout_tail);
        let key = r.format.key.unwrap();
        if !can_run(&root, &format!("format dump of {name}"), &DUMP) {
            continue;
        }
        let mut freq = env.format_request(project, &key, dump);
        freq.limits.timeout_ms = 120_000;
        let d = env.dump(freq).await;
        assert_eq!(d.status, FormatStatus::Ok, "{name}: {}", d.log_tail);
        let r = env.run(env.again(&req)).await;
        assert_eq!(
            r.format.state,
            FormatState::Used,
            "{name}: {}",
            r.stdout_tail
        );
        assert!(r.has_pdf);
    }
}

/// File names that latexmk, TeX, epstopdf or Ghostscript would interpret never run anything (review
/// of WP5): a main file `-pdflatex=…` used to replace latexmk's engine command, and an EPS name
/// starting with `|` became a Ghostscript output pipe. Both ran commands in the sandbox with shell
/// escape off (reproduced with latexmk 4.88, epstopdf 2.36 and Ghostscript 10 before the fix).
#[tokio::test]
#[ignore = "needs TeX Live: cargo test -- --ignored texlive"]
async fn texlive_odd_file_names_never_reach_a_shell() {
    let Some(root) = texlive_root() else { return };
    let env = env(&root);
    let doc = "\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n";
    for (project, name) in [
        (1, "-pdflatex=touch pwned;#.tex"),
        (2, "a$(touch pwned).tex"),
        (3, "-shell-escape.tex"),
    ] {
        for stage in [Stage::Fast, Stage::Full] {
            let mut req = env.job(project, env.manifest(&[(name, doc)]));
            req.main_path = NonEmptyString::try_from(name).unwrap();
            req.stage = stage;
            req.limits.timeout_ms = 120_000;
            let r = env.run(req).await;
            assert_eq!(r.status, JobStatus::Finished, "{name} {stage:?}: {r:?}");
            assert!(r.has_pdf, "{name} {stage:?}: {}", r.stdout_tail);
            assert!(!env.src(project).join("pwned").exists(), "{name} {stage:?}");
        }
    }
    // An EPS figure whose name is a Ghostscript pipe once epstopdf passes it as -sOutputFile=.
    let mut manifest = env.fixture("eps");
    let plot = std::fs::read(common::fixture_dir("eps").join("figures/plot.eps")).unwrap();
    manifest.push(env.entry("figures/|touch pwned;.eps", &plot));
    let mut req = env.job(4, manifest);
    req.limits.timeout_ms = 120_000;
    let r = env.run(req).await;
    assert!(r.has_pdf, "{}", r.stdout_tail);
    let src = env.src(4);
    assert!(!src.join("pwned").exists() && !src.join("figures/pwned").exists());
    assert!(
        src.join("figures/|touch pwned;-eps-converted-to.pdf")
            .is_file()
    );
    assert!(src.join("figures/plot-eps-converted-to.pdf").is_file());
}

/// An EPS conversion that did not happen — here the job was cancelled before it — is done by the
/// next job, although the EPS file itself has not changed since (review of WP5: it used to be
/// queued only by the prepare that wrote the file).
#[tokio::test]
#[ignore = "needs TeX Live: cargo test -- --ignored texlive"]
async fn texlive_an_eps_conversion_that_did_not_happen_is_done_next_time() {
    let Some(root) = texlive_root() else { return };
    let env = env(&root);
    let mut req = env.job(1, env.fixture("eps"));
    req.limits.timeout_ms = 120_000;
    let cancel = CancelToken::new();
    cancel.cancel();
    let r = job::run_job(env.ctx.clone(), req.clone(), cancel).await;
    assert_eq!(r.status, JobStatus::Cancelled, "{r:?}");
    let converted = env.src(1).join("figures/plot-eps-converted-to.pdf");
    assert!(!converted.exists());
    let r = env.run(env.again(&req)).await;
    assert_eq!(r.timings.files_written, 0, "the EPS file did not change");
    assert!(converted.is_file(), "{}", r.stdout_tail);
    assert!(r.has_pdf, "{}", r.stdout_tail);
    assert_eq!(r.scan.errors, 0, "{}", r.stdout_tail);
}

/// memoize on the real TeX Live (checklist 5), with shell escape off as in production: the injected
/// memoize loads without errors (LaTeX 2026-06-01's unknown-key handler broke the plain
/// `\usepackage[extract=no]{memoize}`), writes its memos into the directory the worker created,
/// `memoize-extract.pl` cuts the externs out after the job, and the next job uses them instead of
/// producing them again. Also with a preamble format, and for a main file loading memoize itself.
#[tokio::test]
#[ignore = "needs TeX Live: cargo test -- --ignored texlive"]
async fn texlive_memoize_externs_are_extracted_and_reused() {
    let Some(root) = texlive_root() else { return };
    const MEMOIZE: Needs = Needs {
        programs: &["memoize-extract.pl"],
        files: &["memoize.sty", "tikz.sty", "mylatexformat.ltx"],
    };
    if !can_run(&root, "memoize", &MEMOIZE) {
        return;
    }
    let env = env(&root);
    let own = std::fs::read_to_string(common::fixture_dir("memoize-tikz").join("main.tex"))
        .unwrap()
        .replace(
            "\\usepackage{tikz}",
            "\\usepackage{tikz}\n\\usepackage{memoize}",
        );
    // memoize's manual loads it before the class for beamer.
    let beamer = "\\RequirePackage{memoize}\n\\documentclass{beamer}\n\\usepackage{tikz}\n\\begin{document}\n\\begin{frame}{F}\n\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}\n\\end{frame}\n\\end{document}\n";
    for (project, what, manifest, injected, format) in [
        (20, "injected", env.fixture("memoize-tikz"), true, false),
        (
            21,
            "injected, format",
            env.fixture("memoize-tikz"),
            true,
            true,
        ),
        (
            22,
            "own memoize",
            env.manifest(&[("main.tex", &own)]),
            false,
            false,
        ),
        (
            23,
            "own memoize, format",
            env.manifest(&[("main.tex", &own)]),
            false,
            true,
        ),
        (
            24,
            "own memoize before the class",
            env.manifest(&[("main.tex", beamer)]),
            false,
            false,
        ),
    ] {
        let mut req = env.job(project, manifest);
        req.memoize = true;
        req.limits.timeout_ms = 180_000;
        if format {
            req.format_policy = FormatPolicy::Use;
            let r = env.run(req.clone()).await;
            assert_eq!(r.format.state, FormatState::Missing, "{what}");
            let mut freq =
                env.format_request(project, &r.format.key.unwrap(), DumpCompiler::Pdflatex);
            freq.limits.timeout_ms = 120_000;
            let d = env.dump(freq).await;
            assert_eq!(d.status, FormatStatus::Ok, "{what}: {}", d.log_tail);
            // A fresh warm directory, so the first job below memoizes with the format.
            env.ctx.drop_project(project).await;
        }
        let r = env.run(env.again(&req)).await;
        if format {
            assert_eq!(
                r.format.state,
                FormatState::Used,
                "{what}: {}",
                r.stdout_tail
            );
        }
        assert!(r.has_pdf, "{what}: {}", r.stdout_tail);
        assert_eq!(r.scan.errors, 0, "{what}: {}", r.stdout_tail);
        let m = r.memoize.expect("memoize report");
        assert_eq!(m.injected, injected, "{what}");
        assert_eq!(m.error, None, "{what}");
        assert!(m.extracted >= 1, "{what}: {}", r.stdout_tail);

        let again = env.again(&req);
        let r = env.run(again.clone()).await;
        assert_eq!(r.scan.errors, 0, "{what}: {}", r.stdout_tail);
        assert_eq!(r.memoize.unwrap().extracted, 0, "{what}");
        let log = std::fs::read_to_string(env.out(&again).join("output.log")).unwrap();
        assert!(
            !log.contains("new extern"),
            "{what}: the extern was not reused"
        );
    }
}

/// The injection is safe in front of common preambles (checklist 5): each compiles in full with
/// memoize on, gives a PDF and no errors.
#[tokio::test]
#[ignore = "needs TeX Live: cargo test -- --ignored texlive"]
async fn texlive_memoize_injection_is_safe_with_common_preambles() {
    let Some(root) = texlive_root() else { return };
    const NEEDS: Needs = Needs {
        programs: &["memoize-extract.pl"],
        files: &[
            "memoize.sty",
            "tikz.sty",
            "pgfplots.sty",
            "hyperref.sty",
            "beamer.cls",
        ],
    };
    if !can_run(&root, "memoize preambles", &NEEDS) {
        return;
    }
    let env = env(&root);
    let picture = "\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}";
    let plot = "\\begin{tikzpicture}\\begin{axis}\\addplot {x^2};\\end{axis}\\end{tikzpicture}";
    for (project, preamble, body) in [
        (
            30,
            "\\documentclass{article}\n\\usepackage{tikz}",
            picture.to_owned(),
        ),
        (
            31,
            "\\documentclass{article}\n\\usepackage{pgfplots}\n\\pgfplotsset{compat=newest}",
            plot.to_owned(),
        ),
        (
            32,
            "\\documentclass{article}\n\\usepackage{hyperref}\n\\usepackage{tikz}",
            format!("\\section{{A}}\\label{{a}}See \\ref{{a}}.\n{picture}"),
        ),
        (
            33,
            "\\documentclass{beamer}\n\\usepackage{tikz}",
            format!("\\begin{{frame}}{{F}}\n{picture}\n\\end{{frame}}"),
        ),
    ] {
        let text = format!("{preamble}\n\\begin{{document}}\n{body}\n\\end{{document}}\n");
        let mut req = env.job(project, env.manifest(&[("main.tex", &text)]));
        req.stage = Stage::Full;
        req.memoize = true;
        req.limits.timeout_ms = 180_000;
        let r = env.run(req).await;
        assert!(r.has_pdf, "{preamble}: {}", r.stdout_tail);
        assert_eq!(r.scan.errors, 0, "{preamble}: {}", r.stdout_tail);
        let m = r.memoize.expect("memoize report");
        assert!(
            m.injected && m.error.is_none() && m.extracted >= 1,
            "{preamble}: {m:?}"
        );
    }
}

/// biblatex with biber in the sandbox's 256 MiB `/tmp` (checklist 7): TeX Live's biber unpacks itself
/// there. A full job gives a PDF, an `output.bbl`, and the citation resolves.
#[tokio::test]
#[ignore = "needs TeX Live: cargo test -- --ignored texlive"]
async fn texlive_biber_runs_in_the_sandbox() {
    let Some(root) = texlive_root() else { return };
    const NEEDS: Needs = Needs {
        programs: &["biber"],
        files: &["biblatex.sty"],
    };
    if !can_run(&root, "biber", &NEEDS) {
        return;
    }
    let env = env(&root);
    let main = "\\documentclass{article}\n\\usepackage[backend=biber]{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\nSee \\cite{knuth}.\n\\printbibliography\n\\end{document}\n";
    let bib = "@book{knuth, author = {Donald E. Knuth}, title = {The {\\TeX}book}, publisher = {Addison-Wesley}, year = {1984}}\n";
    let mut req = env.job(40, env.manifest(&[("main.tex", main), ("refs.bib", bib)]));
    req.stage = Stage::Full;
    req.limits.timeout_ms = 180_000;
    // The production default (`compile.tmpMb`); the harness's 64 MiB is too small for biber.
    req.limits.tmp_mb = 256;
    let r = env.run(req.clone()).await;
    assert!(r.has_pdf, "{}", r.stdout_tail);
    assert_eq!(r.scan.errors, 0, "{}", r.stdout_tail);
    assert!(
        env.out(&req).join("output.bbl").is_file(),
        "{}",
        r.stdout_tail
    );
    let log = std::fs::read_to_string(env.out(&req).join("output.log")).unwrap();
    assert!(
        !log.contains("Citation 'knuth' on page"),
        "the citation resolved: {log}"
    );
}

/// `\includeonly` from the command line (checklist 4): after a full job, a fast job with
/// `includeOnly: ["ch1"]` compiles without errors, and ch1's reference to ch2 keeps the number the
/// full job left in the `.aux` files.
#[tokio::test]
#[ignore = "needs TeX Live: cargo test -- --ignored texlive"]
async fn texlive_include_only() {
    let Some(root) = texlive_root() else { return };
    let env = env(&root);
    let mut req = env.job(41, env.fixture("includeonly"));
    req.stage = Stage::Full;
    req.limits.timeout_ms = 180_000;
    let r = env.run(req.clone()).await;
    assert!(r.has_pdf && r.scan.errors == 0, "{}", r.stdout_tail);
    let mut fast = env.again(&req);
    fast.stage = Stage::Fast;
    fast.include_only = Some(vec![NonEmptyString::try_from("ch1").unwrap()]);
    let r = env.run(fast.clone()).await;
    assert!(r.has_pdf, "{}", r.stdout_tail);
    assert_eq!(r.scan.errors, 0, "{}", r.stdout_tail);
    let log = std::fs::read_to_string(env.out(&fast).join("output.log")).unwrap();
    assert!(!log.contains("ch2.tex"), "ch2 was not included: {log}");
    assert!(
        !log.contains("Reference `two' on page"),
        "the reference resolved: {log}"
    );
}

/// The TikZ cache off (`memoize: false`): a main file loading memoize itself compiles without errors
/// and memoizes nothing (no extern pages, since nothing extracts them), and one loading `nomemoize`
/// compiles without errors with the cache on.
#[tokio::test]
#[ignore = "needs TeX Live: cargo test -- --ignored texlive"]
async fn texlive_memoize_off_and_nomemoize() {
    let Some(root) = texlive_root() else { return };
    const NEEDS: Needs = Needs {
        programs: &[],
        files: &["memoize.sty", "nomemoize.sty", "tikz.sty"],
    };
    if !can_run(&root, "memoize off", &NEEDS) {
        return;
    }
    let env = env(&root);
    let picture = "\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}";
    for (project, what, package, memoize) in [
        (50, "own memoize, cache off", "memoize", false),
        (51, "nomemoize, cache on", "nomemoize", true),
    ] {
        let text = format!(
            "\\documentclass{{article}}\n\\usepackage{{tikz}}\n\\usepackage{{{package}}}\n\\begin{{document}}\n{picture}\n\\end{{document}}\n"
        );
        let mut req = env.job(project, env.manifest(&[("main.tex", &text)]));
        req.memoize = memoize;
        req.limits.timeout_ms = 180_000;
        let r = env.run(req.clone()).await;
        assert!(r.has_pdf, "{what}: {}", r.stdout_tail);
        assert_eq!(r.scan.errors, 0, "{what}: {}", r.stdout_tail);
        let log = std::fs::read_to_string(env.out(&req).join("output.log")).unwrap();
        assert!(!log.contains("new extern"), "{what}: nothing is memoized");
    }
}
