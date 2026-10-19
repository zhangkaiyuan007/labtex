//! Checks on the paths in a request before any of them reaches the file system.
//!
//! The protocol types only guarantee non-empty strings (WP0-shared.md, "WP5"); the path rules are ARCH
//! §3.4, the same ones `packages/shared/src/paths.ts` enforces on the API side. The worker checks again
//! because it is the component that turns these strings into file system paths. Anything that fails is
//! answered with `reason: 'bad_path'`.
//!
//! Not checked here: NFC normalisation (it needs Unicode tables the worker does not carry; a non-NFC
//! name is still a safe name, core refuses it at the API).

use std::fmt;

/// Why a path was refused. The message ends up in `JobResult.error`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BadPath {
    pub path: String,
    pub why: &'static str,
}

impl fmt::Display for BadPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let shown: String = self.path.chars().take(120).collect();
        write!(f, "bad path {shown:?}: {}", self.why)
    }
}

impl std::error::Error for BadPath {}

const MAX_SEGMENT_BYTES: usize = 128;
const MAX_PATH_BYTES: usize = 512;
const MAX_DEPTH: usize = 10;

/// Unicode general category `Cf` (format characters), as code point ranges. ZWNJ and ZWJ
/// (U+200C/U+200D) are allowed: Persian, Indic scripts and emoji sequences need them (§3.4).
const FORMAT_CHARS: &[(u32, u32)] = &[
    (0x00AD, 0x00AD),
    (0x0600, 0x0605),
    (0x061C, 0x061C),
    (0x06DD, 0x06DD),
    (0x070F, 0x070F),
    (0x0890, 0x0891),
    (0x08E2, 0x08E2),
    (0x180E, 0x180E),
    (0x200B, 0x200B),
    (0x200E, 0x200F),
    (0x202A, 0x202E),
    (0x2060, 0x2064),
    (0x2066, 0x206F),
    (0xFEFF, 0xFEFF),
    (0xFFF9, 0xFFFB),
    (0x110BD, 0x110BD),
    (0x110CD, 0x110CD),
    (0x13430, 0x1343F),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0001, 0xE0001),
    (0xE0020, 0xE007F),
];

fn is_forbidden_char(c: char) -> bool {
    let u = c as u32;
    c.is_control()                       // Cc, including NUL, newline, DEL and C1
        || u == 0x2028 || u == 0x2029    // line / paragraph separator
        || c == '\\'
        || FORMAT_CHARS.iter().any(|&(lo, hi)| (lo..=hi).contains(&u))
}

/// §3.4: relative, `/`-separated, no empty / `.` / `..` segments, no backslash, control or invisible
/// format characters; each segment ≤ 128 bytes, the whole ≤ 512 bytes, at most 10 segments.
pub fn validate(path: &str) -> Result<(), BadPath> {
    let bad = |why| {
        Err(BadPath {
            path: path.to_owned(),
            why,
        })
    };
    if path.is_empty() {
        return bad("empty");
    }
    if path.len() > MAX_PATH_BYTES {
        return bad("longer than 512 bytes");
    }
    if path.starts_with('/') {
        return bad("absolute");
    }
    if let Some(_c) = path.chars().find(|&c| is_forbidden_char(c)) {
        return bad("contains a backslash, control or invisible format character");
    }
    let segments: Vec<&str> = path.split('/').collect();
    if segments.len() > MAX_DEPTH {
        return bad("deeper than 10 levels");
    }
    for s in &segments {
        if s.is_empty() {
            return bad("empty segment");
        }
        if *s == "." || *s == ".." {
            return bad("'.' or '..' segment");
        }
        if s.len() > MAX_SEGMENT_BYTES {
            return bad("segment longer than 128 bytes");
        }
    }
    Ok(())
}

/// `dirname(mainPath)`, or `""` for a main file at the project root.
pub fn main_dir(main_path: &str) -> &str {
    main_path.rfind('/').map_or("", |i| &main_path[..i])
}

/// `basename(mainPath)`.
pub fn main_base(main_path: &str) -> &str {
    main_path
        .rfind('/')
        .map_or(main_path, |i| &main_path[i + 1..])
}

/// `a/b` + `c` → `a/b/c`; `""` + `c` → `c`.
pub fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_owned()
    } else {
        format!("{dir}/{name}")
    }
}

/// The reserved names of §3.4, which a manifest must not contain: `<mainDir>/output.*`, any segment
/// starting with `.labtex`, and `<mainDir>/latexmkrc` unless the project latexmkrc is allowed. As in
/// `isReservedPath` (`packages/shared/src/paths.ts`), a reserved name also reserves everything below
/// it: `<mainDir>/output.d/x.tex` is refused too.
pub fn check_not_reserved(
    path: &str,
    main_dir: &str,
    allow_latexmkrc: bool,
) -> Result<(), BadPath> {
    let bad = |why| {
        Err(BadPath {
            path: path.to_owned(),
            why,
        })
    };
    if path.split('/').any(|s| s.starts_with(".labtex")) {
        return bad("segments starting with .labtex are reserved");
    }
    let below_main = if main_dir.is_empty() {
        Some(path)
    } else {
        path.strip_prefix(main_dir)
            .and_then(|r| r.strip_prefix('/'))
    };
    let Some(rest) = below_main else {
        return Ok(());
    };
    let first = rest.split('/').next().unwrap_or("");
    if first.starts_with("output.") {
        return bad("output.* next to the main file is reserved for build outputs");
    }
    if first == "latexmkrc" && !allow_latexmkrc {
        return bad("a project latexmkrc is not allowed on this site");
    }
    Ok(())
}

/// An `includeOnly` entry ends up inside `\includeonly{…}` on the command line, so on top of the path
/// rules it must not carry TeX syntax that would end or extend the argument.
pub fn validate_include_only(name: &str) -> Result<(), BadPath> {
    validate(name)?;
    if name.chars().any(|c| {
        matches!(c, '{' | '}' | '%' | ',' | '#' | '$' | '^' | '&' | '~') || c.is_whitespace()
    }) {
        return Err(BadPath {
            path: name.to_owned(),
            why: "contains a character TeX would interpret in \\includeonly",
        });
    }
    Ok(())
}

/// `outDir` must be exactly `<projectId>/<jobId>.tmp` (§6.6).
pub fn validate_out_dir(out_dir: &str, project_id: u64, job_id: &str) -> Result<(), BadPath> {
    if out_dir == format!("{project_id}/{job_id}.tmp") {
        Ok(())
    } else {
        Err(BadPath {
            path: out_dir.to_owned(),
            why: "outDir must be <projectId>/<jobId>.tmp",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_ordinary_paths() {
        for p in [
            "main.tex",
            "chapters/intro.tex",
            "图/实验 1.png",
            "a/b/c/d/e/f/g/h/i/j",
            "emoji\u{200D}x.tex",
        ] {
            assert_eq!(validate(p), Ok(()), "{p}");
        }
    }

    #[test]
    fn refuses_the_9_4_cases_and_friends() {
        for p in [
            "../x",
            "/etc/passwd",
            "a//b",
            "a/./b",
            "a/../b",
            "",
            "a/",
            "a\\b",
            "a\nb",
            "a\0b",
            "a/\u{202E}gnp.exe",
            "zero\u{200B}width",
            "\u{FEFF}bom",
            "a/b/c/d/e/f/g/h/i/j/k",
        ] {
            assert!(validate(p).is_err(), "{p:?}");
        }
        assert!(validate(&"x".repeat(129)).is_err());
        assert!(validate(&vec!["y".repeat(100); 6].join("/")).is_err()); // > 512 bytes
    }

    #[test]
    fn reserved_names_depend_on_the_main_dir() {
        assert!(check_not_reserved("output.pdf", "", false).is_err());
        assert!(check_not_reserved("paper/output.log", "paper", false).is_err());
        assert!(check_not_reserved("output.pdf", "paper", false).is_ok());
        assert!(check_not_reserved("a/.labtex-main.tex", "", false).is_err());
        assert!(check_not_reserved(".labtexrc/x", "", false).is_err());
        assert!(check_not_reserved("latexmkrc", "", false).is_err());
        assert!(check_not_reserved("latexmkrc", "", true).is_ok());
        assert!(check_not_reserved("sub/latexmkrc", "", false).is_ok());
        // Everything below a reserved name is reserved too (shared/paths.ts isReservedPath).
        assert!(check_not_reserved("output.d/x.tex", "", false).is_err());
        assert!(check_not_reserved("paper/output.pdf/x", "paper", false).is_err());
        assert!(check_not_reserved("paper/latexmkrc/x", "paper", false).is_err());
        // Only directly below the main directory; "paperx" is not inside "paper".
        assert!(check_not_reserved("paperx/output.pdf", "paper", false).is_ok());
        assert!(check_not_reserved("paper/sub/output.pdf", "paper", false).is_ok());
    }

    #[test]
    fn include_only_entries_cannot_inject_tex() {
        assert!(validate_include_only("chapters/intro").is_ok());
        for bad in ["a}\\input{/etc/passwd", "a,b", "a b", "x%", "../x"] {
            assert!(validate_include_only(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn out_dir_must_match_project_and_job() {
        assert!(validate_out_dir("12/mgqakhhc-a1b2.tmp", 12, "mgqakhhc-a1b2").is_ok());
        assert!(validate_out_dir("13/mgqakhhc-a1b2.tmp", 12, "mgqakhhc-a1b2").is_err());
        assert!(validate_out_dir("../12/mgqakhhc-a1b2.tmp", 12, "mgqakhhc-a1b2").is_err());
    }

    #[test]
    fn main_dir_and_base() {
        assert_eq!(main_dir("main.tex"), "");
        assert_eq!(main_dir("paper/main.tex"), "paper");
        assert_eq!(main_base("paper/main.tex"), "main.tex");
        assert_eq!(join("", "x"), "x");
        assert_eq!(join("a", "x"), "a/x");
    }
}
