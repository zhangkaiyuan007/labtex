//! ARCH §9.4 "同步" and "aux-good": incremental sync of the warm directory through real fake-engine
//! jobs in the bwrap sandbox.

mod common;

use std::fs;
use std::time::Duration;

use common::{Env, main_tex};
use labtex_worker::job;
use labtex_worker::protocol::{JobFailReason, JobStatus, ManifestEntry, NonEmptyString, Sha256Hex};
use labtex_worker::util::CancelToken;
use labtex_worker::workdir::ProjectState;

#[tokio::test]
async fn first_sync_writes_everything_then_only_what_changed() {
    require_bwrap!();
    let env = Env::fake();
    let manifest = env.fixture("multi-file");
    assert_eq!(manifest.len(), 2);
    let req = env.job(1, manifest.clone());
    let r = env.run(req.clone()).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(r.has_pdf);
    assert!(r.cold_start);
    assert_eq!(r.timings.files_written, 2);

    // Same content: nothing to write, and the aux files of the last run are still there.
    let r = env.run(env.again(&req)).await;
    assert!(!r.cold_start);
    assert_eq!(r.timings.files_written, 0);

    // Only chapters/intro.tex changed: one write (§9.5 #12 asks the same of tectonic).
    let mut changed = manifest.clone();
    let intro = changed
        .iter_mut()
        .find(|m| m.path.as_str() == "chapters/intro.tex")
        .unwrap();
    *intro = env.entry("chapters/intro.tex", b"A changed introduction.\n");
    let r = env.run(env.again(&env.job(1, changed))).await;
    assert_eq!(r.status, JobStatus::Finished);
    assert_eq!(r.timings.files_written, 1);
    assert_eq!(
        fs::read_to_string(env.src(1).join("chapters/intro.tex")).unwrap(),
        "A changed introduction.\n"
    );
}

#[tokio::test]
async fn removed_inputs_are_deleted_with_their_empty_directories_and_aux_files_stay() {
    require_bwrap!();
    let env = Env::fake();
    let main = main_tex(&[]);
    let manifest = env.manifest(&[
        ("main.tex", &main),
        ("chapters/deep/one.tex", "one"),
        ("figures/keep.txt", "keep"),
    ]);
    let r = env.run(env.job(2, manifest)).await;
    assert_eq!(r.status, JobStatus::Finished);
    let src = env.src(2);
    // Something TeX made that is not an input: kept across runs (§6.7).
    fs::write(src.join("notes.toc"), "toc").unwrap();
    fs::write(src.join("figures/plot-eps-converted-to.pdf"), "pdf").unwrap();

    let manifest = env.manifest(&[("main.tex", &main), ("figures/keep.txt", "keep")]);
    let r = env.run(env.job(2, manifest)).await;
    assert_eq!(r.status, JobStatus::Finished);
    assert!(
        !src.join("chapters").exists(),
        "empty directories are removed"
    );
    assert!(src.join("figures/keep.txt").is_file());
    assert!(src.join("notes.toc").is_file());
    assert!(src.join("figures/plot-eps-converted-to.pdf").is_file());
    assert!(src.join("output.aux").is_file());
}

#[tokio::test]
async fn a_killed_flag_left_by_a_crash_means_a_cold_start() {
    require_bwrap!();
    let env = Env::fake();
    let req = env.job(3, env.manifest(&[("main.tex", &main_tex(&[]))]));
    assert!(env.run(req.clone()).await.cold_start);
    let src = env.src(3);
    fs::write(src.join("stale.toc"), "from before the crash").unwrap();
    // Simulate a worker that died mid-job: state.json still says killed.
    let state_path = env.project_dir(3).join("state.json");
    let mut st: ProjectState = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    st.killed = true;
    fs::write(&state_path, serde_json::to_vec(&st).unwrap()).unwrap();

    let r = env.run(env.again(&req)).await;
    assert!(r.cold_start);
    assert_eq!(
        r.timings.files_written, 0,
        "sources are kept on a cold start"
    );
    assert!(
        !src.join("stale.toc").exists(),
        "aux files are dropped on a cold start"
    );
    let st: ProjectState = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert!(!st.killed);
}

#[tokio::test]
async fn changing_compiler_or_main_file_is_a_cold_start() {
    require_bwrap!();
    let env = Env::fake();
    let req = env.job(4, env.manifest(&[("main.tex", &main_tex(&[]))]));
    env.run(req.clone()).await;
    let mut xe = env.again(&req);
    xe.compiler = labtex_worker::protocol::Compiler::Xelatex;
    assert!(env.run(xe.clone()).await.cold_start);
    assert!(!env.run(env.again(&xe)).await.cold_start);
}

#[tokio::test]
async fn bad_paths_are_refused_before_anything_is_written() {
    require_bwrap!();
    let env = Env::fake();
    let main = env.entry("main.tex", main_tex(&[]).as_bytes());
    for bad in [
        "../x",
        "/etc/passwd",
        "a//b",
        "output.pdf",
        "a/./b",
        "x\\y",
        ".labtex-main.tex",
    ] {
        let evil = ManifestEntry {
            path: NonEmptyString::try_from(bad).unwrap(),
            hash: main.hash.clone(),
            size: main.size,
        };
        let r = env.run(env.job(5, vec![main.clone(), evil])).await;
        assert_eq!(r.status, JobStatus::Error, "{bad}");
        assert_eq!(r.reason, Some(JobFailReason::BadPath), "{bad}: {r:?}");
        assert!(
            r.error.as_deref().unwrap_or("").contains("bad path"),
            "{bad}"
        );
    }
    // The main file itself, includeOnly entries and outDir are checked too.
    let mut req = env.job(5, vec![main.clone()]);
    req.main_path = NonEmptyString::try_from("../main.tex").unwrap();
    assert_eq!(env.run(req).await.reason, Some(JobFailReason::BadPath));
    let mut req = env.job(5, vec![main.clone()]);
    req.include_only = Some(vec![
        NonEmptyString::try_from("a}\\input{/etc/passwd").unwrap(),
    ]);
    assert_eq!(env.run(req).await.reason, Some(JobFailReason::BadPath));
    let mut req = env.job(5, vec![main.clone()]);
    req.out_dir = NonEmptyString::try_from("../../escape.tmp").unwrap();
    assert_eq!(env.run(req).await.reason, Some(JobFailReason::BadPath));
    assert!(!env.project_dir(5).exists(), "nothing was synced");
}

#[tokio::test]
async fn a_missing_blob_is_reported_and_leaves_the_directory_alone() {
    require_bwrap!();
    let env = Env::fake();
    let mut manifest = env.manifest(&[("main.tex", &main_tex(&[]))]);
    manifest.push(ManifestEntry {
        path: NonEmptyString::try_from("missing.png").unwrap(),
        hash: Sha256Hex::try_from("f".repeat(64)).unwrap(),
        size: 10,
    });
    let r = env.run(env.job(6, manifest)).await;
    assert_eq!(r.status, JobStatus::Error);
    assert_eq!(r.reason, Some(JobFailReason::BlobMissing));
    assert!(!env.src(6).join("main.tex").exists());
}

#[tokio::test]
async fn aux_good_is_kept_after_success_and_restored_after_cancel() {
    require_bwrap!();
    let env = Env::fake();
    let ok = env.job(7, env.manifest(&[("main.tex", &main_tex(&[]))]));
    let r = env.run(ok).await;
    assert_eq!(r.status, JobStatus::Finished);
    let src = env.src(7);
    let good = env.project_dir(7).join("aux-good/output.aux");
    let before = fs::read_to_string(src.join("output.aux")).unwrap();
    assert_eq!(fs::read_to_string(&good).unwrap(), before);

    // A slow run: the fake rewrites output.aux at once, then sleeps; cancel it mid-way.
    let slow = env.job(7, env.manifest(&[("main.tex", &main_tex(&["delay=5000"]))]));
    let cancel = CancelToken::new();
    let c2 = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(400)).await;
        c2.cancel();
    });
    let t = std::time::Instant::now();
    let r = job::run_job(env.ctx.clone(), slow, cancel).await;
    assert!(t.elapsed() < Duration::from_secs(3), "{:?}", t.elapsed());
    assert_eq!(r.status, JobStatus::Cancelled);
    assert_eq!(r.reason, Some(JobFailReason::Killed));
    assert!(r.artifacts.is_empty());
    assert_eq!(
        fs::read_to_string(src.join("output.aux")).unwrap(),
        before,
        "output.aux is back to its state before the cancelled run"
    );
    assert!(
        !src.join("output.pdf").exists(),
        "no stale PDF from earlier runs"
    );
}

#[tokio::test]
async fn a_timeout_restores_aux_good_too() {
    require_bwrap!();
    let env = Env::fake();
    env.run(env.job(8, env.manifest(&[("main.tex", &main_tex(&[]))])))
        .await;
    let before = fs::read_to_string(env.src(8).join("output.aux")).unwrap();
    let mut req = env.job(
        8,
        env.manifest(&[("main.tex", &main_tex(&["outcome=timeout"]))]),
    );
    req.limits.timeout_ms = 500;
    let r = env.run(req).await;
    assert_eq!(r.status, JobStatus::Timeout);
    assert_eq!(r.reason, None);
    assert_eq!(
        fs::read_to_string(env.src(8).join("output.aux")).unwrap(),
        before
    );
}

/// A file that becomes a folder of the same name (and back), and directories the sandbox leaves
/// where a removed input or a stale output was, do not wedge the warm directory (review: the
/// "gone" step used to fail with EISDIR on every later job until the cache was cleared).
#[tokio::test]
async fn files_and_folders_can_trade_places() {
    require_bwrap!();
    let env = Env::fake();
    let main = main_tex(&[]);
    let run = |files: &[(&str, &str)]| env.run(env.job(11, env.manifest(files)));
    let r = run(&[("main.tex", &main), ("figures", "a file")]).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    for _ in 0..2 {
        let r = run(&[("main.tex", &main), ("figures/a.txt", "a")]).await;
        assert_eq!(r.status, JobStatus::Finished, "{r:?}");
        assert!(r.has_pdf);
    }
    assert_eq!(
        fs::read_to_string(env.src(11).join("figures/a.txt")).unwrap(),
        "a"
    );
    let r = run(&[("main.tex", &main), ("figures", "a file again")]).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert_eq!(
        fs::read_to_string(env.src(11).join("figures")).unwrap(),
        "a file again"
    );

    // Leftover directories in the way of a removed input and of output.pdf.
    let src = env.src(11);
    fs::remove_file(src.join("figures")).unwrap();
    fs::create_dir_all(src.join("figures/junk")).unwrap();
    fs::remove_file(src.join("output.pdf")).unwrap();
    fs::create_dir_all(src.join("output.pdf/x")).unwrap();
    let r = run(&[("main.tex", &main)]).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    assert!(r.has_pdf, "{}", r.stdout_tail);
    assert!(!src.join("figures").exists());
}
