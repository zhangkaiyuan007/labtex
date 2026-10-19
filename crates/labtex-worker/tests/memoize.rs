//! ARCH §6.7 / §6.8 / §9.4 "memoize" with the fake engine: injection into the derived main file,
//! extraction after the job, and nothing extracted twice.

mod common;

use std::fs;

use common::Env;
use labtex_worker::engine::{DERIVED_MAIN, MEMOIZE_INJECTION, OWN_MEMOIZE_OPTIONS};
use labtex_worker::protocol::JobStatus;

const TIKZ: &str = "\\documentclass{article}\n%!fake memoize=2\n\\usepackage{tikz}\n\\begin{document}\n\\section{Fig}\n\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}\n\\end{document}\n";

#[tokio::test]
async fn externs_are_extracted_once_and_the_main_file_is_injected_in_place() {
    require_bwrap!();
    let env = Env::fake();
    let mut req = env.job(1, env.manifest(&[("main.tex", TIKZ)]));
    req.memoize = true;
    let r = env.run(req.clone()).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(r.has_pdf);
    let m = r.memoize.as_ref().expect("memoize report");
    assert!(m.injected);
    assert_eq!(m.extracted, 2, "{r:?}");
    assert_eq!(m.error, None);

    let src = env.src(1);
    let derived = fs::read_to_string(src.join(DERIVED_MAIN)).unwrap();
    assert_eq!(
        derived.lines().count(),
        TIKZ.lines().count(),
        "line numbers do not move"
    );
    assert_eq!(
        derived.lines().next().unwrap(),
        format!("\\documentclass{{article}}{MEMOIZE_INJECTION}")
    );
    for i in 1..=2 {
        assert!(
            src.join(format!("output.memo.dir/fake-extern-{i}.pdf"))
                .is_file()
        );
    }
    // The log names the derived file; core maps it back to mainPath (§6.8).
    let log = fs::read_to_string(env.out(&req).join("output.log")).unwrap();
    assert!(log.contains("(./.labtex-main.tex"), "{log}");

    // Second run: the externs exist, nothing new is extracted, output.mmz survived prepare.
    let r = env.run(env.again(&req)).await;
    assert_eq!(r.memoize.as_ref().unwrap().extracted, 0);
    assert!(src.join("output.mmz").is_file());
    assert!(!r.cold_start);
}

#[tokio::test]
async fn a_main_file_loading_memoize_itself_only_gets_extract_no_and_is_still_extracted() {
    require_bwrap!();
    let env = Env::fake();
    let text = TIKZ.replace(
        "\\usepackage{tikz}",
        "\\usepackage{tikz}\n\\usepackage{memoize}",
    );
    let mut req = env.job(2, env.manifest(&[("main.tex", &text)]));
    req.memoize = true;
    let r = env.run(req).await;
    let m = r.memoize.expect("memoize report");
    assert!(!m.injected);
    assert_eq!(m.extracted, 2);
    let derived = fs::read_to_string(env.src(2).join(DERIVED_MAIN)).unwrap();
    assert!(
        derived.contains(&format!("{OWN_MEMOIZE_OPTIONS}\\usepackage{{memoize}}")),
        "{derived}"
    );
    assert_eq!(derived.lines().count(), text.lines().count());
}

#[tokio::test]
async fn memoize_off_reports_null_and_leaves_the_main_file_alone() {
    require_bwrap!();
    let env = Env::fake();
    let r = env
        .run(env.job(3, env.manifest(&[("main.tex", TIKZ)])))
        .await;
    assert_eq!(r.memoize, None);
    assert!(!env.src(3).join("output.mmz").exists());
    assert!(!env.src(3).join(DERIVED_MAIN).exists());
}

#[tokio::test]
async fn switching_memoize_on_is_a_cold_start() {
    require_bwrap!();
    let env = Env::fake();
    let req = env.job(4, env.manifest(&[("main.tex", TIKZ)]));
    env.run(req.clone()).await;
    let mut on = env.again(&req);
    on.memoize = true;
    assert!(env.run(on).await.cold_start);
}
