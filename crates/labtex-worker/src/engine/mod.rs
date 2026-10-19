//! Engines and their command lines (ARCH §6.8). Each engine module has a pure `plan()` that turns a
//! [`CompileArgs`] into the argv run inside the sandbox; the golden tests pin them. This module also
//! derives `.labtex-main.tex` (memoize injection; the xelatex `\endofdump` insertion lives in
//! `fmt.rs`).

pub mod fake;
pub mod tectonic;
pub mod texlive;

use std::sync::LazyLock;

use regex::Regex;

use crate::protocol::{Compiler, ShellEscape, Stage};
use crate::tex;

/// The derived main file, written next to the main file (§6.8). It keeps the main file's line count,
/// and core maps its name back to `mainPath` in logs and SyncTeX.
pub const DERIVED_MAIN: &str = ".labtex-main.tex";

/// The start of every memoize injection: declares memoize's `extract` and `disable` options as known
/// keys.
///
/// It works around LaTeX 2026-06-01, whose `\DeclareUnknownKeyHandler` hands the handler a literal
/// `#1` instead of the option's value (latex3/latex2e#2110, fixed in the development branch).
/// memoize takes all its options through that handler, so a bare `\usepackage[extract=no]{memoize}`
/// gave every compile five "Illegal parameter number in definition of \mmz@extraction@method" errors
/// and failed every format dump (first production host, checklist 5). A key declared with
/// `\DeclareKeys` is a known key, so `\ProcessKeyOptions[mmz]` runs it instead of the handler, and it
/// does what memoize's handler would. `\DeclareKeys` is in the format, so this also works before
/// `\documentclass`.
macro_rules! known_keys {
    () => {
        r"\DeclareKeys[mmz]{extract.code=\pgfqkeys{/mmz}{extract={#1}},disable.code=\pgfqkeys{/mmz}{disable}}"
    };
}

/// What memoize injection appends after the `\documentclass[…]{…}` command (§6.8 case 1).
///
/// `memo dir=output` fixes the memo directory at [`MEMO_DIR`]. memoize's default names it after
/// `\jobname` when the package loads, and inside a preamble format that is `preamble`.
pub const MEMOIZE_INJECTION: &str = concat!(
    known_keys!(),
    r"\usepackage[extract=no]{memoize}\mmzset{memo dir=output}"
);

/// What goes right before the main file's own `\usepackage{memoize}` (or `\RequirePackage`, which
/// may come before `\documentclass`, as memoize's manual advises for beamer): memoize's default
/// extraction (`extract=perl`) runs at load time through shell escape, which is off, and failed every
/// compile with "Extraction of externs from document "output.pdf" using method "perl" was
/// unsuccessful". The worker extracts after the job instead. An `extract=` the file gives memoize
/// itself comes later and wins.
pub const OWN_MEMOIZE_OPTIONS: &str =
    concat!(known_keys!(), r"\PassOptionsToPackage{extract=no}{memoize}");

/// [`OWN_MEMOIZE_OPTIONS`] when the TikZ cache is off for the job: the worker does not extract then,
/// so memoize must not memoize either (it would append its extern pages to every PDF).
pub const OWN_MEMOIZE_OFF: &str = concat!(
    known_keys!(),
    r"\PassOptionsToPackage{extract=no,disable}{memoize}"
);

/// The injected memoize's memo directory, next to the main file. The worker creates it before the
/// engine runs: TeX cannot create directories, and memoize's own `mkdir` goes through shell escape,
/// which is off by default, so without it the first memoized picture stopped the compile with "I
/// can't write on file `output.memo.dir/….memo'".
pub const MEMO_DIR: &str = "output.memo.dir";

/// The memo directories to create before the engine runs: [`MEMO_DIR`] for the injected memoize; for
/// a main file that loads memoize itself, also the one a preamble format leaves it with (its default
/// is named after `\jobname` at load time, which is `preamble` in a format dump).
pub fn memo_dirs(injected: bool, loads_itself: bool) -> &'static [&'static str] {
    match (injected, loads_itself) {
        (true, _) => &[MEMO_DIR],
        (false, true) => &[MEMO_DIR, "preamble.memo.dir"],
        (false, false) => &[],
    }
}

static LOADS_MEMOIZE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\bmemoize\b[^}]*\}")
        .expect("valid regex")
});
static LOADS_NOMEMOIZE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\bnomemoize\b[^}]*\}")
        .expect("valid regex")
});

/// Whether a main file's basename can be handed to an engine as it is: Unicode letters and digits
/// plus `.`, `_`, `+` and `-`, not starting with `-`.
///
/// The name ends up in places that interpret it. latexmk reads options anywhere on its command line
/// (`-pdflatex=<cmd>` would replace the engine command) and runs `%S` through `/bin/sh` inside double
/// quotes, where `$(…)` and backquotes still run; TeX reads `-…` as an option and a leading `&` as a
/// format name. §3.4 allows all of that in file names. A main file whose name is not plain is
/// compiled through [`DERIVED_MAIN`] instead, a copy written next to it (core already maps that name
/// back to `mainPath` in logs and SyncTeX), so its name never reaches an argv.
pub fn is_plain_file_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'))
}

/// A project file name as a positional argument of a helper (epstopdf): `./<name>`, so that no name
/// can be read as an option (`-x.eps`) or, once epstopdf hands the output name to Ghostscript as
/// `-sOutputFile=`, as a pipe (`|cmd`, `%pipe%cmd`). `name` is relative to the working directory.
pub fn file_arg(name: &str) -> String {
    format!("./{name}")
}

/// Inputs to an engine's command line.
#[derive(Debug, Clone, Copy)]
pub struct CompileArgs<'a> {
    pub stage: Stage,
    pub compiler: Compiler,
    pub shell_escape: ShellEscape,
    /// The file to compile, relative to the working directory: the main file's basename when it is
    /// [plain](is_plain_file_name), else [`DERIVED_MAIN`].
    pub input: &'a str,
    /// Only for fast runs; already validated.
    pub include_only: Option<&'a [String]>,
    /// Load `/fmt/preamble.fmt`.
    pub use_format: bool,
    /// Add `-r latexmkrc` (texlive full only; the site allows it and the file exists).
    pub project_latexmkrc: bool,
}

/// `\includeonly{a,b}\input{main}` when `include_only` is non-empty and the stage is fast, else the
/// input name itself. One argv element: it never passes through a shell.
pub fn tex_input(args: &CompileArgs<'_>) -> String {
    match args.include_only {
        Some(list) if !list.is_empty() && args.stage == Stage::Fast => {
            format!(
                "\\includeonly{{{}}}\\input{{{}}}",
                list.join(","),
                args.input
            )
        }
        _ => args.input.to_owned(),
    }
}

/// Where `re` first matches the main file's code (outside comments, before `\begin{document}`), as a
/// byte offset into `text`.
fn first_load(text: &str, re: &Regex) -> Option<usize> {
    let code = tex::code_only(text);
    let end = tex::begin_document_line(text)
        .map(|b| tex::line_starts(text)[b])
        .unwrap_or(code.len());
    re.find(&code[..end]).map(|m| m.start())
}

/// Whether the main file already loads memoize itself (outside comments, before `\begin{document}`).
pub fn loads_memoize(text: &str) -> bool {
    first_load(text, &LOADS_MEMOIZE).is_some()
}

fn insert_at(text: &str, at: usize, insert: &str) -> String {
    let mut out = String::with_capacity(text.len() + insert.len());
    out.push_str(&text[..at]);
    out.push_str(insert);
    out.push_str(&text[at..]);
    out
}

/// Memoize injection (§6.8 case 1), on the line it goes into, so line numbers do not move:
/// - a file loading `nomemoize` has switched memoization off itself: nothing (memoize loaded first
///   would make nomemoize fail);
/// - a file loading memoize itself ([`loads_memoize`]; memoize then counts as not injected):
///   [`OWN_MEMOIZE_OPTIONS`], or [`OWN_MEMOIZE_OFF`] when `on` is false, right before that load;
/// - otherwise, when `on`: [`MEMOIZE_INJECTION`] right after the `\documentclass[…]{…}` command, so a
///   trailing comment on that line cannot swallow it. `None` when `\documentclass` cannot be found.
pub fn inject_memoize(text: &str, on: bool) -> Option<String> {
    if first_load(text, &LOADS_NOMEMOIZE).is_some() {
        return None;
    }
    if let Some(at) = first_load(text, &LOADS_MEMOIZE) {
        let insert = if on {
            OWN_MEMOIZE_OPTIONS
        } else {
            OWN_MEMOIZE_OFF
        };
        return Some(insert_at(text, at, insert));
    }
    if !on {
        return None;
    }
    let class = tex::find_documentclass(text)?;
    Some(insert_at(text, class.end_offset, MEMOIZE_INJECTION))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memoize_is_injected_on_the_documentclass_line() {
        let t = include_str!("../../../../fixtures/tex/memoize-tikz/main.tex");
        let d = inject_memoize(t, true).unwrap();
        assert_eq!(d.lines().count(), t.lines().count());
        assert_eq!(
            d.lines().next().unwrap(),
            format!("\\documentclass{{article}}{MEMOIZE_INJECTION}")
        );
        assert!(loads_memoize(&d));
        assert_eq!(inject_memoize(t, false), None, "the TikZ cache is off");
    }

    #[test]
    fn injection_survives_a_trailing_comment_and_multiline_options() {
        let t = "\\documentclass[a4paper,\n  11pt]{article} % paper\n\\begin{document}\n";
        let d = inject_memoize(t, true).unwrap();
        assert_eq!(
            d.lines().nth(1).unwrap(),
            format!("  11pt]{{article}}{MEMOIZE_INJECTION} % paper")
        );
        assert_eq!(d.lines().count(), t.lines().count());
    }

    #[test]
    fn a_file_loading_memoize_itself_gets_the_options_right_before_the_load() {
        let t =
            "\\documentclass{article}\n\\usepackage[extract=perl]{memoize}\n\\begin{document}\n";
        assert!(loads_memoize(t));
        let d = inject_memoize(t, true).unwrap();
        assert_eq!(d.lines().count(), t.lines().count());
        assert_eq!(
            d.lines().nth(1).unwrap(),
            format!("{OWN_MEMOIZE_OPTIONS}\\usepackage[extract=perl]{{memoize}}")
        );
        let t = "\\documentclass{article}\n\\usepackage{tikz}\\RequirePackage{tikz,memoize}\n\\begin{document}\n";
        assert_eq!(
            inject_memoize(t, true).unwrap().lines().nth(1).unwrap(),
            format!("\\usepackage{{tikz}}{OWN_MEMOIZE_OPTIONS}\\RequirePackage{{tikz,memoize}}")
        );
        // Before \documentclass, as memoize's manual advises for beamer.
        let t = "\\RequirePackage{memoize}\n\\documentclass{beamer}\n\\begin{document}\n";
        assert_eq!(
            inject_memoize(t, true).unwrap().lines().next().unwrap(),
            format!("{OWN_MEMOIZE_OPTIONS}\\RequirePackage{{memoize}}")
        );
        // The TikZ cache off: memoize must not memoize, since nothing extracts.
        assert_eq!(
            inject_memoize(t, false).unwrap().lines().next().unwrap(),
            format!("{OWN_MEMOIZE_OFF}\\RequirePackage{{memoize}}")
        );
        // Commented out, or only after \begin{document}: memoize itself is injected.
        let t = "\\documentclass{article}\n%\\usepackage{memoize}\n\\begin{document}\n\\usepackage{memoize}\n";
        assert!(!loads_memoize(t));
        assert!(inject_memoize(t, true).unwrap().contains(MEMOIZE_INJECTION));
        assert_eq!(inject_memoize("no class here\n", true), None);
    }

    #[test]
    fn a_file_loading_nomemoize_is_left_alone() {
        let t = "\\documentclass{article}\n\\usepackage{nomemoize}\n\\begin{document}\n";
        assert!(!loads_memoize(t));
        assert_eq!(inject_memoize(t, true), None);
        assert_eq!(inject_memoize(t, false), None);
    }

    #[test]
    fn plain_file_names() {
        for ok in [
            "main.tex",
            "paper_v2.tex",
            "论文.tex",
            "a+b-c.tex",
            ".x.tex",
            "main",
        ] {
            assert!(is_plain_file_name(ok), "{ok}");
        }
        for bad in [
            "",
            "-pdflatex=touch pwned;#.tex",
            "-shell-escape",
            "a$(touch x).tex",
            "b`touch x`.tex",
            "c\"d.tex",
            "my paper.tex",
            "&pdflatex.tex",
            "%x.tex",
            "|x.tex",
        ] {
            assert!(!is_plain_file_name(bad), "{bad:?}");
        }
        assert_eq!(file_arg("-x.eps"), "./-x.eps");
    }

    #[test]
    fn includeonly_input_is_one_argument() {
        let list = vec!["ch1".to_owned(), "ch2".to_owned()];
        let mut a = CompileArgs {
            stage: Stage::Fast,
            compiler: Compiler::Pdflatex,
            shell_escape: ShellEscape::Off,
            input: "main.tex",
            include_only: Some(&list),
            use_format: false,
            project_latexmkrc: false,
        };
        assert_eq!(tex_input(&a), "\\includeonly{ch1,ch2}\\input{main.tex}");
        a.stage = Stage::Full;
        assert_eq!(tex_input(&a), "main.tex");
    }
}
