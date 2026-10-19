//! Main file names that a tool on the command line would interpret (review of WP5): §3.4 allows a
//! leading `-`, spaces, `$`, backquotes, `;`, `#`… in file names. latexmk reads options anywhere on
//! its command line and runs `%S` through `/bin/sh` inside double quotes, so a main file called
//! `-pdflatex=touch pwned;#.tex` or `a$(touch pwned).tex` used to run commands in the compile sandbox
//! with shell escape off. Such a main file is now compiled through `.labtex-main.tex`, a byte copy,
//! and its own name never reaches an argv. The real-TeX side of this is in tests/texlive.rs and
//! tests/tectonic.rs; here the fake engine shows which file the engine was given.

mod common;

use std::fs;

use common::{Env, main_tex};
use labtex_worker::engine::DERIVED_MAIN;
use labtex_worker::protocol::{
    DumpCompiler, FormatPolicy, FormatState, FormatStatus, JobStatus, NonEmptyString, Stage,
};

#[tokio::test]
async fn an_odd_main_file_name_is_compiled_through_the_derived_copy() {
    require_bwrap!();
    let env = Env::fake();
    let text = main_tex(&[]);
    for (project, name) in [
        (1, "-pdflatex=touch pwned;#.tex"),
        (2, "a$(touch pwned).tex"),
        (3, "paper/my draft `x`.tex"),
    ] {
        for stage in [Stage::Fast, Stage::Full] {
            let mut req = env.job(project, env.manifest(&[(name, &text)]));
            req.main_path = NonEmptyString::try_from(name).unwrap();
            req.stage = stage;
            let r = env.run(req.clone()).await;
            assert_eq!(r.status, JobStatus::Finished, "{name}: {r:?}");
            assert!(r.has_pdf, "{name}: {}", r.stdout_tail);
            let dir = env.src(project).join(name).parent().unwrap().to_owned();
            assert_eq!(fs::read(dir.join(DERIVED_MAIN)).unwrap(), text.as_bytes());
            let log = fs::read_to_string(env.out(&req).join("output.log")).unwrap();
            assert!(log.contains(&format!("**{DERIVED_MAIN}")), "{log}");
        }
    }
    // A plain name is compiled as it is, and the copy left by an odd one goes.
    let mut req = env.job(1, env.manifest(&[("main.tex", &text)]));
    req.main_path = NonEmptyString::try_from("main.tex").unwrap();
    let r = env.run(req.clone()).await;
    assert!(r.has_pdf);
    assert!(!env.src(1).join(DERIVED_MAIN).exists());
    let log = fs::read_to_string(env.out(&req).join("output.log")).unwrap();
    assert!(log.contains("**main.tex"), "{log}");
}

#[tokio::test]
async fn an_odd_main_file_name_dumps_and_uses_a_format_through_the_copy() {
    require_bwrap!();
    let env = Env::fake();
    let name = "-shell-escape.tex";
    let text = main_tex(&[]);
    let mut req = env.job(4, env.manifest(&[(name, &text)]));
    req.main_path = NonEmptyString::try_from(name).unwrap();
    req.format_policy = FormatPolicy::Use;
    let r = env.run(req.clone()).await;
    assert_eq!(r.format.state, FormatState::Missing);
    let mut freq = env.format_request(4, &r.format.key.unwrap(), DumpCompiler::Pdflatex);
    freq.main_path = req.main_path.clone();
    let d = env.dump(freq).await;
    assert_eq!(d.status, FormatStatus::Ok, "{d:?}");
    let used = env.again(&req);
    let r = env.run(used.clone()).await;
    assert_eq!(r.format.state, FormatState::Used, "{}", r.stdout_tail);
    assert!(r.has_pdf);
    let log = fs::read_to_string(env.out(&used).join("output.log")).unwrap();
    assert!(log.contains(&format!("**{DERIVED_MAIN}")), "{log}");
    assert!(log.contains("preloaded format=preamble"), "{log}");
}
