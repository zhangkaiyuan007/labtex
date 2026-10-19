//! ARCH §6.11 / §9.4 "格式缓存" and "dump 硬链接副本" with the fake engine: lookup, dump, use,
//! dependency invalidation, the 24 h negative cache, the silent fallback, and the hard-linked copy a
//! dump works on.

mod common;

use std::fs;
use std::os::unix::fs::MetadataExt;
use std::time::Duration;

use common::{Env, main_tex};
use labtex_worker::engine::DERIVED_MAIN;
use labtex_worker::fmt::ENDOFDUMP;
use labtex_worker::protocol::{
    Compiler, DumpCompiler, FormatHint, FormatPolicy, FormatState, FormatStatus, JobRequest,
    JobStatus, NonEmptyString, Stage,
};
use labtex_worker::workdir;

const WITH_MACROS: &str = "\\documentclass{article}\n\\usepackage{amsmath}\n\\usepackage{macros}\n\\begin{document}\n\\section{A}\n\\mymacro\n\\end{document}\n";

fn use_format(mut req: JobRequest) -> JobRequest {
    req.format_policy = FormatPolicy::Use;
    req
}

#[tokio::test]
async fn miss_then_dump_then_used() {
    require_bwrap!();
    let env = Env::fake();
    let files = [
        ("main.tex", WITH_MACROS),
        ("macros.sty", "\\def\\mymacro{m}\n"),
    ];
    let req = use_format(env.job(1, env.manifest(&files)));
    let r = env.run(req.clone()).await;
    assert_eq!(r.status, JobStatus::Finished);
    assert_eq!(r.format.state, FormatState::Missing, "{:?}", r.format);
    let key = r.format.key.clone().expect("missing reports the baseKey");
    assert_eq!(key.len(), 64);
    assert!(key.bytes().all(|b| b.is_ascii_hexdigit()));

    let d = env
        .dump(env.format_request(1, &key, DumpCompiler::Pdflatex))
        .await;
    assert_eq!(d.status, FormatStatus::Ok, "{d:?}");
    assert_eq!(d.key.as_str(), key);
    // The candidate: <baseKey>-<deps8>/ with preamble.fmt, status.json and deps.json naming macros.sty.
    let fmt_root = env.ctx.fmt_dir();
    let cands: Vec<_> = fs::read_dir(&fmt_root)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(cands.len(), 1);
    let name = cands[0].file_name().unwrap().to_string_lossy().into_owned();
    assert!(
        name.starts_with(&format!("{key}-")) && name.len() == 64 + 1 + 8,
        "{name}"
    );
    let deps: serde_json::Value =
        serde_json::from_slice(&fs::read(cands[0].join("deps.json")).unwrap()).unwrap();
    assert!(deps.get("macros.sty").is_some(), "{deps}");
    assert!(
        deps.get("main.tex").is_none(),
        "the main file is not a dependency"
    );

    let used = env.again(&req);
    let r = env.run(used.clone()).await;
    assert_eq!(r.format.state, FormatState::Used, "{:?}", r.format);
    assert_eq!(
        r.format.key.as_deref(),
        Some(key.as_str()),
        "used reports the baseKey"
    );
    assert!(r.has_pdf);
    let log = fs::read_to_string(env.out(&used).join("output.log")).unwrap();
    assert!(log.contains("preloaded format=preamble"), "{log}");

    // Editing the body does not change the preamble: still used.
    let body_edit = WITH_MACROS.replace("\\mymacro\n", "\\mymacro again\n");
    let r = env
        .run(use_format(
            env.job(1, env.manifest(&[("main.tex", &body_edit), files[1]])),
        ))
        .await;
    assert_eq!(r.format.state, FormatState::Used);

    // A changed dependency invalidates the candidate: missing again, same baseKey.
    let r = env
        .run(use_format(env.job(
            1,
            env.manifest(&[files[0], ("macros.sty", "\\def\\mymacro{changed}\n")]),
        )))
        .await;
    assert_eq!(r.format.state, FormatState::Missing);
    assert_eq!(r.format.key.as_deref(), Some(key.as_str()));
}

#[tokio::test]
async fn a_failed_dump_is_remembered() {
    require_bwrap!();
    let env = Env::fake();
    let main = main_tex(&["fmt=fail"]);
    let req = use_format(env.job(2, env.manifest(&[("main.tex", &main)])));
    let r = env.run(req.clone()).await;
    assert_eq!(r.format.state, FormatState::Missing);
    let key = r.format.key.unwrap();
    let d = env
        .dump(env.format_request(2, &key, DumpCompiler::Pdflatex))
        .await;
    assert_eq!(d.status, FormatStatus::Failed);
    assert!(d.log_tail.contains("nonexistent.sty"), "{}", d.log_tail);
    let r = env.run(env.again(&req)).await;
    assert_eq!(
        r.format.state,
        FormatState::Failed,
        "negative cache for 24 h"
    );
    assert!(r.has_pdf, "the job itself still compiles without a format");
}

#[tokio::test]
async fn a_bad_format_falls_back_within_the_same_job() {
    require_bwrap!();
    let env = Env::fake();
    let main = main_tex(&["fmt=badfmt"]);
    let req = use_format(env.job(3, env.manifest(&[("main.tex", &main)])));
    let key = env.run(req.clone()).await.format.key.unwrap();
    assert_eq!(
        env.dump(env.format_request(3, &key, DumpCompiler::Pdflatex))
            .await
            .status,
        FormatStatus::Ok
    );
    let r = env.run(env.again(&req)).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert_eq!(r.format.state, FormatState::Fallback);
    assert_eq!(r.format.key.as_deref(), Some(key.as_str()));
    assert!(r.has_pdf, "the rerun without the format produced the PDF");
    assert!(
        r.stdout_tail.contains("compiled without it"),
        "{}",
        r.stdout_tail
    );
    // The candidate is now marked failed.
    let r = env.run(env.again(&req)).await;
    assert_eq!(r.format.state, FormatState::Failed);
}

#[tokio::test]
async fn xelatex_dumps_up_to_the_font_line_and_compiles_the_derived_file() {
    require_bwrap!();
    let env = Env::fake();
    let text = fs::read_to_string(common::fixture_dir("xelatex-fonts").join("main.tex")).unwrap();
    let mut req = use_format(env.job(4, env.manifest(&[("main.tex", &text)])));
    req.compiler = Compiler::Xelatex;
    let r = env.run(req.clone()).await;
    assert_eq!(r.format.state, FormatState::Missing, "{:?}", r.format);
    let key = r.format.key.unwrap();
    assert_eq!(
        env.dump(env.format_request(4, &key, DumpCompiler::Xelatex))
            .await
            .status,
        FormatStatus::Ok
    );
    let r = env.run(env.again(&req)).await;
    assert_eq!(r.format.state, FormatState::Used);
    let derived = fs::read_to_string(env.src(4).join(DERIVED_MAIN)).unwrap();
    assert_eq!(derived.lines().count(), text.lines().count());
    assert_eq!(
        derived.lines().nth(1).unwrap(),
        format!("{ENDOFDUMP}\\usepackage{{fontspec}}")
    );
    // Without a format, no derived file is left over.
    let r = env
        .run(env.again(&{
            let mut off = req.clone();
            off.format_policy = FormatPolicy::Off;
            off
        }))
        .await;
    assert_eq!(r.format.state, FormatState::Disabled);
    assert!(!env.src(4).join(DERIVED_MAIN).exists());
}

#[tokio::test]
async fn states_and_hints_without_a_dump() {
    require_bwrap!();
    let env = Env::fake();
    let check = |text: &str, compiler: Compiler, policy: FormatPolicy, include_only: bool| {
        let mut req = env.job(5, env.manifest(&[("main.tex", text)]));
        req.compiler = compiler;
        req.format_policy = policy;
        if include_only {
            req.include_only = Some(vec![NonEmptyString::try_from("ch1").unwrap()]);
        }
        req
    };
    let cases = [
        (
            check(&main_tex(&[]), Compiler::Pdflatex, FormatPolicy::Off, false),
            FormatState::Disabled,
            Some(FormatHint::PolicyOff),
        ),
        (
            check(&main_tex(&[]), Compiler::Pdflatex, FormatPolicy::Off, true),
            FormatState::Disabled,
            Some(FormatHint::IncludeOnly),
        ),
        (
            check(&main_tex(&[]), Compiler::Lualatex, FormatPolicy::Use, false),
            FormatState::Unsupported,
            Some(FormatHint::Lualatex),
        ),
        (
            check(
                "\\documentclass{ctexart}\n\\begin{document}\nx\n\\end{document}\n",
                Compiler::Xelatex,
                FormatPolicy::Use,
                false,
            ),
            FormatState::Disabled,
            Some(FormatHint::ClassLoadsFonts),
        ),
        (
            check(
                "\\documentclass{article}\nno document\n",
                Compiler::Pdflatex,
                FormatPolicy::Use,
                false,
            ),
            FormatState::Disabled,
            Some(FormatHint::NoBeginDocument),
        ),
    ];
    for (req, state, hint) in cases {
        let r = env.run(req).await;
        assert_eq!((r.format.state, r.format.hint), (state, hint));
        assert_eq!(r.format.key, None);
    }
    // includeOnly with policy 'use' on a fast run (core never sends it, §6.11): still not used.
    let r = env
        .run(check(
            &main_tex(&[]),
            Compiler::Pdflatex,
            FormatPolicy::Use,
            true,
        ))
        .await;
    assert_eq!(
        (r.format.state, r.format.hint),
        (FormatState::Disabled, Some(FormatHint::IncludeOnly))
    );
    // zh-ctex: article + a separate \usepackage[UTF8]{ctex} line is dumpable with xelatex.
    let zh = fs::read_to_string(common::fixture_dir("zh-ctex").join("main.tex")).unwrap();
    let r = env
        .run(check(&zh, Compiler::Xelatex, FormatPolicy::Use, false))
        .await;
    assert_eq!(r.format.state, FormatState::Missing);
}

#[tokio::test]
async fn stale_dump_requests() {
    require_bwrap!();
    let env = Env::fake();
    // No warm directory yet.
    let d = env
        .dump(env.format_request(6, &"0".repeat(64), DumpCompiler::Pdflatex))
        .await;
    assert_eq!(d.status, FormatStatus::Stale);
    let req = use_format(env.job(6, env.manifest(&[("main.tex", &main_tex(&[]))])));
    let key = env.run(req).await.format.key.unwrap();
    // The preamble changed since core asked.
    let d = env
        .dump(env.format_request(6, &"0".repeat(64), DumpCompiler::Pdflatex))
        .await;
    assert_eq!(d.status, FormatStatus::Stale);
    // Another compiler than the warm directory's.
    let d = env
        .dump(env.format_request(6, &key, DumpCompiler::Xelatex))
        .await;
    assert_eq!(d.status, FormatStatus::Stale);
    assert_eq!(
        env.dump(env.format_request(6, &key, DumpCompiler::Pdflatex))
            .await
            .status,
        FormatStatus::Ok
    );
}

#[tokio::test]
async fn the_dump_copy_holds_only_sources_and_a_concurrent_job_is_unaffected() {
    require_bwrap!();
    let env = Env::fake();
    let main = main_tex(&["delay=600"]);
    let files = [
        ("main.tex", main.as_str()),
        ("macros.sty", "% m\n"),
        ("sub/x.tex", "x"),
    ];
    let req = use_format(env.job(7, env.manifest(&files)));
    let r = env.run(req.clone()).await;
    let key = r.format.key.unwrap();

    // cp -al: exactly the state.json sources, hard-linked; no output.* or aux files.
    let copy = env.dir.path().join("copy");
    let st = workdir::link_sources(&env.ctx.project(7), &copy)
        .unwrap()
        .unwrap();
    let mut names: Vec<String> = Vec::new();
    for e in walk(&copy) {
        names.push(
            e.strip_prefix(&copy)
                .unwrap()
                .to_string_lossy()
                .into_owned(),
        );
    }
    names.sort();
    assert_eq!(names, ["macros.sty", "main.tex", "sub/x.tex"]);
    assert_eq!(st.files.len(), 3);
    assert_eq!(
        fs::metadata(copy.join("main.tex")).unwrap().nlink(),
        2,
        "a hard link"
    );
    assert!(env.src(7).join("output.aux").is_file());
    fs::remove_dir_all(&copy).unwrap();

    // A dump and a compile of the same project at the same time (§6.4: the dump has its own slot).
    let ctx = env.ctx.clone();
    let freq = env.format_request(7, &key, DumpCompiler::Pdflatex);
    let dump = tokio::spawn(async move {
        labtex_worker::job::run_format(ctx, freq, labtex_worker::util::CancelToken::new()).await
    });
    tokio::time::sleep(Duration::from_millis(150)).await;
    let mut full = env.again(&req);
    full.stage = Stage::Full;
    let r = env.run(full.clone()).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(r.has_pdf, "collect accepted the outputs (single links)");
    assert!(
        !r.stdout_tail.contains("several links"),
        "{}",
        r.stdout_tail
    );
    assert_eq!(dump.await.unwrap().unwrap().status, FormatStatus::Ok);
    // The dump directory is gone afterwards.
    let fmtbuild = workdir::fmtbuild_dir(&env.cfg().work_root);
    assert_eq!(fs::read_dir(&fmtbuild).map(|d| d.count()).unwrap_or(0), 0);
}

fn walk(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    for e in fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            out.extend(walk(&p));
        } else {
            out.push(p);
        }
    }
    out
}

const PREAMBLE: &str = "\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n";

/// Dumps the format for `project`'s current preamble and checks that the next run uses it.
async fn dump_and_use(env: &Env, req: &JobRequest) -> String {
    let r = env.run(req.clone()).await;
    assert_eq!(r.format.state, FormatState::Missing, "{:?}", r.format);
    let key = r.format.key.unwrap();
    let d = env
        .dump(env.format_request(req.project_id.get(), &key, DumpCompiler::Pdflatex))
        .await;
    assert_eq!(d.status, FormatStatus::Ok, "{d:?}");
    assert_eq!(
        env.run(env.again(req)).await.format.state,
        FormatState::Used
    );
    key
}

/// A fatal error in the body ends the run without a PDF with or without the format; that is not
/// the format's fault, and neither this project nor the others sharing the format lose it (review:
/// one project's auto-compile mid-typing used to switch the format off for a day for everyone with
/// the same preamble).
#[tokio::test]
async fn a_body_failure_does_not_switch_the_format_off() {
    require_bwrap!();
    let env = Env::fake();
    let good = format!("{PREAMBLE}\\section{{A}}\nok\n\\end{{document}}\n");
    let a = use_format(env.job(31, env.manifest(&[("main.tex", &good)])));
    dump_and_use(&env, &a).await;

    // Project 32, same preamble: the shared candidate is used, and the body fails at line 5.
    let bad = format!(
        "{PREAMBLE}\\section{{A}}\n%!fake outcome=failed\n%!fake error=5:Emergency stop.\n\\end{{document}}\n"
    );
    let b = use_format(env.job(32, env.manifest(&[("main.tex", &bad)])));
    let r = env.run(b.clone()).await;
    assert_eq!(r.format.state, FormatState::Fallback, "{:?}", r.format);
    assert!(!r.has_pdf);
    assert!(
        r.stdout_tail
            .contains("gave none either, so the format is kept"),
        "{}",
        r.stdout_tail
    );
    // Fixed: 32 is back on the format, and 31 never lost it.
    let fixed = use_format(env.job(32, env.manifest(&[("main.tex", &good)])));
    assert_eq!(env.run(fixed).await.format.state, FormatState::Used);
    assert_eq!(env.run(env.again(&a)).await.format.state, FormatState::Used);
}

/// When the format is to blame, the failure is recorded for the project it failed in only: a
/// shared candidate stays in use by the others.
#[tokio::test]
async fn a_format_failing_in_one_project_stays_on_for_the_others() {
    require_bwrap!();
    let env = Env::fake();
    let good = format!("{PREAMBLE}\\section{{A}}\nok\n\\end{{document}}\n");
    let a = use_format(env.job(41, env.manifest(&[("main.tex", &good)])));
    dump_and_use(&env, &a).await;
    // Same preamble; the directive in the body makes the fake report a broken format.
    let broken = format!("{PREAMBLE}%!fake fmt=badfmt\n\\section{{A}}\n\\end{{document}}\n");
    let b = use_format(env.job(42, env.manifest(&[("main.tex", &broken)])));
    let r = env.run(b.clone()).await;
    assert_eq!(r.format.state, FormatState::Fallback);
    assert!(r.has_pdf, "the rerun without the format");
    assert_eq!(
        env.run(env.again(&b)).await.format.state,
        FormatState::Failed
    );
    assert_eq!(env.run(env.again(&a)).await.format.state, FormatState::Used);
    // Project 41 using (and so touching) the shared candidate does not bring it back for 42.
    assert_eq!(
        env.run(env.again(&b)).await.format.state,
        FormatState::Failed
    );
}

/// `preamble.fls` is written by the dumping TeX process, which can drop entries from it. So a format
/// is shared with other projects only when the dump's copy held nothing outside the main file and
/// the recorded deps; otherwise only its own project uses it.
#[tokio::test]
async fn a_format_is_shared_only_when_the_dump_could_not_read_unrecorded_files() {
    require_bwrap!();
    let env = Env::fake();
    let text = format!("{PREAMBLE}\\section{{A}}\nok\n\\end{{document}}\n");
    // fig.pdf is in the project but not read by the preamble.
    let files = [("main.tex", text.as_str()), ("fig.pdf", "%PDF-1.5 fake")];
    let a = use_format(env.job(51, env.manifest(&files)));
    let key = dump_and_use(&env, &a).await;
    let names: Vec<String> = fs::read_dir(env.ctx.fmt_dir())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names.len(), 1);
    assert!(names[0].starts_with(&format!("{key}-p51-")), "{names:?}");
    // Another project with the same preamble does not see it.
    let b = use_format(env.job(52, env.manifest(&[("main.tex", &text)])));
    assert_eq!(env.run(b.clone()).await.format.state, FormatState::Missing);
    // Its own dump (a single-file project: nothing unrecorded) is shared, and 51 may use it too.
    let d = env
        .dump(env.format_request(52, &key, DumpCompiler::Pdflatex))
        .await;
    assert_eq!(d.status, FormatStatus::Ok);
    assert!(
        fs::read_dir(env.ctx.fmt_dir())
            .unwrap()
            .any(|e| { e.unwrap().file_name().to_string_lossy().len() == 64 + 1 + 8 })
    );
    assert_eq!(env.run(env.again(&b)).await.format.state, FormatState::Used);
    assert_eq!(env.run(env.again(&a)).await.format.state, FormatState::Used);
}
