//! ARCH §6.7 / §9.4 "符号链接": TeX runs can leave symlinks in `/work`; the worker never follows
//! them outside the sandbox (collect, aux-good, the next prepare).

mod common;

use std::fs;
use std::path::Path;

use common::{Env, main_tex};
use labtex_worker::fake_tex;
use labtex_worker::protocol::{Artifact, JobStatus};

#[tokio::test]
async fn output_symlinks_are_not_collected_and_host_tmp_is_untouched() {
    require_bwrap!();
    let env = Env::fake();
    let manifest = env.fixture("fake-symlink");
    let digest = fake_tex::digest12(manifest.iter().map(|m| (m.path.as_str(), m.hash.as_str())));
    let host_probe = Path::new("/tmp").join(format!("labtex-fake-symlinkdir-{digest}"));
    let _ = fs::remove_file(&host_probe);

    let req = env.job(1, manifest.clone());
    let r = env.run(req.clone()).await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    // output.pdf is a symlink to /etc/passwd: skipped, noted, not copied.
    assert!(!r.artifacts.contains(&Artifact::Pdf), "{:?}", r.artifacts);
    assert!(!r.has_pdf);
    assert!(
        r.stdout_tail.contains("skipped output.pdf") && r.stdout_tail.contains("symlink"),
        "{}",
        r.stdout_tail
    );
    let out = env.out(&req);
    assert!(!out.join("output.pdf").exists());
    let passwd = fs::read(Path::new("/etc/passwd")).unwrap_or_default();
    for e in fs::read_dir(&out).unwrap() {
        let bytes = fs::read(e.unwrap().path()).unwrap();
        assert_ne!(bytes, passwd, "an artifact holds /etc/passwd");
    }
    // `chapters -> /tmp` inside the sandbox is the sandbox's own /tmp.
    assert!(
        !host_probe.exists(),
        "the sandboxed write reached the host /tmp"
    );
    let src = env.src(1);
    assert!(
        fs::symlink_metadata(src.join("chapters"))
            .unwrap()
            .is_symlink()
    );

    // The next prepare writes chapters/intro.tex: the symlink is replaced by a real directory
    // (the new main file no longer asks the fake engine to recreate the link).
    let manifest2 = env.manifest(&[
        ("main.tex", &main_tex(&[])),
        ("chapters/intro.tex", "intro\n"),
    ]);
    let r = env.run(env.job(1, manifest2)).await;
    assert_eq!(r.status, JobStatus::Finished);
    let meta = fs::symlink_metadata(src.join("chapters")).unwrap();
    assert!(meta.is_dir() && !meta.is_symlink());
    assert_eq!(
        fs::read_to_string(src.join("chapters/intro.tex")).unwrap(),
        "intro\n"
    );
    assert!(
        !Path::new("/tmp/intro.tex").exists() || {
            // Someone else's file; it must at least not be ours.
            fs::read_to_string("/tmp/intro.tex").unwrap_or_default() != "intro\n"
        }
    );
}

#[tokio::test]
async fn aux_good_does_not_copy_symlinks() {
    require_bwrap!();
    let env = Env::fake();
    let main = main_tex(&["symlink=evil.aux:/etc/passwd"]);
    let r = env
        .run(env.job(2, env.manifest(&[("main.tex", &main)])))
        .await;
    assert_eq!(r.status, JobStatus::Finished, "{r:?}");
    let good = env.project_dir(2).join("aux-good");
    assert!(good.join("output.aux").is_file());
    assert!(
        !good.join("evil.aux").exists(),
        "a symlinked aux file was snapshotted"
    );
    assert!(
        fs::symlink_metadata(env.src(2).join("evil.aux"))
            .unwrap()
            .is_symlink()
    );
}

#[tokio::test]
async fn a_symlinked_source_file_is_rewritten_not_followed() {
    require_bwrap!();
    let env = Env::fake();
    let victim = env.dir.path().join("victim.txt");
    fs::write(&victim, "precious").unwrap();
    let main = main_tex(&[]);
    let req = env.job(
        3,
        env.manifest(&[("main.tex", &main), ("sub/data.tex", "data")]),
    );
    env.run(req.clone()).await;
    // Something in the sandbox replaced an input with a symlink to a host file.
    let src = env.src(3);
    fs::remove_file(src.join("sub/data.tex")).unwrap();
    std::os::unix::fs::symlink(&victim, src.join("sub/data.tex")).unwrap();
    let r = env.run(env.again(&req)).await;
    assert_eq!(r.status, JobStatus::Finished);
    assert_eq!(
        r.timings.files_written, 1,
        "the symlink is replaced by the real input"
    );
    assert_eq!(fs::read_to_string(&victim).unwrap(), "precious");
    assert!(
        !fs::symlink_metadata(src.join("sub/data.tex"))
            .unwrap()
            .is_symlink()
    );
    assert_eq!(
        fs::read_to_string(src.join("sub/data.tex")).unwrap(),
        "data"
    );
}
