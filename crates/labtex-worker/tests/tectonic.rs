//! Real compiles with tectonic in the §6.9 sandbox (ARCH §9.4 "真实编译"), run as
//! `cargo test -p labtex-worker -- --ignored tectonic` (part of `npm run test:tectonic`). tectonic runs
//! with `--only-cached`: fill its cache once with `npm run warm:tectonic`; without a cache the tests
//! say so and pass. A cache that only needs its weekly bundle check is not "missing": that must work
//! offline (see `tectonic_compiles_from_a_cache_last_checked_nine_days_ago`), so the tests fail on it.

mod common;

use std::fs;
use std::io::Read;
use std::path::PathBuf;

use common::Env;
use labtex_worker::engine::tectonic::{CA_CERTIFICATES_HINT, lacks_ca_certificates};
use labtex_worker::protocol::{
    Artifact, Compiler, EngineKind, FormatHint, FormatPolicy, FormatState, JobResult, JobStatus,
    NonEmptyString, SandboxKind, ShellEscape, Stage,
};
use labtex_worker::sandbox::limiter::Limiter;

fn tectonic_ready() -> bool {
    let cache = PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".cache/tectonic");
    if !std::path::Path::new("/usr/bin/tectonic").exists() {
        eprintln!("skipping: /usr/bin/tectonic is not installed");
        return false;
    }
    if !fs::read_dir(&cache).is_ok_and(|mut d| d.next().is_some()) {
        eprintln!(
            "skipping: the tectonic cache {} is empty; run `npm run warm:tectonic` once (needs network)",
            cache.display()
        );
        return false;
    }
    if !common::bwrap_works() {
        eprintln!("skipping: bwrap cannot create a sandbox on this machine");
        return false;
    }
    true
}

fn env() -> Env {
    Env::new(EngineKind::Tectonic, SandboxKind::Bwrap, Limiter::Rlimit)
}

/// tectonic's panic for want of CA certificates is a worker bug (the sandbox binds them), never a
/// reason to skip.
fn assert_no_ca_panic(name: &str, r: &JobResult) {
    assert!(
        !lacks_ca_certificates(&r.stdout_tail),
        "{name}: {CA_CERTIFICATES_HINT}\n{}",
        r.stdout_tail
    );
}

/// Whether a failed run only lacked files in tectonic's cache (`--only-cached`): an incomplete
/// warm-up, not a worker problem (§9.1: skip and say why).
fn missing_from_cache(stdout_tail: &str) -> bool {
    stdout_tail.contains("using only cached resource files") && stdout_tail.contains("not found")
}

/// fontspec finds `\\setmainfont{TeX Gyre Termes}` by family name through fontconfig, so the font must
/// be installed on the host (production links TeX Live's fonts into fontconfig, §10.1).
fn missing_system_font(stdout_tail: &str) -> bool {
    stdout_tail.contains("Package fontspec Error: The font")
}

async fn compile_fixture(env: &Env, project: u64, name: &str, compiler: Compiler) {
    let mut req = env.job(project, env.fixture(name));
    req.stage = Stage::Full;
    req.compiler = compiler;
    req.limits.timeout_ms = 120_000;
    let r = env.run(req.clone()).await;
    assert_eq!(r.status, JobStatus::Finished, "{name}: {r:?}");
    assert_no_ca_panic(name, &r);
    // With -Z continue-on-errors tectonic writes a PDF even past these errors, so look at the output
    // whether or not there is one.
    if missing_from_cache(&r.stdout_tail) {
        eprintln!(
            "skipping {name}: the tectonic cache lacks a file it needs; run `npm run warm:tectonic` (needs network)"
        );
        return;
    }
    if missing_system_font(&r.stdout_tail) {
        eprintln!(
            "skipping {name}: fontconfig on this host cannot find the font it names (TeX Gyre: Debian fonts-texgyre, Arch tex-gyre-fonts)"
        );
        return;
    }
    assert!(r.has_pdf, "{name}: {}", r.stdout_tail);
    assert_eq!(r.scan.errors, 0, "{name}: {}", r.stdout_tail);
    assert!(
        r.artifacts.contains(&Artifact::Synctex),
        "{name}: {:?}",
        r.artifacts
    );
    assert_eq!(r.format.state, FormatState::Disabled, "policy off");
    let out = env.out(&req);
    assert!(
        fs::read(out.join("output.pdf"))
            .unwrap()
            .starts_with(b"%PDF-")
    );
    // tectonic writes <stem>.*; the worker renames them to output.* and maps /work paths in SyncTeX.
    let mut synctex = String::new();
    flate2::read::GzDecoder::new(fs::File::open(out.join("output.synctex.gz")).unwrap())
        .read_to_string(&mut synctex)
        .unwrap();
    assert!(synctex.contains("/work/main.tex"), "{name}");
    assert!(out.join("output.log").is_file());
}

#[tokio::test]
#[ignore = "real tectonic compiles: cargo test -- --ignored tectonic"]
async fn tectonic_compiles_the_fixtures() {
    if !tectonic_ready() {
        return;
    }
    let env = env();
    compile_fixture(&env, 1, "minimal", Compiler::Pdflatex).await;
    compile_fixture(&env, 2, "multi-file", Compiler::Pdflatex).await;
    compile_fixture(&env, 3, "xelatex-fonts", Compiler::Xelatex).await;
    compile_fixture(&env, 4, "zh-ctex", Compiler::Xelatex).await;
}

#[tokio::test]
#[ignore = "real tectonic compiles: cargo test -- --ignored tectonic"]
async fn tectonic_errors_and_incremental_sync() {
    if !tectonic_ready() {
        return;
    }
    let env = env();
    // fixtures/tex/error: an undefined control sequence on line 12.
    let req = env.job(1, env.fixture("error"));
    let r = env.run(req.clone()).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert_no_ca_panic("error", &r);
    assert!(r.scan.errors >= 1, "{r:?}");
    // `-Z continue-on-errors`: a PDF despite the error, so core reports `errors` (as with TeX Live's
    // latexmk -f), not `failed`.
    assert!(r.has_pdf, "{}", r.stdout_tail);
    assert!(r.artifacts.contains(&Artifact::Pdf));
    // tectonic has no -file-line-error: the error is `! Undefined control sequence.` + `l.12 …`,
    // which core's log parser reads with the file stack (§6.13).
    let log = fs::read_to_string(env.out(&req).join("output.log")).unwrap();
    assert!(log.contains("! Undefined control sequence."), "{log}");
    assert!(log.contains("l.12 \\undefinedcommand"), "{log}");

    // multi-file: changing only chapters/intro.tex writes one file (§9.5 #12).
    let manifest = env.fixture("multi-file");
    let r = env.run(env.job(2, manifest.clone())).await;
    assert_eq!(r.timings.files_written, 2);
    let mut changed = manifest;
    let intro = changed
        .iter_mut()
        .find(|m| m.path.as_str() == "chapters/intro.tex")
        .unwrap();
    *intro = env.entry("chapters/intro.tex", b"This is the changed introduction.\n");
    let r = env.run(env.job(2, changed)).await;
    assert!(r.has_pdf);
    assert_eq!(r.timings.files_written, 1);
    assert!(!r.cold_start);
}

#[tokio::test]
#[ignore = "real tectonic compiles: cargo test -- --ignored tectonic"]
async fn tectonic_refuses_write18_and_formats() {
    if !tectonic_ready() {
        return;
    }
    let env = env();
    let main = "\\documentclass{article}\n\\begin{document}\n\\immediate\\write18{touch pwned}\nHello.\n\\end{document}\n";
    let mut req = env.job(1, env.manifest(&[("main.tex", main)]));
    req.shell_escape = ShellEscape::Full; // --untrusted wins over the project setting
    req.format_policy = FormatPolicy::Use;
    let r = env.run(req.clone()).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(!env.src(1).join("pwned").exists(), "\\write18 ran");
    assert_eq!(r.format.state, FormatState::Unsupported);
    assert_eq!(r.format.hint, Some(FormatHint::Engine));
    assert_eq!(r.memoize, None);
}

/// Regression: once the cache's last bundle check is over a week old, tectonic tries the network
/// before compiling; without CA certificates in the sandbox it panicked and nothing compiled.
#[tokio::test]
#[ignore = "real tectonic compiles: cargo test -- --ignored tectonic"]
async fn tectonic_compiles_from_a_cache_last_checked_nine_days_ago() {
    if !tectonic_ready() {
        return;
    }
    let Some(cache) = common::aged_tectonic_cache(9) else {
        return;
    };
    let env = Env::custom(
        EngineKind::Tectonic,
        SandboxKind::Bwrap,
        Limiter::Rlimit,
        |c| c.tectonic.cache_dir = cache.path().to_owned(),
    );
    let req = env.job(1, env.fixture("minimal"));
    let r = env.run(req.clone()).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert_no_ca_panic("minimal", &r);
    assert!(r.has_pdf, "{}", r.stdout_tail);
    assert_eq!(r.scan.errors, 0, "{}", r.stdout_tail);
}

/// A main file whose name latexmk's shell or an option parser would read (§3.4 allows it) is compiled
/// through the derived copy; tectonic's `.labtex-main.*` outputs come back as `output.*`.
#[tokio::test]
#[ignore = "real tectonic compiles: cargo test -- --ignored tectonic"]
async fn tectonic_compiles_a_main_file_with_an_odd_name() {
    if !tectonic_ready() {
        return;
    }
    let env = env();
    let name = "-X draft $(touch pwned).tex";
    let main = "\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n";
    let mut req = env.job(1, env.manifest(&[(name, main)]));
    req.main_path = NonEmptyString::try_from(name).unwrap();
    let r = env.run(req.clone()).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(r.has_pdf, "{}", r.stdout_tail);
    assert_eq!(r.scan.errors, 0, "{}", r.stdout_tail);
    assert!(!env.src(1).join("pwned").exists());
    let mut synctex = String::new();
    flate2::read::GzDecoder::new(fs::File::open(env.out(&req).join("output.synctex.gz")).unwrap())
        .read_to_string(&mut synctex)
        .unwrap();
    assert!(synctex.contains("/work/.labtex-main.tex"), "{synctex}");
}
