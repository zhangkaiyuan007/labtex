//! The fake TeX engine (ARCH §6.15): deterministic outputs driven by `%!fake` directive lines in the
//! main file. It runs as the worker executable bound at `/opt/labtex/fake-tex` inside the same bwrap
//! sandbox as a real engine, so tests of the fake also cover the sandbox, limiter and file handling.
//!
//! ```text
//! fake-tex --stage <fast|full> [--fmt <preamble.fmt>] [--include-only a,b] <input>
//! fake-tex --ini --jobname preamble <input>
//! fake-tex --memoize-extract output
//! ```
//!
//! Inputs a real engine would get from the project or the limits come through the environment:
//! `LABTEX_FAKE_DIGEST` (digest12 of the manifest), `LABTEX_FAKE_MEMORY_MB` (for `oom`),
//! `LABTEX_FAKE_COMPILER` (named in the log banner) and, without a sandbox, `LABTEX_FAKE_WORK_DIR`
//! (what `/work/<mainDir>` would be).
//!
//! Same inputs, byte-identical outputs: no timestamps anywhere, and the gzip header has mtime 0.
//!
//! Core has an in-process twin, `packages/server/src/compile/fake-engine.ts` (WP4). The two follow the
//! same reading of §6.15 so that core's tests give the same answers with `runner: 'fake'` and
//! `runner: 'worker'`:
//! - every line holding `\section{…}` / `\section*{…}` (outside comments) opens a page; without
//!   sections there is one untitled page starting at line 1;
//! - SyncTeX has one record per line from the first section on (every line without sections); line L
//!   of the section starting at line S sits at h = 72, v = 72 + 14 × (L − S), 451 × 10 bp;
//! - `outcome=errors|failed` without an `error=` directive reports one generic error at line 1;
//! - the log, the PDF and the SyncTeX text have the same layout (the PDFs are byte-identical).

use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::ExitCode;
use std::sync::LazyLock;
use std::time::Duration;

use flate2::Compression;
use flate2::GzBuilder;
use regex::Regex;

use crate::engine::{MEMO_DIR, fake, loads_memoize};
use crate::fmt;
use crate::tex;
use crate::util::sha256_hex;

/// sp per bp: 65536 × 72.27 / 72.
const SP_PER_BP: f64 = 65781.76;
const PAGE_W: u32 = 595;
const PAGE_H: u32 = 842;
/// `engineImpl` of the fake engine.
pub const FAKE_ENGINE_IMPL: &str = "fake-1";

static SECTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\\section\*?\s*\{([^}]*)\}").expect("valid regex"));
static DEP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\\(usepackage|RequirePackage|input|include)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}")
        .expect("valid regex")
});

/// `%!fake` directives (§6.15).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Directives {
    pub delay_ms: Option<u64>,
    pub outcome: Outcome,
    /// `(line, message)`, sorted by line.
    pub errors: Vec<(usize, String)>,
    pub warnings: Vec<(usize, String)>,
    /// `fail` or `badfmt`.
    pub fmt: Option<String>,
    pub oom: bool,
    pub memoize: Option<u32>,
    pub symlink: Option<(String, String)>,
    pub symlinkdir: Option<(String, String)>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    #[default]
    Ok,
    Errors,
    Failed,
    Timeout,
    Crash,
}

impl Directives {
    pub fn parse(text: &str) -> Directives {
        let mut d = Directives::default();
        for line in text.lines() {
            let Some(rest) = line.trim_start().strip_prefix("%!fake") else {
                continue;
            };
            if !rest.starts_with(char::is_whitespace) {
                continue;
            }
            let rest = rest.trim();
            let (key, value) = rest.split_once('=').unwrap_or((rest, ""));
            let line_msg = |v: &str| {
                let (l, m) = v.split_once(':')?;
                let n = l.trim().parse::<usize>().ok().filter(|&n| n > 0)?;
                Some((n, m.to_owned()))
            };
            let pair = |v: &str| v.split_once(':').map(|(a, b)| (a.to_owned(), b.to_owned()));
            match key.trim() {
                "delay" => d.delay_ms = value.trim().parse().ok().or(d.delay_ms),
                "outcome" => {
                    d.outcome = match value.trim() {
                        "ok" => Outcome::Ok,
                        "errors" => Outcome::Errors,
                        "failed" => Outcome::Failed,
                        "timeout" => Outcome::Timeout,
                        "crash" => Outcome::Crash,
                        _ => d.outcome,
                    }
                }
                "error" => d.errors.extend(line_msg(value)),
                "warning" => d.warnings.extend(line_msg(value)),
                "fmt" if matches!(value.trim(), "fail" | "badfmt") => {
                    d.fmt = Some(value.trim().to_owned());
                }
                "oom" => d.oom = true,
                "memoize" => d.memoize = value.trim().parse().ok().or(d.memoize),
                "symlink" => d.symlink = pair(value),
                "symlinkdir" => d.symlinkdir = pair(value),
                _ => {}
            }
        }
        if matches!(d.outcome, Outcome::Errors | Outcome::Failed) && d.errors.is_empty() {
            d.errors.push((1, "LaTeX Error: fake failure.".to_owned()));
        }
        d.errors.sort_by_key(|e| e.0);
        d
    }
}

/// `digest12`: the first 12 hex digits of sha256 over `"<path>\0<hash>\n"` for every manifest entry,
/// sorted by path (§6.15). Core's fake worker computes the same value.
pub fn digest12<'a>(entries: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut v: Vec<(&str, &str)> = entries.into_iter().collect();
    v.sort();
    let mut buf = Vec::new();
    for (p, h) in v {
        buf.extend_from_slice(p.as_bytes());
        buf.push(0);
        buf.extend_from_slice(h.as_bytes());
        buf.push(b'\n');
    }
    sha256_hex(&buf)[..12].to_owned()
}

/// A page of the fake PDF: its title (from `\section{…}`) and the 1-based line it starts at.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Page {
    pub title: Option<String>,
    pub start_line: usize,
}

/// One page per line holding `\section{…}` (outside comments), or a single untitled page.
pub fn pages(text: &str) -> Vec<Page> {
    let code = tex::code_only(text);
    let pages: Vec<Page> = code
        .lines()
        .enumerate()
        .filter_map(|(i, line)| {
            let cap = SECTION.captures(line)?;
            Some(Page {
                title: Some(cap[1].trim().to_owned()),
                start_line: i + 1,
            })
        })
        .collect();
    if pages.is_empty() {
        vec![Page {
            title: None,
            start_line: 1,
        }]
    } else {
        pages
    }
}

/// Where a 1-based line sits: `(page, top v in bp)`, or `None` for lines above the first section
/// and past the end.
pub fn line_position(pages: &[Page], line: usize, line_count: usize) -> Option<(usize, f64)> {
    if line < 1 || line > line_count || line < pages[0].start_line {
        return None;
    }
    let idx = pages.iter().rposition(|p| p.start_line <= line)?;
    Some((idx + 1, 72.0 + 14.0 * (line - pages[idx].start_line) as f64))
}

fn pdf_escape(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '(' | ')' | '\\' => format!("\\{c}"),
            ' '..='~' => c.to_string(),
            _ => "?".to_owned(),
        })
        .collect()
}

/// A minimal, valid PDF: A4 pages, Helvetica 12 pt, line 1 `labtex-fake <digest12> <stage>`, line 2
/// the section title. pdf.js renders it and Playwright can find the text.
pub fn make_pdf(header: &str, pages: &[Page]) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    let mut offsets: Vec<usize> = Vec::new();
    out.extend_from_slice(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    let n = pages.len();
    // Objects: 1 catalog, 2 pages, 3 font, then per page: page object and content stream.
    let page_obj = |i: usize| 4 + 2 * i;
    let mut obj = |out: &mut Vec<u8>, body: &[u8]| {
        offsets.push(out.len());
        let num = offsets.len();
        out.extend_from_slice(format!("{num} 0 obj\n").as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    };
    obj(&mut out, b"<< /Type /Catalog /Pages 2 0 R >>");
    let kids: Vec<String> = (0..n).map(|i| format!("{} 0 R", page_obj(i))).collect();
    obj(
        &mut out,
        format!("<< /Type /Pages /Kids [{}] /Count {n} >>", kids.join(" ")).as_bytes(),
    );
    obj(
        &mut out,
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    );
    for (i, p) in pages.iter().enumerate() {
        let mut content = format!(
            "BT /F1 12 Tf 72 {} Td ({}) Tj",
            PAGE_H - 82,
            pdf_escape(header)
        );
        if let Some(t) = &p.title {
            content.push_str(&format!(" 0 -14 Td ({}) Tj", pdf_escape(t)));
        }
        content.push_str(" ET");
        obj(
            &mut out,
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {PAGE_W} {PAGE_H}] /Resources << /Font << /F1 3 0 R >> >> /Contents {} 0 R >>",
                page_obj(i) + 1
            )
            .as_bytes(),
        );
        obj(
            &mut out,
            format!(
                "<< /Length {} >>\nstream\n{content}\nendstream",
                content.len()
            )
            .as_bytes(),
        );
    }
    let xref = out.len();
    out.extend_from_slice(
        format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len() + 1).as_bytes(),
    );
    for off in &offsets {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            offsets.len() + 1
        )
        .as_bytes(),
    );
    out
}

fn sp(bp: f64) -> i64 {
    (bp * SP_PER_BP).round() as i64
}

/// The SyncTeX text (synctex(5)): per page a page-sized vbox holding one hbox per mapped line. Boxes
/// are written with their baseline (`top + height`), as TeX does, so a reader computing
/// `top = v − height` gets the §6.15 position.
pub fn synctex_text(input_path: &str, line_count: usize, pages: &[Page]) -> String {
    let mut s: Vec<String> = [
        "SyncTeX Version:1",
        &format!("Input:1:{input_path}"),
        "Output:pdf",
        "Magnification:1000",
        "Unit:1",
        "X Offset:0",
        "Y Offset:0",
        "Content:",
    ]
    .map(String::from)
    .to_vec();
    let mut records = 0usize;
    for (i, page) in pages.iter().enumerate() {
        let num = i + 1;
        s.push(format!("{{{num}"));
        s.push(format!(
            "[1,{}:0,{}:{},{},0",
            page.start_line,
            sp(f64::from(PAGE_H)),
            sp(f64::from(PAGE_W)),
            sp(f64::from(PAGE_H))
        ));
        let end = pages.get(i + 1).map_or(line_count, |p| p.start_line - 1);
        for line in page.start_line..=end {
            let Some((_, top)) = line_position(pages, line, line_count) else {
                continue;
            };
            s.push(format!(
                "(1,{line}:{},{}:{},{},0",
                sp(72.0),
                sp(top + 10.0),
                sp(451.0),
                sp(10.0)
            ));
            s.push(")".to_owned());
            records += 1;
        }
        s.push("]".to_owned());
        s.push(format!("}}{num}"));
    }
    s.push("Postamble:".to_owned());
    s.push(format!("Count:{records}"));
    s.push("Post scriptum:".to_owned());
    s.push(String::new());
    s.join("\n")
}

/// [`synctex_text`], gzipped with a fixed header (no name, mtime 0).
pub fn make_synctex(input_path: &str, line_count: usize, pages: &[Page]) -> Vec<u8> {
    let mut gz = GzBuilder::new()
        .mtime(0)
        .write(Vec::new(), Compression::new(6));
    gz.write_all(synctex_text(input_path, line_count, pages).as_bytes())
        .expect("writing to memory");
    gz.finish().expect("writing to memory")
}

/// What the log needs to know about the run.
#[derive(Debug, Clone, Copy)]
pub struct LogInfo<'a> {
    /// The file compiled, relative to the working directory (`main.tex` or `.labtex-main.tex`).
    pub input: &'a str,
    pub compiler: &'a str,
    pub stage: &'a str,
    pub used_format: bool,
    /// `(pages, bytes)` of the PDF written; `None` = no PDF.
    pub pdf: Option<(usize, usize)>,
    /// The run stopped in the middle (crash): no closing lines.
    pub truncated: bool,
}

/// The TeX-like log (§6.15): `-file-line-error` errors with their `l.N` context, LaTeX warnings, and
/// `Output written on output.pdf (N pages, B bytes).` when there is a PDF.
pub fn make_log(text: &str, d: &Directives, i: &LogInfo<'_>) -> String {
    let src: Vec<&str> = text.split('\n').map(|l| l.trim_end_matches('\r')).collect();
    let mut out: Vec<String> = vec![
        format!(
            "This is fake-tex, Version 1 ({FAKE_ENGINE_IMPL}, {}, {}){}",
            i.compiler,
            i.stage,
            if i.used_format {
                " (preloaded format=preamble)"
            } else {
                ""
            }
        ),
        " restricted \\write18 enabled.".to_owned(),
        format!("**{}", i.input),
        format!("(./{}", i.input),
        "LaTeX2e <fake>".to_owned(),
    ];
    for (line, msg) in &d.errors {
        let content: String = src
            .get(line - 1)
            .copied()
            .unwrap_or("")
            .trim()
            .chars()
            .take(60)
            .collect();
        let pad = (4 + line.to_string().len() + content.chars().count()).min(79);
        out.push(format!("./{}:{line}: {msg}", i.input));
        out.push(format!("l.{line} {content}"));
        out.push(" ".repeat(pad));
        out.push("(fake-tex) This error was requested by a %!fake error= directive.".to_owned());
        out.push(String::new());
    }
    if i.truncated {
        return out.join("\n") + "\n";
    }
    for (_, msg) in &d.warnings {
        out.push(String::new());
        out.push(format!("LaTeX Warning: {msg}"));
        out.push(String::new());
    }
    if let Some((pages, _)) = i.pdf {
        out.push(
            (1..=pages)
                .map(|k| format!("[{k}]"))
                .collect::<Vec<_>>()
                .join(" "),
        );
    }
    out.push(" )".to_owned());
    match i.pdf {
        Some((pages, bytes)) => out.push(format!(
            "Output written on output.pdf ({pages} page{}, {bytes} bytes).",
            if pages == 1 { "" } else { "s" }
        )),
        None => out.push("No pages of output.".to_owned()),
    }
    out.push("Transcript written on output.log.".to_owned());
    out.push(String::new());
    out.join("\n")
}

fn work_dir() -> String {
    std::env::var(fake::ENV_WORK_DIR).unwrap_or_else(|_| {
        std::env::current_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| "/work".to_owned())
    })
}

fn sleep_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

/// Entry point: `args` are the arguments after the program name (or after `fake-tex`).
pub fn main(args: &[String]) -> ExitCode {
    match run(args) {
        Ok(code) => ExitCode::from(code),
        Err(e) => {
            eprintln!("fake-tex: {e}");
            ExitCode::from(3)
        }
    }
}

fn run(args: &[String]) -> Result<u8, String> {
    let mut stage: Option<String> = None;
    let mut fmt_path: Option<String> = None;
    let mut include_only: Option<String> = None;
    let mut ini = false;
    let mut jobname = "output".to_owned();
    let mut extract: Option<String> = None;
    let mut input: Option<String> = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut value = |name: &str| it.next().cloned().ok_or(format!("{name} needs a value"));
        match a.as_str() {
            "--stage" => stage = Some(value("--stage")?),
            "--fmt" => fmt_path = Some(value("--fmt")?),
            "--include-only" => include_only = Some(value("--include-only")?),
            "--ini" => ini = true,
            "--jobname" => jobname = value("--jobname")?,
            "--memoize-extract" => extract = Some(value("--memoize-extract")?),
            s if s.starts_with("--") => return Err(format!("unknown option {s}")),
            s => input = Some(s.to_owned()),
        }
    }
    if let Some(job) = extract {
        return memoize_extract(&job);
    }
    let input = input.ok_or("no input file")?;
    let text = fs::read_to_string(&input).map_err(|e| format!("cannot read {input}: {e}"))?;
    let d = Directives::parse(&text);
    if ini {
        return dump(&input, &text, &d, &jobname);
    }
    let stage = stage.ok_or("--stage is required")?;
    if stage != "fast" && stage != "full" {
        return Err(format!("--stage must be fast or full, not {stage:?}"));
    }
    compile(
        &input,
        &text,
        &d,
        &stage,
        fmt_path.as_deref(),
        include_only.as_deref(),
    )
}

fn write(name: &str, bytes: &[u8]) -> Result<(), String> {
    fs::write(name, bytes).map_err(|e| format!("cannot write {name}: {e}"))
}

fn compile(
    input: &str,
    text: &str,
    d: &Directives,
    stage: &str,
    fmt_path: Option<&str>,
    include_only: Option<&str>,
) -> Result<u8, String> {
    let compiler = std::env::var(fake::ENV_COMPILER).unwrap_or_else(|_| "pdflatex".to_owned());
    let mut info = LogInfo {
        input,
        compiler: &compiler,
        stage,
        used_format: fmt_path.is_some(),
        pdf: None,
        truncated: false,
    };
    // Touch the aux first, so an interrupted run leaves it different from aux-good (§9.4).
    write("output.aux", b"\\relax\n% labtex-fake: running\n")?;
    println!("This is fake-tex, Version 1 ({FAKE_ENGINE_IMPL})");
    if let Some(list) = include_only {
        println!("fake-tex: \\includeonly{{{list}}}");
    }
    if let Some(path) = fmt_path {
        let ok = fs::read_to_string(path).is_ok_and(|s| s.starts_with("fake-fmt "));
        if !ok {
            write(
                "output.log",
                format!("This is fake-tex\n---! I can't find the format file `{path}'!\n")
                    .as_bytes(),
            )?;
            return Ok(1);
        }
        if d.fmt.as_deref() == Some("badfmt") {
            write(
                "output.log",
                b"This is fake-tex\n(Fatal format file error; I'm stymied)\nNo pages of output.\n",
            )?;
            return Ok(1);
        }
    }
    if d.oom {
        let mb: usize = std::env::var(fake::ENV_MEMORY_MB)
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(2048);
        let bytes = mb.saturating_mul(2 * 1024 * 1024);
        let mut hog: Vec<u8> = Vec::new();
        if hog.try_reserve_exact(bytes).is_err() {
            // rlimit mode: RLIMIT_AS refuses the allocation outright.
            eprintln!("fake-tex: out of memory");
            info.truncated = true;
            write("output.log", make_log(text, d, &info).as_bytes())?;
            return Ok(1);
        }
        // Touch every page so the memory is really charged (cgroup mode kills us here).
        hog.resize(bytes, 1);
        println!("fake-tex: allocated {} MB", hog.len() >> 20);
    }
    let default_delay = if stage == "full" { 150 } else { 50 };
    sleep_ms(d.delay_ms.unwrap_or(default_delay));
    match d.outcome {
        Outcome::Timeout => loop {
            sleep_ms(3_600_000);
        },
        Outcome::Crash => {
            info.truncated = true;
            write("output.log", make_log(text, d, &info).as_bytes())?;
            std::process::abort();
        }
        _ => {}
    }
    // As real TeX: memoize cannot create its memo directory (no shell escape), so a missing one
    // stops the compile at the first memo it writes.
    if d.memoize.is_some() && loads_memoize(text) && !Path::new(MEMO_DIR).is_dir() {
        write(
            "output.log",
            format!("This is fake-tex\n! I can't write on file `{MEMO_DIR}/fake.memo'.\n! Emergency stop.\nNo pages of output.\n")
                .as_bytes(),
        )?;
        return Ok(1);
    }
    let digest = std::env::var(fake::ENV_DIGEST).unwrap_or_else(|_| "000000000000".to_owned());
    let pages = pages(text);
    if d.outcome != Outcome::Failed {
        let pdf = make_pdf(&format!("labtex-fake {digest} {stage}"), &pages);
        write("output.pdf", &pdf)?;
        let input_path = format!("{}/{input}", work_dir().trim_end_matches('/'));
        write(
            "output.synctex.gz",
            &make_synctex(&input_path, text.lines().count(), &pages),
        )?;
        info.pdf = Some((pages.len(), pdf.len()));
    }
    write("output.log", make_log(text, d, &info).as_bytes())?;
    write(
        "output.aux",
        format!("\\relax\n% labtex-fake {digest} {stage}\n").as_bytes(),
    )?;
    if let Some(n) = d.memoize
        && loads_memoize(text)
    {
        // What memoize leaves for memoize-extract.pl: the externs to cut out of this PDF.
        let mut mmz = String::from("\\mmzPrefix {output.memo.dir/}\n");
        for i in 1..=n {
            mmz.push_str(&format!(
                "\\mmzNewExtern {{output.memo.dir/fake-extern-{i}.pdf}}{{1}}{{0pt}}{{0pt}}\n"
            ));
        }
        write("output.mmz", mmz.as_bytes())?;
    }
    if let Some((name, target)) = &d.symlink {
        let _ = fs::remove_file(name);
        std::os::unix::fs::symlink(target, name).map_err(|e| format!("symlink {name}: {e}"))?;
    }
    if let Some((name, target)) = &d.symlinkdir {
        let p = Path::new(name);
        if p.is_dir() && !p.is_symlink() {
            let _ = fs::remove_dir_all(p);
        } else {
            let _ = fs::remove_file(p);
        }
        std::os::unix::fs::symlink(target, name).map_err(|e| format!("symlink {name}: {e}"))?;
        // Inside the sandbox this lands in the sandbox's own /tmp, never the host's.
        let _ = fs::write(format!("{name}/labtex-fake-symlinkdir-{digest}"), b"x");
    }
    if stage == "full" {
        let rule = match compiler.as_str() {
            "xelatex" => "xelatex",
            "lualatex" => "lualatex",
            _ => "pdflatex",
        };
        println!("Run number 1 of rule '{rule}'");
        println!("Run number 2 of rule '{rule}'");
    }
    Ok(if d.errors.is_empty() { 0 } else { 1 })
}

/// `--ini`: writes `<jobname>.fmt` = `fake-fmt <sha256(dumpable)>`, a `.fls` with the project files
/// the preamble loads (`\usepackage{x}` → `x.sty`, `\input{y}` → `y` or `y.tex`, when they exist), and
/// a log.
fn dump(input: &str, text: &str, d: &Directives, jobname: &str) -> Result<u8, String> {
    sleep_ms(d.delay_ms.unwrap_or(50));
    let log_name = format!("{jobname}.log");
    let Some(m) = fmt::dump_region(text) else {
        write(&log_name, b"! LaTeX Error: Missing \\begin{document}.\n")?;
        return Ok(1);
    };
    if d.fmt.as_deref() == Some("fail") {
        write(
            &log_name,
            b"This is fake-tex (INITEX)\n! LaTeX Error: File `nonexistent.sty' not found.\n",
        )?;
        return Ok(1);
    }
    let starts = tex::line_starts(text);
    let dumpable = &text[..starts[m]];
    let code = tex::code_only(dumpable);
    let mut fls = format!("PWD {}\nINPUT ./{input}\n", work_dir());
    for cap in DEP_RE.captures_iter(&code) {
        let is_package = cap[1].ends_with("ackage");
        for name in cap[2].split(',').map(str::trim).filter(|n| !n.is_empty()) {
            let candidates = if is_package {
                vec![format!("{name}.sty")]
            } else {
                vec![name.to_owned(), format!("{name}.tex")]
            };
            if let Some(found) = candidates
                .into_iter()
                .find(|c| Path::new(c).is_file() && !Path::new(c).is_symlink())
            {
                fls.push_str(&format!("INPUT ./{found}\n"));
            }
        }
    }
    fls.push_str(&format!("OUTPUT {jobname}.fmt\nOUTPUT {jobname}.log\n"));
    write(&format!("{jobname}.fls"), fls.as_bytes())?;
    write(
        &format!("{jobname}.fmt"),
        format!("fake-fmt {}\n", sha256_hex(dumpable.as_bytes())).as_bytes(),
    )?;
    write(
        &log_name,
        format!("This is fake-tex (INITEX)\nBeginning to dump on file {jobname}.fmt\n").as_bytes(),
    )?;
    Ok(0)
}

/// `--memoize-extract <jobname>`: creates every extern `<jobname>.mmz` declares that does not exist
/// yet, as `memoize-extract.pl <jobname>` would.
fn memoize_extract(jobname: &str) -> Result<u8, String> {
    let mmz_name = format!("{jobname}.mmz");
    let Ok(mmz) = fs::read_to_string(&mmz_name) else {
        println!("fake memoize-extract: no {mmz_name}");
        return Ok(0);
    };
    let mut created = 0;
    for line in mmz.lines() {
        let Some(rest) = line.strip_prefix("\\mmzNewExtern {") else {
            continue;
        };
        let Some(path) = rest.split('}').next() else {
            continue;
        };
        let p = Path::new(path);
        if p.exists() {
            continue;
        }
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
        let pdf = make_pdf(
            "labtex-fake extern",
            &[Page {
                title: None,
                start_line: 1,
            }],
        );
        fs::write(p, pdf).map_err(|e| format!("cannot write {path}: {e}"))?;
        created += 1;
    }
    println!("fake memoize-extract: {created} extern(s) extracted");
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn directives_parse() {
        let text = include_str!("../../../fixtures/tex/error/main.tex");
        let d = Directives::parse(text);
        assert_eq!(d.outcome, Outcome::Errors);
        assert_eq!(d.errors, [(12, "Undefined control sequence.".to_owned())]);
        let d = Directives::parse(include_str!("../../../fixtures/tex/fake-symlink/main.tex"));
        assert_eq!(
            d.symlink,
            Some(("output.pdf".to_owned(), "/etc/passwd".to_owned()))
        );
        assert_eq!(
            d.symlinkdir,
            Some(("chapters".to_owned(), "/tmp".to_owned()))
        );
        let d = Directives::parse(
            "%!fake delay=800\n%!fake oom\n%!fake memoize=2\n%!fake fmt=badfmt\n%!fakex=1\n",
        );
        assert_eq!(d.delay_ms, Some(800));
        assert!(d.oom);
        assert_eq!(d.memoize, Some(2));
        assert_eq!(d.fmt.as_deref(), Some("badfmt"));
    }

    #[test]
    fn failing_outcomes_without_errors_get_a_generic_one() {
        let d = Directives::parse("%!fake outcome=failed\n");
        assert_eq!(d.errors, [(1, "LaTeX Error: fake failure.".to_owned())]);
        let d = Directives::parse("%!fake outcome=timeout\n");
        assert!(d.errors.is_empty());
        let d = Directives::parse("%!fake error=9:b\n%!fake error=3:a\n%!fake error=0:x\n");
        assert_eq!(d.errors, [(3, "a".to_owned()), (9, "b".to_owned())]);
    }

    #[test]
    fn digest12_sorts_by_path() {
        let a = digest12([("b.tex", "2"), ("a.tex", "1")]);
        let b = digest12([("a.tex", "1"), ("b.tex", "2")]);
        assert_eq!(a, b);
        assert_eq!(a, sha256_hex(b"a.tex\x001\nb.tex\x002\n")[..12]);
    }

    #[test]
    fn pages_follow_sections() {
        let text = include_str!("../../../fixtures/tex/fake-directives/main.tex");
        let p = pages(text);
        assert_eq!(p.len(), 2);
        assert_eq!(p[0].title.as_deref(), Some("A"));
        assert_eq!(p[0].start_line, 4);
        assert_eq!(p[1].start_line, 6);
        let lines = text.lines().count();
        assert_eq!(line_position(&p, 3, lines), None); // above the first section
        assert_eq!(line_position(&p, 5, lines), Some((1, 86.0)));
        assert_eq!(line_position(&p, 7, lines), Some((2, 86.0)));
        assert_eq!(line_position(&p, lines + 1, lines), None);
        let one = pages("no sections\n");
        assert_eq!(
            one,
            [Page {
                title: None,
                start_line: 1
            }]
        );
        assert_eq!(line_position(&one, 1, 1), Some((1, 72.0)));
        // Starred sections and spaces count, commented ones do not.
        assert_eq!(
            pages("\\section*{ X }\n% \\section{Y}\n")[0]
                .title
                .as_deref(),
            Some("X")
        );
        assert_eq!(pages("\\section*{ X }\n% \\section{Y}\n").len(), 1);
    }

    #[test]
    fn pdf_is_well_formed_and_deterministic() {
        let p = pages("\\section{Intro}\n\\section{Next (2)}\n");
        let a = make_pdf("labtex-fake abc fast", &p);
        assert_eq!(a, make_pdf("labtex-fake abc fast", &p));
        let s = String::from_utf8_lossy(&a);
        assert!(a.starts_with(b"%PDF-1.4"));
        assert!(s.contains("/Count 2"));
        assert!(s.contains("(Next \\(2\\)) Tj"));
        assert!(s.trim_end().ends_with("%%EOF"));
        // The xref offsets are byte offsets (line 2 is a binary comment), so check them on the bytes.
        let xref_at: usize = s
            .rsplit("startxref\n")
            .next()
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .parse()
            .unwrap();
        assert!(a[xref_at..].starts_with(b"xref"));
        let table = std::str::from_utf8(&a[xref_at..]).unwrap();
        for (i, entry) in table.lines().skip(3).take(3 + 2 * p.len()).enumerate() {
            let at: usize = entry[..10].parse().unwrap();
            assert!(
                a[at..].starts_with(format!("{} 0 obj", i + 1).as_bytes()),
                "object {}",
                i + 1
            );
        }
    }

    #[test]
    fn synctex_maps_lines_to_section_pages() {
        let text = include_str!("../../../fixtures/tex/fake-directives/main.tex");
        let p = pages(text);
        let lines = text.lines().count();
        let gz = make_synctex("/work/main.tex", lines, &p);
        assert_eq!(gz, make_synctex("/work/main.tex", lines, &p));
        let mut s = String::new();
        flate2::read::GzDecoder::new(&gz[..])
            .read_to_string(&mut s)
            .unwrap();
        assert_eq!(s, synctex_text("/work/main.tex", lines, &p));
        assert!(s.contains("Input:1:/work/main.tex"));
        // Line 7 is on page 2, one line below its section (line 6): top = 86 bp, baseline 96 bp.
        let page2 = s.split("{2\n").nth(1).unwrap();
        let want = format!("(1,7:{},{}:", sp(72.0), sp(96.0));
        assert!(page2.contains(&want), "{page2}");
        // Lines 4..=8 have records (8 lines, the first section is on line 4).
        assert!(s.contains("Count:5"), "{s}");
        assert!(!s.contains("(1,3:"));
    }

    #[test]
    fn log_matches_the_error_fixture() {
        let text = include_str!("../../../fixtures/tex/error/main.tex");
        let d = Directives::parse(text);
        let info = LogInfo {
            input: "main.tex",
            compiler: "pdflatex",
            stage: "fast",
            used_format: false,
            pdf: Some((1, 100)),
            truncated: false,
        };
        let log = make_log(text, &d, &info);
        assert!(
            log.contains("./main.tex:12: Undefined control sequence.\nl.12 \\undefinedcommand\n")
        );
        assert!(log.contains("Output written on output.pdf (1 page, 100 bytes)."));
        assert!(log.starts_with("This is fake-tex, Version 1 (fake-1, pdflatex, fast)\n"));
        let truncated = make_log(
            text,
            &d,
            &LogInfo {
                truncated: true,
                pdf: None,
                ..info
            },
        );
        assert!(!truncated.contains("Transcript written"));
    }
}
