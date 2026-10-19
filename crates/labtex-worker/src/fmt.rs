//! Preamble format cache (ARCH §6.11), worker side: where the preamble ends, the cache key, finding a
//! valid candidate, writing a dump's result, deciding on a silent fallback, and garbage collection.
//! The dump itself runs through the job machinery (`job.rs`).
//!
//! Layout: `cacheRoot/fmt/<engineImpl>/<baseKey>-[p<projectId>-]<sha256(deps.json)[..8]>/` holding
//! `preamble.fmt`, `status.json` (`{"status":"ok"|"failed","at":ms,"ms":…}`), `deps.json` (`{path: hash}`
//! of the project files the dump read, main file excluded) and, for failures, `dump.log` (last 4 KiB).
//!
//! **Scope** (WP5 refinement of §6.11 "键里没有 projectId"). `deps.json` comes from the dump's
//! `preamble.fls`, which the dumping TeX process can rewrite (`\openout` of that name is allowed in its
//! working directory), so a project file can drop itself from the list. Within one project that is
//! harmless: its writers can change its preamble anyway. Across projects it is not: a candidate with
//! too few deps would be loaded by another project with the same preamble text. So a candidate is
//! [`Scope::Shared`] (no `p<id>` in its name) only when the dump's copy held no project file outside
//! the main file and the recorded deps — then whatever else it says, the format can only depend on
//! files every user of it has with the same hashes. Otherwise it is [`Scope::Project`], seen only by
//! the project that dumped it. Failures are always per project, so no project can switch off another
//! one's format.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::SystemTime;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::protocol::{Compiler, FormatHint};
use crate::tex;
use crate::util::{now_ms, random_hex, sha256_hex};

/// What a dump inserts in front of the first font line for xelatex (§6.8, §6.11). `\csname` makes it
/// harmless (`\relax`) when no format is loaded.
pub const ENDOFDUMP: &str = r"\csname endofdump\endcsname";
/// A failed dump is not retried for this long (negative cache).
pub const FAILED_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// Candidates looked at per lookup, newest first.
const MAX_CANDIDATES: usize = 4;

static FONT_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^\s*\\(?:(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:fontspec|unicode-math|xeCJK|ctex|polyglossia|mathspec|fontsetup)\b[^}]*\}",
        r"|setmainfont|setsansfont|setmonofont|newfontfamily|newfontface|setmathfont|setCJK\w*font|defaultfontfeatures|xeCJKsetup|ctexset)",
    ))
    .expect("valid regex")
});
static FONT_CLASS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(ctex(art|rep|book|beamer)|ltj\w*|jlreq|bxjs\w*)$").expect("valid regex")
});
static USER_ENDOFDUMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\\endofdump(?:[^A-Za-z@]|$)|\\csname\s*endofdump\s*\\endcsname")
        .expect("valid regex")
});

/// The preamble split of a main file (§6.11 `split`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Split {
    /// lualatex: luaotfload's state cannot be dumped.
    Unsupported(FormatHint),
    /// `no_begin_document` or `class_loads_fonts`.
    Disabled(FormatHint),
    Dumpable(Dumpable),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dumpable {
    /// 0-based line where the dumped part ends: lines `[0, m)` are in the format.
    pub m: usize,
    /// The exact bytes of lines `[0, m)`.
    pub dumpable: String,
    /// xelatex only: the whole text with [`ENDOFDUMP`] inserted at the start of line `m`.
    pub transformed: Option<String>,
}

/// `split(mainText, compiler)` of §6.11. `text` is the main file after the memoize injection, if any.
pub fn split(text: &str, compiler: Compiler) -> Split {
    if compiler == Compiler::Lualatex {
        return Split::Unsupported(FormatHint::Lualatex);
    }
    let Some(b) = tex::begin_document_line(text) else {
        return Split::Disabled(FormatHint::NoBeginDocument);
    };
    let class = tex::find_documentclass(text);
    if let Some(c) = &class
        && FONT_CLASS.is_match(&c.name)
    {
        return Split::Disabled(FormatHint::ClassLoadsFonts);
    }
    let starts = tex::line_starts(text);
    let code = tex::code_only(text);
    let code_line = |i: usize| -> &str {
        let end = starts.get(i + 1).map_or(code.len(), |e| e - 1);
        &code[starts[i]..end.max(starts[i])]
    };
    let dumpable_until = |m: usize| text[..starts[m]].to_owned();
    // The user's own \endofdump before \begin{document} wins.
    if let Some(m) = (0..b).find(|&i| USER_ENDOFDUMP.is_match(code_line(i))) {
        return Split::Dumpable(Dumpable {
            m,
            dumpable: dumpable_until(m),
            transformed: None,
        });
    }
    if compiler == Compiler::Pdflatex {
        return Split::Dumpable(Dumpable {
            m: b,
            dumpable: dumpable_until(b),
            transformed: None,
        });
    }
    // xelatex: stop before the first font line; fonts loaded by fontspec cannot be dumped.
    let k = (0..b)
        .find(|&i| FONT_LINE.is_match(code_line(i)))
        .unwrap_or(b);
    if let Some(c) = &class
        && k <= c.line
    {
        return Split::Disabled(FormatHint::ClassLoadsFonts);
    }
    let mut transformed = String::with_capacity(text.len() + ENDOFDUMP.len());
    transformed.push_str(&text[..starts[k]]);
    transformed.push_str(ENDOFDUMP);
    transformed.push_str(&text[starts[k]..]);
    Split::Dumpable(Dumpable {
        m: k,
        dumpable: dumpable_until(k),
        transformed: Some(transformed),
    })
}

/// Where the format a file was dumped with ends, as mylatexformat sees it: the user's `\endofdump`
/// (or the inserted `\csname endofdump\endcsname`) if one comes first, else `\begin{document}`.
/// Used by the fake engine, which does not know the compiler.
pub fn dump_region(text: &str) -> Option<usize> {
    let b = tex::begin_document_line(text)?;
    let starts = tex::line_starts(text);
    let code = tex::code_only(text);
    (0..b)
        .find(|&i| {
            let end = starts.get(i + 1).map_or(code.len(), |e| e - 1);
            USER_ENDOFDUMP.is_match(&code[starts[i]..end.max(starts[i])])
        })
        .or(Some(b))
}

/// `baseKey = sha256("fmt-v1\0" ‖ engineImpl ‖ "\0" ‖ compiler ‖ "\0" ‖ dumpable)`.
pub fn base_key(engine_impl: &str, compiler: Compiler, dumpable: &str) -> String {
    let name = match compiler {
        Compiler::Pdflatex => "pdflatex",
        Compiler::Xelatex => "xelatex",
        Compiler::Lualatex => "lualatex",
    };
    let mut buf = Vec::with_capacity(dumpable.len() + 64);
    buf.extend_from_slice(b"fmt-v1\0");
    buf.extend_from_slice(engine_impl.as_bytes());
    buf.push(0);
    buf.extend_from_slice(name.as_bytes());
    buf.push(0);
    buf.extend_from_slice(dumpable.as_bytes());
    sha256_hex(&buf)
}

/// `status.json` of a candidate.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Status {
    pub status: String,
    pub at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ms: Option<u64>,
}

/// Who may use a candidate (see the module documentation).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    Shared,
    Project(u64),
}

impl Scope {
    /// The scope of a candidate directory name `<baseKey>-[p<id>-]<deps8>`.
    pub fn of_dir_name(base_key: &str, name: &str) -> Option<Scope> {
        let rest = name.strip_prefix(base_key)?.strip_prefix('-')?;
        match rest.strip_prefix('p').and_then(|r| r.split_once('-')) {
            Some((id, _)) => id.parse().ok().map(Scope::Project),
            None => Some(Scope::Shared),
        }
    }

    fn dir_name(self, base_key: &str, deps8: &str) -> String {
        match self {
            Scope::Shared => format!("{base_key}-{deps8}"),
            Scope::Project(id) => format!("{base_key}-p{id}-{deps8}"),
        }
    }
}

/// The scope a successful dump earns: shared only when every project file in its copy (`copied`,
/// the main file aside) is among the recorded `deps`.
pub fn dump_scope<'a>(
    project: u64,
    copied: impl IntoIterator<Item = &'a String>,
    main_path: &str,
    deps: &BTreeMap<String, String>,
) -> Scope {
    let all_recorded = copied
        .into_iter()
        .all(|p| p == main_path || deps.contains_key(p));
    if all_recorded {
        Scope::Shared
    } else {
        Scope::Project(project)
    }
}

/// The outcome of a lookup (§6.11 "查找").
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Lookup {
    /// Use this candidate directory.
    Used(PathBuf),
    /// A matching dump failed less than 24 h ago.
    Failed,
    /// Nothing valid: core should schedule a dump with this baseKey.
    Missing,
}

/// `cacheRoot/fmt/<engineImpl>`.
pub fn engine_dir(cache_root: &Path, engine_impl: &str) -> PathBuf {
    cache_root.join("fmt").join(engine_impl)
}

fn mtime(p: &Path) -> SystemTime {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .unwrap_or(SystemTime::UNIX_EPOCH)
}

/// The candidate directories for `base_key` that `project` may use: its own first, then shared ones,
/// each newest first and at most 4. Its own come first so that a failure it recorded against a shared
/// candidate (see [`mark_failed`]) is seen before that candidate, however recently others used it.
pub fn candidates(engine_dir: &Path, base_key: &str, project: u64) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(engine_dir) else {
        return Vec::new();
    };
    let mut own: Vec<(SystemTime, PathBuf)> = Vec::new();
    let mut shared: Vec<(SystemTime, PathBuf)> = Vec::new();
    for e in rd.filter_map(Result::ok) {
        let Some(name) = e.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let list = match Scope::of_dir_name(base_key, &name) {
            Some(Scope::Shared) => &mut shared,
            Some(Scope::Project(id)) if id == project => &mut own,
            _ => continue,
        };
        list.push((mtime(&e.path()), e.path()));
    }
    let newest = |mut v: Vec<(SystemTime, PathBuf)>| {
        v.sort_by_key(|d| std::cmp::Reverse(d.0));
        v.into_iter().take(MAX_CANDIDATES).map(|(_, p)| p)
    };
    newest(own).chain(newest(shared)).collect()
}

fn read_json<T: for<'de> Deserialize<'de>>(p: &Path) -> Option<T> {
    serde_json::from_slice(&fs::read(p).ok()?).ok()
}

/// Finds a usable format for `base_key` given the job's project and manifest (`path → hash`). A
/// candidate is valid when every file in its `deps.json` has the same hash in the manifest.
pub fn lookup(
    engine_dir: &Path,
    base_key: &str,
    project: u64,
    manifest: &BTreeMap<String, String>,
    now: u64,
) -> Lookup {
    for dir in candidates(engine_dir, base_key, project) {
        let Some(deps) = read_json::<BTreeMap<String, String>>(&dir.join("deps.json")) else {
            continue;
        };
        if !deps.iter().all(|(p, h)| manifest.get(p) == Some(h)) {
            continue;
        }
        let Some(status) = read_json::<Status>(&dir.join("status.json")) else {
            continue;
        };
        match status.status.as_str() {
            "ok" if dir.join("preamble.fmt").is_file() => {
                // Touch it: the cache is evicted least-recently-used first.
                if let Ok(f) = fs::File::open(&dir) {
                    let _ = f.set_modified(SystemTime::now());
                }
                return Lookup::Used(dir);
            }
            "failed" if now.saturating_sub(status.at) < FAILED_TTL_MS => return Lookup::Failed,
            _ => {}
        }
    }
    Lookup::Missing
}

/// Records that the candidate `dir` failed `project` (after a fallback, §6.11 "静默回退"). The
/// project's own candidate is marked failed in place. A shared one stays as it is for everyone else:
/// the project gets a failed candidate of its own with the same deps, which its lookups see first.
pub fn mark_failed(engine_dir: &Path, base_key: &str, dir: &Path, project: u64) -> io::Result<()> {
    let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if Scope::of_dir_name(base_key, name) == Some(Scope::Project(project)) {
        let s = Status {
            status: "failed".into(),
            at: now_ms(),
            ms: None,
        };
        return write_atomic(&dir.join("status.json"), &serde_json::to_vec(&s)?);
    }
    let deps: BTreeMap<String, String> = read_json(&dir.join("deps.json")).unwrap_or_default();
    store_candidate(
        engine_dir,
        base_key,
        &deps,
        Scope::Project(project),
        DumpOutcome::Failed {
            log_tail: "the format did not work in a compile of this project; it fell back",
        },
    )
    .map(|_| ())
}

/// What a run with a format says about the format (§6.11 "静默回退", refined by WP5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormatVerdict {
    /// It worked: keep the result.
    Fine,
    /// The log blames the format (a format-file error, or an error in the dumped part of the main
    /// file): rerun without it and record the failure.
    Bad,
    /// No PDF and nothing pointing at the format, which a fatal error in the body explains just as
    /// well: rerun without it, and record the failure only if that run does give a PDF.
    Suspect,
}

/// Judges a run that used a format, from whether it left a PDF and its log.
pub fn judge_format_run(has_pdf: bool, log: &str, main_base: &str, m: usize) -> FormatVerdict {
    if log_shows_bad_format(log) || log_has_preamble_error(log, main_base, m) {
        FormatVerdict::Bad
    } else if !has_pdf {
        FormatVerdict::Suspect
    } else {
        FormatVerdict::Fine
    }
}

/// Whether the format is to blame once the rerun without it is done (`rerun_has_pdf`).
pub fn blame_format(verdict: FormatVerdict, rerun_has_pdf: bool) -> bool {
    match verdict {
        FormatVerdict::Fine => false,
        FormatVerdict::Bad => true,
        FormatVerdict::Suspect => rerun_has_pdf,
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", random_hex(4)));
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)
}

/// What a finished dump leaves in the cache.
pub enum DumpOutcome<'a> {
    Ok { fmt: &'a mut dyn io::Read, ms: u64 },
    Failed { log_tail: &'a str },
}

/// Writes a candidate directory `<baseKey>-[p<id>-]<deps8>` atomically (temporary directory, then
/// rename over any older candidate with the same name). Returns its path.
pub fn store_candidate(
    engine_dir: &Path,
    base_key: &str,
    deps: &BTreeMap<String, String>,
    scope: Scope,
    outcome: DumpOutcome<'_>,
) -> io::Result<PathBuf> {
    fs::create_dir_all(engine_dir)?;
    let deps_json = serde_json::to_vec(deps)?;
    let name = scope.dir_name(base_key, &sha256_hex(&deps_json)[..8]);
    let tmp = engine_dir.join(format!(".tmp-{}", random_hex(8)));
    fs::create_dir(&tmp)?;
    let result = (|| {
        fs::write(tmp.join("deps.json"), &deps_json)?;
        let status = match outcome {
            DumpOutcome::Ok { fmt, ms } => {
                let mut out = fs::File::create(tmp.join("preamble.fmt"))?;
                io::copy(fmt, &mut out)?;
                Status {
                    status: "ok".into(),
                    at: now_ms(),
                    ms: Some(ms),
                }
            }
            DumpOutcome::Failed { log_tail } => {
                fs::write(tmp.join("dump.log"), log_tail)?;
                Status {
                    status: "failed".into(),
                    at: now_ms(),
                    ms: None,
                }
            }
        };
        fs::write(tmp.join("status.json"), serde_json::to_vec(&status)?)?;
        let dst = engine_dir.join(&name);
        if dst.exists() {
            fs::remove_dir_all(&dst)?;
        }
        fs::rename(&tmp, &dst)?;
        Ok(dst)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&tmp);
    }
    result
}

/// The project files a dump read, from its `-recorder` output (`preamble.fls`): `INPUT` lines under
/// `/work/`, relative ones resolved against the `PWD` line. Files not in `known` (the hot directory's
/// source list) are generated or system files and are ignored, as are the main file and
/// `.labtex-main.tex`. Returns `path → hash`.
pub fn deps_from_fls(
    fls: &str,
    known: &BTreeMap<String, String>,
    main_path: &str,
) -> BTreeMap<String, String> {
    let mut pwd = String::from("/work");
    let mut deps = BTreeMap::new();
    for line in fls.lines() {
        if let Some(p) = line.strip_prefix("PWD ") {
            pwd = p.trim_end().to_owned();
            continue;
        }
        let Some(raw) = line.strip_prefix("INPUT ") else {
            continue;
        };
        let raw = raw.trim_end();
        let abs = if raw.starts_with('/') {
            raw.to_owned()
        } else {
            format!("{pwd}/{raw}")
        };
        let Some(rel) = normalize_under_work(&abs) else {
            continue;
        };
        if rel == main_path || rel.ends_with(".labtex-main.tex") {
            continue;
        }
        if let Some(h) = known.get(&rel) {
            deps.insert(rel, h.clone());
        }
    }
    deps
}

/// `/work/a/./b/../c` → `a/c`; `None` outside `/work`.
fn normalize_under_work(abs: &str) -> Option<String> {
    let rest = abs.strip_prefix("/work/")?;
    let mut parts: Vec<&str> = Vec::new();
    for seg in rest.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// Log lines that mean the format itself was the problem (§6.11 "静默回退").
pub fn log_shows_bad_format(log: &str) -> bool {
    log.contains("Fatal format file error")
        || log.contains("I can't find the format file")
        || log.contains("was written by")
}

/// Whether the log has an error in the main file within the dumped part (lines 1..=m, 1-based): such
/// an error comes from the preamble, which the format replaced, so the format is suspect.
pub fn log_has_preamble_error(log: &str, main_base: &str, m: usize) -> bool {
    for line in log.lines() {
        let Some((file, rest)) = line.split_once(':') else {
            continue;
        };
        let file = file.trim_start_matches("./");
        if file != main_base && file != ".labtex-main.tex" {
            continue;
        }
        let Some((num, _)) = rest.split_once(':') else {
            continue;
        };
        if let Ok(n) = num.parse::<usize>()
            && n >= 1
            && n <= m
        {
            return true;
        }
    }
    false
}

/// Cache GC (§6.11 "其他规则"): directories of other engine versions are deleted; then, while the
/// current engine's cache is larger than `max_mb`, the least recently used candidates go.
pub fn gc(cache_root: &Path, engine_impl: &str, max_mb: u64) -> io::Result<()> {
    let root = cache_root.join("fmt");
    let Ok(rd) = fs::read_dir(&root) else {
        return Ok(());
    };
    for e in rd.filter_map(Result::ok) {
        if e.file_name() != engine_impl {
            fs::remove_dir_all(e.path())?;
        }
    }
    let dir = root.join(engine_impl);
    let Ok(rd) = fs::read_dir(&dir) else {
        return Ok(());
    };
    let mut entries: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
    let mut total = 0u64;
    for e in rd.filter_map(Result::ok) {
        let p = e.path();
        let name = e.file_name();
        // Leftover temporary directories of interrupted dumps.
        if name.to_str().is_some_and(|n| n.starts_with(".tmp-")) {
            if mtime(&p).elapsed().is_ok_and(|d| d.as_secs() > 3600) {
                let _ = fs::remove_dir_all(&p);
            }
            continue;
        }
        let size = dir_size(&p);
        total += size;
        entries.push((mtime(&p), size, p));
    }
    entries.sort_by_key(|e| e.0);
    let limit = max_mb.saturating_mul(1024 * 1024);
    for (_, size, p) in entries {
        if total <= limit {
            break;
        }
        fs::remove_dir_all(&p)?;
        total -= size;
    }
    Ok(())
}

fn dir_size(p: &Path) -> u64 {
    fs::read_dir(p)
        .map(|rd| {
            rd.filter_map(Result::ok)
                .filter_map(|e| e.metadata().ok())
                .filter(|m| m.is_file())
                .map(|m| m.len())
                .sum()
        })
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dumpable(s: Split) -> Dumpable {
        match s {
            Split::Dumpable(d) => d,
            other => panic!("expected dumpable, got {other:?}"),
        }
    }

    const PDF: &str =
        "\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\nx\n\\end{document}\n";

    #[test]
    fn pdflatex_dumps_up_to_begin_document_without_changes() {
        let d = dumpable(split(PDF, Compiler::Pdflatex));
        assert_eq!(d.m, 2);
        assert_eq!(
            d.dumpable,
            "\\documentclass{article}\n\\usepackage{amsmath}\n"
        );
        assert_eq!(d.transformed, None);
    }

    #[test]
    fn xelatex_inserts_endofdump_before_the_first_font_line_keeping_line_count() {
        let t = "\\documentclass{article}\n\\usepackage{amsmath}\n\\usepackage{fontspec}\n\\setmainfont{TeX Gyre Termes}\n\\begin{document}\nx\n\\end{document}\n";
        let d = dumpable(split(t, Compiler::Xelatex));
        assert_eq!(d.m, 2);
        assert_eq!(
            d.dumpable,
            "\\documentclass{article}\n\\usepackage{amsmath}\n"
        );
        let tr = d.transformed.unwrap();
        assert_eq!(tr.lines().count(), t.lines().count());
        assert_eq!(
            tr.lines().nth(2).unwrap(),
            "\\csname endofdump\\endcsname\\usepackage{fontspec}"
        );
    }

    #[test]
    fn zh_ctex_fixture_dumps_everything_before_the_ctex_line() {
        let t = include_str!("../../../fixtures/tex/zh-ctex/main.tex");
        let d = dumpable(split(t, Compiler::Xelatex));
        assert_eq!(d.m, 3);
        assert!(!d.dumpable.contains("ctex"));
        assert!(d.dumpable.ends_with("\\usepackage{graphicx}\n"));
        let tr = d.transformed.unwrap();
        assert_eq!(tr.lines().count(), t.lines().count());
        assert!(tr.lines().nth(3).unwrap().starts_with(ENDOFDUMP));
    }

    #[test]
    fn font_loading_classes_are_disabled() {
        let t = "\\documentclass{ctexart}\n\\begin{document}\nx\n\\end{document}\n";
        assert_eq!(
            split(t, Compiler::Pdflatex),
            Split::Disabled(FormatHint::ClassLoadsFonts)
        );
        let t = "\\documentclass[a4paper]{ltjsarticle}\n\\begin{document}\n";
        assert_eq!(
            split(t, Compiler::Xelatex),
            Split::Disabled(FormatHint::ClassLoadsFonts)
        );
        // A font line on the \documentclass line itself.
        let t = "\\RequirePackage{fontspec}\\documentclass{article}\n\\begin{document}\n";
        assert_eq!(
            split(t, Compiler::Xelatex),
            Split::Disabled(FormatHint::ClassLoadsFonts)
        );
    }

    #[test]
    fn user_endofdump_is_respected() {
        let t = "\\documentclass{article}\n\\usepackage{a}\n\\endofdump\n\\usepackage{fontspec}\n\\begin{document}\n";
        for c in [Compiler::Pdflatex, Compiler::Xelatex] {
            let d = dumpable(split(t, c));
            assert_eq!(d.m, 2);
            assert_eq!(d.transformed, None);
        }
        // \endofdumpx is a different command; a commented one does not count.
        let t = "\\documentclass{article}\n%\\endofdump\n\\endofdumpx\n\\begin{document}\n";
        assert_eq!(dumpable(split(t, Compiler::Pdflatex)).m, 3);
    }

    #[test]
    fn lualatex_and_missing_begin_document() {
        assert_eq!(
            split(PDF, Compiler::Lualatex),
            Split::Unsupported(FormatHint::Lualatex)
        );
        assert_eq!(
            split("\\documentclass{article}\n", Compiler::Pdflatex),
            Split::Disabled(FormatHint::NoBeginDocument)
        );
    }

    #[test]
    fn base_key_depends_on_engine_compiler_and_text() {
        let a = base_key("texlive-2026", Compiler::Pdflatex, "x");
        assert_eq!(a.len(), 64);
        assert_ne!(a, base_key("texlive-2027", Compiler::Pdflatex, "x"));
        assert_ne!(a, base_key("texlive-2026", Compiler::Xelatex, "x"));
        assert_ne!(a, base_key("texlive-2026", Compiler::Pdflatex, "y"));
        assert_eq!(
            a,
            sha256_hex(b"fmt-v1\0texlive-2026\0pdflatex\0x"),
            "the key layout is part of the cache contract"
        );
    }

    #[test]
    fn deps_come_from_fls_input_lines_under_work() {
        let known: BTreeMap<String, String> = [
            ("paper/main.tex", "m"),
            ("paper/macros.sty", "h1"),
            ("shared/defs.tex", "h2"),
        ]
        .into_iter()
        .map(|(a, b)| (a.to_owned(), b.to_owned()))
        .collect();
        let fls = "PWD /work/paper\nINPUT /usr/local/texlive/2026/texmf.cnf\nINPUT ./main.tex\nINPUT ./.labtex-main.tex\nINPUT ./macros.sty\nINPUT /work/paper/../shared/defs.tex\nINPUT ./output.aux\nOUTPUT preamble.fmt\n";
        let deps = deps_from_fls(fls, &known, "paper/main.tex");
        assert_eq!(deps.len(), 2);
        assert_eq!(deps["paper/macros.sty"], "h1");
        assert_eq!(deps["shared/defs.tex"], "h2");
    }

    #[test]
    fn fallback_triggers() {
        assert!(log_shows_bad_format(
            "---! /fmt/preamble.fmt was written by pdftex"
        ));
        assert!(log_shows_bad_format("Fatal format file error; I'm stymied"));
        assert!(!log_shows_bad_format("Output written on output.pdf"));
        let log = "./main.tex:2: Undefined control sequence.\n";
        assert!(log_has_preamble_error(log, "main.tex", 2));
        assert!(!log_has_preamble_error(log, "main.tex", 1));
        assert!(!log_has_preamble_error(log, "other.tex", 5));
        assert!(log_has_preamble_error(
            "./.labtex-main.tex:1: x\n",
            "main.tex",
            3
        ));
    }

    #[test]
    fn lookup_store_and_negative_cache() {
        let root = tempfile::tempdir().unwrap();
        let dir = engine_dir(root.path(), "fake-1");
        let key = "k".repeat(64);
        let manifest: BTreeMap<String, String> =
            [("macros.sty".to_owned(), "h1".to_owned())].into();
        assert_eq!(lookup(&dir, &key, 1, &manifest, now_ms()), Lookup::Missing);

        let deps = manifest.clone();
        let mut fmt: &[u8] = b"fake-fmt x";
        let stored = store_candidate(
            &dir,
            &key,
            &deps,
            Scope::Project(1),
            DumpOutcome::Ok {
                fmt: &mut fmt,
                ms: 5,
            },
        )
        .unwrap();
        assert_eq!(
            lookup(&dir, &key, 1, &manifest, now_ms()),
            Lookup::Used(stored.clone())
        );
        // Another project does not see it.
        assert_eq!(lookup(&dir, &key, 2, &manifest, now_ms()), Lookup::Missing);
        // A changed dependency invalidates the candidate.
        let changed: BTreeMap<String, String> = [("macros.sty".to_owned(), "h2".to_owned())].into();
        assert_eq!(lookup(&dir, &key, 1, &changed, now_ms()), Lookup::Missing);
        // A failure is remembered for 24 h, then the key counts as missing again.
        mark_failed(&dir, &key, &stored, 1).unwrap();
        assert_eq!(lookup(&dir, &key, 1, &manifest, now_ms()), Lookup::Failed);
        assert_eq!(
            lookup(&dir, &key, 1, &manifest, now_ms() + FAILED_TTL_MS + 1),
            Lookup::Missing
        );
    }

    #[test]
    fn scopes_of_candidate_names() {
        let k = "a".repeat(64);
        assert_eq!(
            Scope::of_dir_name(&k, &format!("{k}-0badc0de")),
            Some(Scope::Shared)
        );
        assert_eq!(
            Scope::of_dir_name(&k, &format!("{k}-p42-0badc0de")),
            Some(Scope::Project(42))
        );
        assert_eq!(Scope::of_dir_name(&k, "other-0badc0de"), None);
        assert_eq!(
            Scope::Project(7).dir_name(&k, "12345678"),
            format!("{k}-p7-12345678")
        );
        // Shared only when the copy held nothing but the main file and recorded deps.
        let deps: BTreeMap<String, String> = [("macros.sty".to_owned(), "h".to_owned())].into();
        let files = |v: &[&str]| v.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            dump_scope(3, &files(&["main.tex", "macros.sty"]), "main.tex", &deps),
            Scope::Shared
        );
        assert_eq!(
            dump_scope(
                3,
                &files(&["main.tex", "macros.sty", "fig.png"]),
                "main.tex",
                &deps
            ),
            Scope::Project(3)
        );
    }

    #[test]
    fn a_project_failing_a_shared_candidate_only_switches_it_off_for_itself() {
        let root = tempfile::tempdir().unwrap();
        let dir = engine_dir(root.path(), "fake-1");
        let key = "s".repeat(64);
        let manifest: BTreeMap<String, String> = BTreeMap::new();
        let mut fmt: &[u8] = b"fake-fmt x";
        let shared = store_candidate(
            &dir,
            &key,
            &manifest,
            Scope::Shared,
            DumpOutcome::Ok {
                fmt: &mut fmt,
                ms: 1,
            },
        )
        .unwrap();
        assert_eq!(
            lookup(&dir, &key, 1, &manifest, now_ms()),
            Lookup::Used(shared.clone())
        );
        mark_failed(&dir, &key, &shared, 2).unwrap();
        assert_eq!(lookup(&dir, &key, 2, &manifest, now_ms()), Lookup::Failed);
        // Project 1 using the shared candidate again (which touches it) changes nothing for 2.
        assert_eq!(
            lookup(&dir, &key, 1, &manifest, now_ms()),
            Lookup::Used(shared.clone())
        );
        assert_eq!(lookup(&dir, &key, 2, &manifest, now_ms()), Lookup::Failed);
        // After the 24 h, project 2 is back on the shared candidate.
        assert_eq!(
            lookup(&dir, &key, 2, &manifest, now_ms() + FAILED_TTL_MS + 1),
            Lookup::Used(shared)
        );
    }

    #[test]
    fn a_body_error_is_not_blamed_on_the_format() {
        let ok_log = "Output written on output.pdf (1 page, 1 bytes).\n";
        assert_eq!(
            judge_format_run(true, ok_log, "main.tex", 3),
            FormatVerdict::Fine
        );
        // No PDF, an error in the body (line 9 > m = 3): only blamed if the rerun gives a PDF.
        let body = "./main.tex:9: Emergency stop.\n";
        let v = judge_format_run(false, body, "main.tex", 3);
        assert_eq!(v, FormatVerdict::Suspect);
        assert!(!blame_format(v, false));
        assert!(blame_format(v, true));
        // A format-file error, or one in the dumped lines, is the format's fault either way.
        let v = judge_format_run(
            false,
            "(Fatal format file error; I'm stymied)",
            "main.tex",
            3,
        );
        assert_eq!(v, FormatVerdict::Bad);
        assert!(blame_format(v, false));
        let v = judge_format_run(
            true,
            "./main.tex:2: Undefined control sequence.\n",
            "main.tex",
            3,
        );
        assert_eq!(v, FormatVerdict::Bad);
    }

    #[test]
    fn gc_drops_other_engines_and_old_candidates() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("fmt/texlive-2025/a-1")).unwrap();
        let dir = engine_dir(root.path(), "texlive-2026");
        for (i, name) in ["old-1", "new-1"].iter().enumerate() {
            fs::create_dir_all(dir.join(name)).unwrap();
            fs::write(dir.join(name).join("preamble.fmt"), vec![0u8; 700 * 1024]).unwrap();
            let f = fs::File::open(dir.join(name)).unwrap();
            f.set_modified(
                SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1000 + i as u64),
            )
            .unwrap();
        }
        gc(root.path(), "texlive-2026", 1).unwrap();
        assert!(!root.path().join("fmt/texlive-2025").exists());
        assert!(!dir.join("old-1").exists());
        assert!(dir.join("new-1").exists());
    }

    #[test]
    fn dump_region_matches_mylatexformat() {
        assert_eq!(dump_region(PDF), Some(2));
        let t = format!(
            "\\documentclass{{article}}\n{ENDOFDUMP}\\usepackage{{fontspec}}\n\\begin{{document}}\n"
        );
        assert_eq!(dump_region(&t), Some(1));
        assert_eq!(dump_region("x\n"), None);
    }
}
