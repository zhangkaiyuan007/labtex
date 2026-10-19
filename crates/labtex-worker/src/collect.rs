//! Collecting a job's artifacts into `buildsDir/<outDir>` (ARCH §6.12 step 1) and the quick log scan
//! reported as `JobResult.scan` (the authoritative parse is core's `log.json`).
//!
//! Only regular files with a single link, opened without following symlinks, are copied (§6.7):
//! a TeX run can leave `output.pdf -> /etc/passwd` behind, and the worker must not copy the target.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use crate::fsx::{Dir, Kind, Probe};
use crate::paths;
use crate::protocol::Artifact;

/// Order in which artifacts are listed and copied (the PDF first).
pub const ARTIFACTS: [Artifact; 6] = [
    Artifact::Pdf,
    Artifact::Log,
    Artifact::Synctex,
    Artifact::Blg,
    Artifact::Aux,
    Artifact::Bbl,
];

/// The scan reads at most this much of the log.
const SCAN_LIMIT: u64 = 64 * 1024 * 1024;

static FILE_LINE_ERROR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\./|/)?[^\s:]+\.[A-Za-z0-9]+:\d+: ").expect("valid regex"));
static WARNING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:LaTeX(?: Font)?|Package \S+|Class \S+) Warning:|^pdfTeX warning")
        .expect("valid regex")
});

/// Source file name in the main directory for each artifact: `output.*`, or tectonic's
/// `<stem>.*` which is renamed on the way out.
pub fn source_names(stem: &str) -> Vec<(Artifact, String)> {
    ARTIFACTS
        .iter()
        .map(|&a| {
            let ext = a
                .file_name()
                .strip_prefix("output.")
                .expect("output.* name");
            (a, format!("{stem}.{ext}"))
        })
        .collect()
}

#[derive(Debug, Default)]
pub struct Collected {
    pub artifacts: Vec<Artifact>,
    pub has_pdf: bool,
    /// The artifacts together exceed `outputMaxMb`: only the log was copied.
    pub too_large: bool,
    /// Lines for `stdoutTail` (skipped symlinks and the like).
    pub notes: Vec<String>,
}

/// Copies the artifacts from `<mainDir>` under `src` to `out_dir` (which must exist and be empty).
pub fn collect(
    src: &Dir,
    main_dir: &str,
    names: &[(Artifact, String)],
    out_dir: &Path,
    output_max_bytes: u64,
) -> io::Result<Collected> {
    let mut c = Collected::default();
    let mut found: Vec<(Artifact, File, u64)> = Vec::new();
    for (artifact, name) in names {
        let rel = paths::join(main_dir, name);
        match src.probe(&rel)? {
            Probe::Missing => {}
            Probe::File(f, st) if st.nlink == 1 => found.push((*artifact, f, st.size)),
            Probe::File(..) => c
                .notes
                .push(format!("labtex: skipped {rel}: a file with several links")),
            Probe::Other(kind) => c.notes.push(format!(
                "labtex: skipped {rel}: not a regular file ({})",
                match kind {
                    Kind::Symlink => "symlink",
                    Kind::Dir => "directory",
                    _ => "special file",
                }
            )),
        }
    }
    let total: u64 = found.iter().map(|(_, _, size)| size).sum();
    if total > output_max_bytes {
        c.too_large = true;
        found.retain(|(a, _, size)| *a == Artifact::Log && *size <= output_max_bytes);
    }
    for (artifact, mut file, _) in found {
        let mut out = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o660)
            .open(out_dir.join(artifact.file_name()))?;
        io::copy(&mut file, &mut out)?;
        c.artifacts.push(artifact);
    }
    c.has_pdf = c.artifacts.contains(&Artifact::Pdf);
    Ok(c)
}

/// Error and warning counts of a TeX log: `! …` and `file:line: …` (with `-file-line-error`) lines
/// are errors; `LaTeX/Package/Class … Warning:` lines are warnings.
pub fn scan_log(reader: impl Read) -> (u32, u32) {
    let mut errors = 0u32;
    let mut warnings = 0u32;
    let mut r = BufReader::new(reader.take(SCAN_LIMIT));
    let mut line = Vec::new();
    while r.read_until(b'\n', &mut line).unwrap_or(0) > 0 {
        let text = String::from_utf8_lossy(&line);
        if text.starts_with("! ") || FILE_LINE_ERROR.is_match(&text) {
            errors = errors.saturating_add(1);
        } else if WARNING.is_match(&text) {
            warnings = warnings.saturating_add(1);
        }
        line.clear();
    }
    (errors, warnings)
}

/// Scans `out_dir/output.log` if it was collected.
pub fn scan_collected_log(out_dir: &Path) -> (u32, u32) {
    match fs::File::open(out_dir.join("output.log")) {
        Ok(f) => scan_log(f),
        Err(_) => (0, 0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn scan_counts_errors_and_warnings() {
        let log = "This is pdfTeX\n./main.tex:12: Undefined control sequence.\nl.12 \\undefinedcommand\n! Emergency stop.\nLaTeX Warning: Citation `x' on page 1 undefined on input line 20.\nPackage hyperref Warning: Token not allowed.\nOverfull \\hbox (1.0pt too wide)\nOutput written on output.pdf (1 page, 100 bytes).\n";
        assert_eq!(scan_log(log.as_bytes()), (2, 2));
    }

    #[test]
    fn collect_copies_regular_files_and_skips_symlinks() {
        let src = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        fs::write(src.path().join("output.log"), b"log").unwrap();
        fs::write(src.path().join("output.aux"), b"aux").unwrap();
        symlink("/etc/passwd", src.path().join("output.pdf")).unwrap();
        let d = Dir::open(src.path()).unwrap();
        let c = collect(&d, "", &source_names("output"), out.path(), 1 << 20).unwrap();
        assert_eq!(c.artifacts, [Artifact::Log, Artifact::Aux]);
        assert!(!c.has_pdf);
        assert!(c.notes[0].contains("output.pdf") && c.notes[0].contains("symlink"));
        assert!(!out.path().join("output.pdf").exists());
    }

    #[test]
    fn collect_renames_tectonic_outputs_and_enforces_the_size_limit() {
        let src = tempfile::tempdir().unwrap();
        fs::create_dir(src.path().join("paper")).unwrap();
        fs::write(src.path().join("paper/main.pdf"), vec![b'x'; 2000]).unwrap();
        fs::write(src.path().join("paper/main.log"), b"log").unwrap();
        let d = Dir::open(src.path()).unwrap();
        let out = tempfile::tempdir().unwrap();
        let c = collect(&d, "paper", &source_names("main"), out.path(), 1 << 20).unwrap();
        assert_eq!(c.artifacts, [Artifact::Pdf, Artifact::Log]);
        assert!(out.path().join("output.pdf").is_file());
        let out2 = tempfile::tempdir().unwrap();
        let c = collect(&d, "paper", &source_names("main"), out2.path(), 1000).unwrap();
        assert!(c.too_large);
        assert_eq!(c.artifacts, [Artifact::Log]);
    }
}
