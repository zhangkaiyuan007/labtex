//! Warm project directories (ARCH §6.7): incremental sync from the blob store, the `aux-good`
//! snapshot, the hard-linked copy a format dump works on, and LRU eviction.
//!
//! Layout under `workRoot`:
//!
//! ```text
//! projects/<pid>/src/          bound read-write at /work in the sandbox; only touched through fsx::Dir
//! projects/<pid>/aux-good/     aux files of the last successful run (worker-only)
//! projects/<pid>/state.json    ProjectState (worker-only)
//! fmtbuild/<uuid>/             a dump's hard-linked copy of the sources (§6.11)
//! ```

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::engine::texlive::eps_converted_name;
use crate::fsx::{self, Dir, Probe};
use crate::paths;
use crate::protocol::{Compiler, ManifestEntry};
use crate::util::{now_ms, random_hex};

/// `AUX_PATTERNS` of §6.7: files TeX regenerates, kept across runs for incremental compiles and
/// restored from `aux-good/` after a failed or interrupted run.
pub const AUX_SUFFIXES: &[&str] = &[
    ".aux",
    ".bbl",
    ".blg",
    ".toc",
    ".lof",
    ".lot",
    ".out",
    ".nav",
    ".snm",
    ".vrb",
    ".bcf",
    ".run.xml",
    ".idx",
    ".ind",
    ".ilg",
    ".glo",
    ".gls",
    ".glg",
    ".ist",
    ".acn",
    ".acr",
    ".alg",
    ".loa",
    ".lol",
    ".thm",
    ".fls",
    ".fdb_latexmk",
    ".mmz",
    ".xdv",
];
/// How deep the aux walk goes (§6.7: "递归 3 层").
pub const AUX_DEPTH: usize = 3;
/// Outputs removed before every run so a fatal error cannot pass an old PDF off as new (§6.7);
/// `output.aux`, `output.bbl` and `output.mmz` stay for incremental runs and memoize.
pub const STALE_OUTPUTS: &[&str] = &["pdf", "log", "synctex.gz", "blg"];

pub fn is_aux(name: &str) -> bool {
    AUX_SUFFIXES
        .iter()
        .any(|s| name.ends_with(s) && name.len() > s.len())
}

fn is_memo_dir(name: &str) -> bool {
    name.ends_with(".memo.dir")
}

/// `state.json`. `files` is §6.7's `st.files`; `stamps` (WP5 addition) records the size and mtime the
/// worker left each source file with, so a file the sandbox modified in place is rewritten even though
/// its hash in `files` still matches; `eps_failed` (WP5 addition) remembers EPS files whose
/// conversion failed, by content hash, so a broken figure is not converted again on every job.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectState {
    pub engine_impl: String,
    pub compiler: Option<Compiler>,
    pub main_path: String,
    pub memoize: bool,
    /// True from the end of `prepare` until `after`: still true on load means the worker died
    /// mid-job, so the aux files cannot be trusted (cold start).
    pub killed: bool,
    pub files: BTreeMap<String, String>,
    #[serde(default)]
    pub stamps: BTreeMap<String, (u64, i128)>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub eps_failed: BTreeMap<String, String>,
    pub last_used: u64,
}

/// One project's warm directory.
#[derive(Debug, Clone)]
pub struct Project {
    pub id: u64,
    pub dir: PathBuf,
}

impl Project {
    pub fn new(work_root: &Path, id: u64) -> Project {
        Project {
            id,
            dir: projects_dir(work_root).join(id.to_string()),
        }
    }

    pub fn src_path(&self) -> PathBuf {
        self.dir.join("src")
    }

    fn aux_good_path(&self) -> PathBuf {
        self.dir.join("aux-good")
    }

    fn state_path(&self) -> PathBuf {
        self.dir.join("state.json")
    }

    /// `None` when missing or unreadable (both mean "cold").
    pub fn load_state(&self) -> Option<ProjectState> {
        serde_json::from_slice(&fs::read(self.state_path()).ok()?).ok()
    }

    /// Writes `state.json` atomically (temporary file, then rename).
    pub fn save_state(&self, st: &ProjectState) -> io::Result<()> {
        let tmp = self.dir.join(format!("state.json.tmp-{}", random_hex(4)));
        fs::write(&tmp, serde_json::to_vec(st)?)?;
        fs::rename(&tmp, self.state_path())
    }

    pub fn src(&self) -> io::Result<Dir> {
        Dir::create(&self.src_path())
    }
}

pub fn projects_dir(work_root: &Path) -> PathBuf {
    work_root.join("projects")
}

pub fn fmtbuild_dir(work_root: &Path) -> PathBuf {
    work_root.join("fmtbuild")
}

/// What `prepare` needs from the job.
#[derive(Debug, Clone)]
pub struct PrepareInput<'a> {
    pub engine_impl: &'a str,
    pub compiler: Compiler,
    pub main_path: &'a str,
    pub memoize: bool,
    pub manifest: &'a [ManifestEntry],
    pub blobs_dir: &'a Path,
    /// Queue `.eps` files for pre-conversion (texlive with shell escape off).
    pub convert_eps: bool,
    /// File names (in the main directory) removed before the run besides `output.*`; tectonic names
    /// its outputs after the main file.
    pub extra_stale: &'a [String],
}

#[derive(Debug)]
pub struct Prepared {
    pub cold: bool,
    pub files_written: u32,
    /// `.eps` files to pre-convert, project-relative (see [`eps_queue`]).
    pub eps: Vec<String>,
    pub state: ProjectState,
    pub src: Dir,
}

#[derive(Debug)]
pub enum PrepareError {
    /// A manifest blob is not in the blob store (`reason: 'blob_missing'`).
    BlobMissing(String),
    Io(io::Error),
}

impl From<io::Error> for PrepareError {
    fn from(e: io::Error) -> Self {
        PrepareError::Io(e)
    }
}

/// `blobsDir/<h0h1>/<h2h3>/<hash>` (§6.6).
pub fn blob_path(blobs_dir: &Path, hash: &str) -> PathBuf {
    blobs_dir.join(&hash[..2]).join(&hash[2..4]).join(hash)
}

/// Aux files below `src` (3 levels, not inside `*.memo.dir/`), excluding the project's own files.
fn aux_files(src: &Dir, keep: &dyn Fn(&str) -> bool) -> io::Result<Vec<fsx::WalkedFile>> {
    Ok(src
        .walk_files(AUX_DEPTH, &is_memo_dir)?
        .into_iter()
        .filter(|f| {
            let base = f.rel.rsplit('/').next().unwrap_or(&f.rel);
            is_aux(base) && !keep(&f.rel)
        })
        .collect())
}

/// `prepare(job)` of §6.7 (paths are already validated). The caller holds the project lock.
pub fn prepare(project: &Project, input: &PrepareInput<'_>) -> Result<Prepared, PrepareError> {
    fs::create_dir_all(&project.dir)?;
    let src = project.src()?;
    fs::create_dir_all(project.aux_good_path())?;
    let old = project.load_state();
    let cold = match &old {
        None => true,
        Some(st) => {
            st.engine_impl != input.engine_impl
                || st.compiler != Some(input.compiler)
                || st.main_path != input.main_path
                || st.memoize != input.memoize
                || st.killed
        }
    };
    let manifest_paths: HashSet<&str> = input.manifest.iter().map(|m| m.path.as_str()).collect();
    if cold && old.is_some() {
        // Keep the sources (no need to copy them again); drop everything TeX generated.
        for f in aux_files(&src, &|p| manifest_paths.contains(p))? {
            src.remove_file(&f.rel)?;
        }
        for f in src.walk_files(AUX_DEPTH, &is_memo_dir)? {
            let base = f.rel.rsplit('/').next().unwrap_or(&f.rel);
            if base.starts_with("output.") && !manifest_paths.contains(f.rel.as_str()) {
                src.remove_file(&f.rel)?;
            }
        }
        fsx::remove_tree(&project.aux_good_path())?;
        fs::create_dir_all(project.aux_good_path())?;
    }
    let mut st = old.unwrap_or_default();
    if cold {
        st.killed = false;
    }

    // Which files need writing; refuse the job before touching anything if a blob is missing.
    let mut todo: Vec<&ManifestEntry> = Vec::new();
    for m in input.manifest {
        let path = m.path.as_str();
        let current = src.stat(path)?;
        let up_to_date = st.files.get(path).map(String::as_str) == Some(m.hash.as_str())
            && current
                .is_some_and(|c| c.is_file() && st.stamps.get(path) == Some(&(c.size, c.mtime_ns)));
        if !up_to_date {
            todo.push(m);
        }
    }
    for m in &todo {
        if !blob_path(input.blobs_dir, &m.hash).is_file() {
            return Err(PrepareError::BlobMissing(format!(
                "blob {} for {} is missing",
                m.hash.as_str(),
                m.path.as_str()
            )));
        }
    }

    // From here on the directory changes: mark it so a crash leads to a cold start.
    st.killed = true;
    st.engine_impl = input.engine_impl.to_owned();
    st.compiler = Some(input.compiler);
    st.main_path = input.main_path.to_owned();
    st.memoize = input.memoize;
    project.save_state(&st)?;

    let mut files_written = 0u32;
    for m in todo {
        let path = m.path.as_str();
        let mut blob = match fs::File::open(blob_path(input.blobs_dir, &m.hash)) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                project.save_state(&st)?;
                return Err(PrepareError::BlobMissing(format!(
                    "blob {} for {path} disappeared",
                    m.hash.as_str()
                )));
            }
            Err(e) => return Err(e.into()),
        };
        let written = src.write_file(path, &mut blob)?;
        st.files.insert(path.to_owned(), m.hash.as_str().to_owned());
        st.stamps
            .insert(path.to_owned(), (written.size, written.mtime_ns));
        files_written += 1;
    }
    // Inputs that left the manifest: delete them and the directories they leave empty. A path that is
    // now a directory of the manifest (the file `figures` gave way to `figures/a.png`) was already
    // turned into one by the writes above; anything else is removed whatever it is now, since the
    // sandbox may have left a directory there.
    let manifest_dirs: HashSet<&str> = input
        .manifest
        .iter()
        .flat_map(|m| ancestors(m.path.as_str()))
        .collect();
    let gone: Vec<String> = st
        .files
        .keys()
        .filter(|p| !manifest_paths.contains(p.as_str()))
        .cloned()
        .collect();
    for p in gone {
        if paths::validate(&p).is_ok() && !manifest_dirs.contains(p.as_str()) {
            src.remove_all(&p)?;
            src.remove_empty_parents(&p);
        }
        st.files.remove(&p);
        st.stamps.remove(&p);
    }
    // Old results must not pass for new ones.
    remove_stale_outputs(
        &src,
        paths::main_dir(input.main_path),
        input.extra_stale,
        &|p| manifest_paths.contains(p),
    )?;
    let eps = if input.convert_eps {
        eps_queue(&src, &mut st, input.manifest, &manifest_paths)?
    } else {
        Vec::new()
    };
    project.save_state(&st)?;
    Ok(Prepared {
        cold,
        files_written,
        eps,
        state: st,
        src,
    })
}

/// `a/b/c` → `a/b`, `a`.
fn ancestors(path: &str) -> impl Iterator<Item = &str> {
    path.match_indices('/').map(move |(i, _)| &path[..i])
}

/// §6.7's `epsQueue`, derived from the directory rather than from what this `prepare` wrote: every
/// `.eps` of the manifest whose `<stem>-eps-converted-to.pdf` is missing or older than it. So a
/// conversion that never finished — the job was cancelled or preempted while converting, timed out,
/// or the worker died — is retried by the next job instead of leaving the figure out until the file
/// changes. Skipped: files whose conversion failed for this exact content (`eps_failed`, forgotten
/// once the file changes or leaves), and those whose converted name is itself a project file.
pub fn eps_queue(
    src: &Dir,
    st: &mut ProjectState,
    manifest: &[ManifestEntry],
    in_manifest: &HashSet<&str>,
) -> io::Result<Vec<String>> {
    st.eps_failed.retain(|p, h| st.files.get(p) == Some(h));
    let mut queue = Vec::new();
    for m in manifest {
        let path = m.path.as_str();
        if !path.ends_with(".eps") || st.eps_failed.contains_key(path) {
            continue;
        }
        let converted = paths::join(
            paths::main_dir(path),
            &eps_converted_name(paths::main_base(path)),
        );
        if in_manifest.contains(converted.as_str()) {
            continue;
        }
        let Some(eps) = src.stat(path)? else {
            continue;
        };
        let up_to_date = src
            .stat(&converted)?
            .is_some_and(|pdf| pdf.is_file() && pdf.mtime_ns >= eps.mtime_ns);
        if !up_to_date {
            queue.push(path.to_owned());
        }
    }
    Ok(queue)
}

/// Whether `rel` is a project file the run left exactly as `prepare` wrote it (same size and mtime).
/// tectonic names its outputs after the main file, and those names are not reserved (§3.4 only
/// reserves `output.*`): a project may hold a `main.pdf` figure next to `main.tex`. If the run did not
/// overwrite it, it is an input, not this run's PDF.
pub fn is_untouched_input(src: &Dir, st: &ProjectState, rel: &str) -> bool {
    match (st.stamps.get(rel), src.stat(rel)) {
        (Some(&(size, mtime_ns)), Ok(Some(cur))) => {
            cur.is_file() && cur.size == size && cur.mtime_ns == mtime_ns
        }
        _ => false,
    }
}

/// Removes `<mainDir>/output.{pdf,log,synctex.gz,blg}` and `extra` names (tectonic's `<stem>.*`)
/// unless they are project files, so a run that dies early cannot pass old results off as new.
/// Whatever is there goes, a directory the sandbox left under one of these names included.
pub fn remove_stale_outputs(
    src: &Dir,
    main_dir: &str,
    extra: &[String],
    is_input: &dyn Fn(&str) -> bool,
) -> io::Result<()> {
    let names = STALE_OUTPUTS
        .iter()
        .map(|ext| format!("output.{ext}"))
        .chain(extra.iter().cloned());
    for name in names {
        let rel = paths::join(main_dir, &name);
        if !is_input(&rel) {
            src.remove_all(&rel)?;
        }
    }
    Ok(())
}

/// Puts the `aux-good/` snapshot back: the aux files of `src` are deleted, then the snapshot is
/// copied in (the failure half of §6.7 `after`, also used before a format fallback rerun).
pub fn restore_aux(project: &Project, st: &ProjectState) -> io::Result<()> {
    let src = project.src()?;
    let in_manifest = |p: &str| st.files.contains_key(p);
    for f in aux_files(&src, &in_manifest)? {
        src.remove_file(&f.rel)?;
    }
    let good = project.aux_good_path();
    if let Ok(good_dir) = Dir::open(&good) {
        for f in good_dir.walk_files(AUX_DEPTH, &is_memo_dir)? {
            if paths::validate(&f.rel).is_err() || in_manifest(&f.rel) {
                continue;
            }
            let mut file = fs::File::open(good.join(&f.rel))?;
            src.write_file(&f.rel, &mut file)?;
        }
    }
    Ok(())
}

/// `after(job, status)` of §6.7, minus the memoize extraction (done by the caller, which has the
/// sandbox): on success snapshot the aux files into `aux-good/`; otherwise put the snapshot back.
/// Only regular, single-link files are snapshotted (a symlink is never followed). Returns notes for
/// `stdoutTail` (skipped multi-link files).
pub fn after(project: &Project, st: &mut ProjectState, finished: bool) -> io::Result<Vec<String>> {
    let mut notes = Vec::new();
    if finished {
        let src = project.src()?;
        let in_manifest = |p: &str| st.files.contains_key(p);
        let good = project.aux_good_path();
        fsx::remove_tree(&good)?;
        fs::create_dir_all(&good)?;
        for f in aux_files(&src, &in_manifest)? {
            match src.probe(&f.rel)? {
                Probe::File(mut file, stat) if stat.nlink == 1 => {
                    let dst = good.join(&f.rel);
                    if let Some(parent) = dst.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    let mut out = fs::File::create(dst)?;
                    io::copy(&mut file, &mut out)?;
                }
                Probe::File(..) => notes.push(format!(
                    "labtex: not keeping {} (a file with several links)",
                    f.rel
                )),
                _ => {}
            }
        }
    } else {
        restore_aux(project, st)?;
    }
    st.killed = false;
    st.last_used = now_ms();
    project.save_state(st)?;
    Ok(notes)
}

/// Hard-links the project's source files (those in `state.json`, nothing generated) into `dst`, the
/// `cp -al` step of a dump (§6.11 step 1). The caller holds the project lock. `None` when the project
/// has no warm directory.
pub fn link_sources(project: &Project, dst: &Path) -> io::Result<Option<ProjectState>> {
    let Some(st) = project.load_state() else {
        return Ok(None);
    };
    let src = match Dir::open(&project.src_path()) {
        Ok(d) => d,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let dst_dir = Dir::create(dst)?;
    for path in st.files.keys() {
        if paths::validate(path).is_ok() {
            src.link_regular(path, &dst_dir, path)?;
        }
    }
    Ok(Some(st))
}

/// Number of extern PDFs memoize has extracted: `*.pdf` directly inside `*.memo.dir/` directories of
/// the main directory.
pub fn count_memo_externs(src: &Dir, main_dir: &str) -> usize {
    let Ok(Some(dir)) = src.try_open_dir(main_dir) else {
        return 0;
    };
    let Ok(entries) = dir.entries() else { return 0 };
    entries
        .iter()
        .filter(|e| e.kind == fsx::Kind::Dir)
        .filter_map(|e| e.name.to_str().filter(|n| is_memo_dir(n)))
        .map(|n| {
            dir.try_open_dir(n)
                .ok()
                .flatten()
                .and_then(|d| d.entries().ok())
                .map(|es| {
                    es.iter()
                        .filter(|e| {
                            e.kind == fsx::Kind::File
                                && e.name.to_str().is_some_and(|s| s.ends_with(".pdf"))
                        })
                        .count()
                })
                .unwrap_or(0)
        })
        .sum()
}

/// Eviction policy inputs (§6.7 "淘汰").
#[derive(Debug, Clone, Copy)]
pub struct EvictPolicy {
    pub max_warm_projects: u32,
    /// Evict while the file system holding workRoot is fuller than this (0.8).
    pub max_usage: f64,
    pub max_idle_ms: u64,
}

/// LRU eviction after a job (§6.7 "淘汰"): idle projects go, least recently used first, while the
/// work file system is fuller than `max_usage`, while there are more than `max_warm_projects`, and
/// whenever one has been idle for over a day. `try_remove(id)` deletes a project directory if it is
/// not in use and says whether it did; `usage()` reports the current fill ratio. Returns the evicted
/// project ids.
pub fn evict(
    work_root: &Path,
    policy: &EvictPolicy,
    try_remove: &mut dyn FnMut(u64) -> bool,
    usage: &dyn Fn() -> f64,
    now: u64,
) -> Vec<u64> {
    let Ok(rd) = fs::read_dir(projects_dir(work_root)) else {
        return Vec::new();
    };
    let mut all: Vec<(u64, u64)> = rd
        .filter_map(Result::ok)
        .filter_map(|e| e.file_name().to_str()?.parse::<u64>().ok())
        .map(|id| {
            let last = Project::new(work_root, id)
                .load_state()
                .map_or(0, |s| s.last_used);
            (id, last)
        })
        .collect();
    let mut count = all.len();
    all.sort_by_key(|&(_, last)| last);
    let mut evicted = Vec::new();
    for (id, last) in all {
        let too_many = count > policy.max_warm_projects as usize;
        let idle = now.saturating_sub(last) > policy.max_idle_ms;
        if !(too_many || idle || usage() > policy.max_usage) {
            continue;
        }
        if try_remove(id) {
            evicted.push(id);
            count -= 1;
        }
    }
    evicted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aux_patterns() {
        for yes in [
            "output.aux",
            "a.run.xml",
            "x.fdb_latexmk",
            "output.mmz",
            "c.glo",
        ] {
            assert!(is_aux(yes), "{yes}");
        }
        for no in [
            "main.tex",
            "output.pdf",
            ".aux",
            "aux",
            "refs.bib",
            "output.log",
        ] {
            assert!(!is_aux(no), "{no}");
        }
    }

    #[test]
    fn untouched_inputs_are_recognised_by_their_stamp() {
        let t = tempfile::tempdir().unwrap();
        let src = Dir::open(t.path()).unwrap();
        let written = src.write_bytes("main.pdf", b"figure").unwrap();
        let mut st = ProjectState::default();
        st.files.insert("main.pdf".into(), "h".into());
        st.stamps
            .insert("main.pdf".into(), (written.size, written.mtime_ns));
        assert!(is_untouched_input(&src, &st, "main.pdf"));
        // Not a project file, or rewritten by the run: an output.
        assert!(!is_untouched_input(&src, &st, "main.log"));
        src.write_bytes("main.pdf", b"%PDF-1.5 new").unwrap();
        assert!(!is_untouched_input(&src, &st, "main.pdf"));
    }

    fn entry(path: &str, hash: &str) -> ManifestEntry {
        ManifestEntry {
            path: crate::protocol::NonEmptyString::try_from(path).unwrap(),
            hash: crate::protocol::Sha256Hex::try_from(hash.repeat(64)).unwrap(),
            size: 1,
        }
    }

    fn set_mtime(dir: &Path, rel: &str, secs: u64) {
        let f = fs::File::options().write(true).open(dir.join(rel)).unwrap();
        f.set_modified(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(secs))
            .unwrap();
    }

    #[test]
    fn eps_queue_retries_whatever_has_no_fresh_conversion() {
        let t = tempfile::tempdir().unwrap();
        let src = Dir::open(t.path()).unwrap();
        for f in [
            "figs/a.eps",
            "figs/b.eps",
            "c.eps",
            "d.eps",
            "e.eps",
            "main.tex",
        ] {
            src.write_bytes(f, b"x").unwrap();
            set_mtime(t.path(), f, 1000);
        }
        // a: converted after it was written; b: conversion older than the file; c: never converted
        // (say the job converting it was cancelled); d: failed for this content; e: the project ships
        // e-eps-converted-to.pdf itself.
        src.write_bytes("figs/a-eps-converted-to.pdf", b"%PDF")
            .unwrap();
        set_mtime(t.path(), "figs/a-eps-converted-to.pdf", 2000);
        src.write_bytes("figs/b-eps-converted-to.pdf", b"%PDF")
            .unwrap();
        set_mtime(t.path(), "figs/b-eps-converted-to.pdf", 500);
        src.write_bytes("e-eps-converted-to.pdf", b"%PDF").unwrap();
        let manifest: Vec<ManifestEntry> = [
            "figs/a.eps",
            "figs/b.eps",
            "c.eps",
            "d.eps",
            "e.eps",
            "e-eps-converted-to.pdf",
            "main.tex",
        ]
        .iter()
        .map(|p| entry(p, "a"))
        .collect();
        let mut st = ProjectState::default();
        for m in &manifest {
            st.files
                .insert(m.path.as_str().into(), m.hash.as_str().into());
        }
        st.eps_failed.insert("d.eps".into(), "a".repeat(64));
        st.eps_failed.insert("gone.eps".into(), "a".repeat(64));
        let names: HashSet<&str> = manifest.iter().map(|m| m.path.as_str()).collect();
        let q = eps_queue(&src, &mut st, &manifest, &names).unwrap();
        assert_eq!(q, ["figs/b.eps", "c.eps"]);
        // Failures of files that left the manifest are forgotten; d's stays until d changes.
        assert_eq!(st.eps_failed.keys().collect::<Vec<_>>(), ["d.eps"]);
        st.files.insert("d.eps".into(), "b".repeat(64));
        let q = eps_queue(&src, &mut st, &manifest, &names).unwrap();
        assert_eq!(q, ["figs/b.eps", "c.eps", "d.eps"]);
        assert!(st.eps_failed.is_empty());
    }

    #[test]
    fn a_file_that_became_a_directory_and_a_leftover_directory_are_handled() {
        let t = tempfile::tempdir().unwrap();
        let project = Project::new(t.path(), 1);
        let blobs = t.path().join("blobs");
        let put = |bytes: &[u8]| {
            let hash = crate::util::sha256_hex(bytes);
            let p = blob_path(&blobs, &hash);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, bytes).unwrap();
            ManifestEntry {
                path: crate::protocol::NonEmptyString::try_from("x").unwrap(),
                hash: crate::protocol::Sha256Hex::try_from(hash).unwrap(),
                size: bytes.len() as u64,
            }
        };
        let at = |path: &str, bytes: &[u8]| ManifestEntry {
            path: crate::protocol::NonEmptyString::try_from(path).unwrap(),
            ..put(bytes)
        };
        let prep = |manifest: &[ManifestEntry]| {
            prepare(
                &project,
                &PrepareInput {
                    engine_impl: "fake-1",
                    compiler: Compiler::Pdflatex,
                    main_path: "main.tex",
                    memoize: false,
                    manifest,
                    blobs_dir: &blobs,
                    convert_eps: false,
                    extra_stale: &[],
                },
            )
        };
        let main = at("main.tex", b"main");
        prep(&[
            main.clone(),
            at("figures", b"a file"),
            at("notes.txt", b"n"),
        ])
        .unwrap();
        // The sandbox leaves directories where a removed input and an output were.
        let src = project.src_path();
        fs::remove_file(src.join("notes.txt")).unwrap();
        fs::create_dir_all(src.join("notes.txt/junk")).unwrap();
        fs::create_dir_all(src.join("output.pdf/x")).unwrap();
        // `figures` is now a folder.
        let m2 = [main, at("figures/a.txt", b"a")];
        for _ in 0..2 {
            let p = prep(&m2).unwrap();
            assert_eq!(
                p.state.files.keys().collect::<Vec<_>>(),
                ["figures/a.txt", "main.tex"]
            );
        }
        assert_eq!(fs::read(src.join("figures/a.txt")).unwrap(), b"a");
        assert!(!src.join("notes.txt").exists());
        assert!(!src.join("output.pdf").exists());
    }

    #[test]
    fn evict_is_lru_and_spares_busy_projects() {
        let root = tempfile::tempdir().unwrap();
        for (id, last) in [(1u64, 100u64), (2, 300), (3, 200)] {
            let p = Project::new(root.path(), id);
            fs::create_dir_all(&p.dir).unwrap();
            p.save_state(&ProjectState {
                last_used: last,
                ..Default::default()
            })
            .unwrap();
        }
        let policy = EvictPolicy {
            max_warm_projects: 1,
            max_usage: 1.0,
            max_idle_ms: u64::MAX,
        };
        let mut remove =
            |id: u64| id != 1 && fsx::remove_tree(&Project::new(root.path(), id).dir).is_ok();
        let evicted = evict(root.path(), &policy, &mut remove, &|| 0.0, 1000);
        assert_eq!(evicted, [3, 2]);
        assert!(Project::new(root.path(), 1).dir.exists());
    }

    #[test]
    fn evict_drops_projects_idle_for_a_day() {
        let root = tempfile::tempdir().unwrap();
        let p = Project::new(root.path(), 7);
        fs::create_dir_all(&p.dir).unwrap();
        p.save_state(&ProjectState {
            last_used: 0,
            ..Default::default()
        })
        .unwrap();
        let policy = EvictPolicy {
            max_warm_projects: 64,
            max_usage: 0.8,
            max_idle_ms: 24 * 3600 * 1000,
        };
        let mut remove = |id: u64| fsx::remove_tree(&Project::new(root.path(), id).dir).is_ok();
        assert!(evict(root.path(), &policy, &mut remove, &|| 0.1, 1000).is_empty());
        let later = 25 * 3600 * 1000;
        assert_eq!(
            evict(root.path(), &policy, &mut remove, &|| 0.1, later),
            [7]
        );
    }
}
