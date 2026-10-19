//! TeX Live command lines (ARCH §6.8): single-pass fast runs, latexmk full runs, and mylatexformat
//! dumps. **UNVERIFIED** on this machine (no TeX Live); the exact spellings are pinned by the golden
//! tests and listed in `PRODUCTION-CHECKLIST.md`.

use super::{CompileArgs, tex_input};
use crate::protocol::{Compiler, DumpCompiler, ShellEscape, Stage};
use crate::sandbox::bwrap::LATEXMKRC_MOUNT;

/// `-no-shell-escape` (default), `-shell-restricted` (TeX Live's allow-list), `-shell-escape`.
pub fn shell_escape_flag(se: ShellEscape) -> &'static str {
    match se {
        ShellEscape::Off => "-no-shell-escape",
        ShellEscape::Restricted => "-shell-restricted",
        ShellEscape::Full => "-shell-escape",
    }
}

pub fn engine_bin(c: Compiler) -> &'static str {
    match c {
        Compiler::Pdflatex => "pdflatex",
        Compiler::Xelatex => "xelatex",
        Compiler::Lualatex => "lualatex",
    }
}

/// The argv for a compile. Fast:
/// `<engine> -interaction=batchmode -file-line-error -synctex=1 -recorder -jobname=output <SE> [-fmt=preamble] <INPUT>`.
/// Full:
/// `latexmk -norc -r /etc/labtex/latexmkrc [-r latexmkrc] -f -time -interaction=batchmode -file-line-error -synctex=1 -recorder -jobname=output -pdf|-xelatex|-lualatex -<engine>=<engine> <SE> [-fmt=preamble] %O %S <input>`.
/// lualatex never uses a format.
pub fn plan(a: &CompileArgs<'_>) -> Vec<String> {
    let se = shell_escape_flag(a.shell_escape);
    let fmt = a.use_format && a.compiler != Compiler::Lualatex;
    let mut v: Vec<String> = Vec::with_capacity(20);
    match a.stage {
        Stage::Fast => {
            v.push(engine_bin(a.compiler).into());
            v.extend(common_flags());
            v.push(se.into());
            if fmt {
                v.push("-fmt=preamble".into());
            }
            v.push(tex_input(a));
        }
        Stage::Full => {
            v.extend(["latexmk", "-norc", "-r", LATEXMKRC_MOUNT].map(String::from));
            if a.project_latexmkrc {
                v.extend(["-r", "latexmkrc"].map(String::from));
            }
            v.extend(["-f", "-time"].map(String::from));
            v.extend(common_flags());
            let bin = engine_bin(a.compiler);
            let mode = match a.compiler {
                Compiler::Pdflatex => "-pdf",
                Compiler::Xelatex => "-xelatex",
                Compiler::Lualatex => "-lualatex",
            };
            v.push(mode.into());
            let fmt_flag = if fmt { " -fmt=preamble" } else { "" };
            v.push(format!("-{bin}={bin} {se}{fmt_flag} %O %S"));
            v.push(a.input.into());
        }
    }
    v
}

fn common_flags() -> [String; 5] {
    [
        "-interaction=batchmode",
        "-file-line-error",
        "-synctex=1",
        "-recorder",
        "-jobname=output",
    ]
    .map(String::from)
}

/// The mylatexformat dump (§6.8): `pdftex|xetex -ini -interaction=batchmode -halt-on-error -recorder
/// -jobname=preamble "&pdflatex|&xelatex" mylatexformat.ltx <input>`, as plain argv (no shell quoting).
pub fn dump_plan(compiler: DumpCompiler, input: &str) -> Vec<String> {
    let (bin, fmt) = match compiler {
        DumpCompiler::Pdflatex => ("pdftex", "&pdflatex"),
        DumpCompiler::Xelatex => ("xetex", "&xelatex"),
    };
    [
        bin,
        "-ini",
        "-interaction=batchmode",
        "-halt-on-error",
        "-recorder",
        "-jobname=preamble",
        fmt,
        "mylatexformat.ltx",
        input,
    ]
    .map(String::from)
    .to_vec()
}

/// The name graphicx's epstopdf-base looks for: `<stem>-eps-converted-to.pdf` next to `<stem>.eps`.
pub fn eps_converted_name(eps_name: &str) -> String {
    let stem = eps_name.strip_suffix(".eps").unwrap_or(eps_name);
    format!("{stem}-eps-converted-to.pdf")
}

/// EPS pre-conversion (§6.7): `epstopdf --outfile=./<stem>-eps-converted-to.pdf ./<file>`, run in the
/// file's directory. Both names carry `./` ([`file_arg`](super::file_arg)): epstopdf passes the output
/// name to Ghostscript as `-sOutputFile=`, where a leading `|` would run a command (checked with
/// epstopdf 2.36 and Ghostscript 10 in the sandbox), and a name starting with `-` would be an option.
pub fn epstopdf_plan(eps_name: &str) -> Vec<String> {
    vec![
        "epstopdf".into(),
        format!(
            "--outfile={}",
            super::file_arg(&eps_converted_name(eps_name))
        ),
        super::file_arg(eps_name),
    ]
}

/// Memoize extern extraction after a job (§6.7): `memoize-extract.pl output`, which reads `output.mmz`
/// and cuts the new externs out of `output.pdf` (it needs the Perl module PDF::API2). With `--mkdir` it
/// only creates a directory named `output`, which is what it did here until the first production host.
pub fn memoize_extract_plan() -> Vec<String> {
    ["memoize-extract.pl", "output"].map(String::from).to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(stage: Stage, compiler: Compiler) -> CompileArgs<'static> {
        CompileArgs {
            stage,
            compiler,
            shell_escape: ShellEscape::Off,
            input: "main.tex",
            include_only: None,
            use_format: false,
            project_latexmkrc: false,
        }
    }

    #[test]
    fn plan_fast_pdflatex_with_format() {
        let mut a = args(Stage::Fast, Compiler::Pdflatex);
        a.use_format = true;
        assert_eq!(
            plan(&a),
            [
                "pdflatex",
                "-interaction=batchmode",
                "-file-line-error",
                "-synctex=1",
                "-recorder",
                "-jobname=output",
                "-no-shell-escape",
                "-fmt=preamble",
                "main.tex"
            ]
        );
    }

    #[test]
    fn plan_full_latexmk_embeds_engine_and_flags() {
        let mut a = args(Stage::Full, Compiler::Xelatex);
        a.shell_escape = ShellEscape::Restricted;
        a.project_latexmkrc = true;
        let v = plan(&a);
        assert_eq!(
            &v[..6],
            [
                "latexmk",
                "-norc",
                "-r",
                "/etc/labtex/latexmkrc",
                "-r",
                "latexmkrc"
            ]
        );
        assert!(v.contains(&"-xelatex".to_owned()));
        assert!(v.contains(&"-xelatex=xelatex -shell-restricted %O %S".to_owned()));
        assert_eq!(v.last().unwrap(), "main.tex");
    }

    #[test]
    fn plan_lualatex_never_uses_a_format() {
        let mut a = args(Stage::Full, Compiler::Lualatex);
        a.use_format = true;
        assert!(plan(&a).contains(&"-lualatex=lualatex -no-shell-escape %O %S".to_owned()));
        a.stage = Stage::Fast;
        assert!(!plan(&a).iter().any(|x| x.contains("-fmt")));
    }

    #[test]
    fn plan_dump_and_helpers() {
        assert_eq!(
            dump_plan(DumpCompiler::Xelatex, ".labtex-main.tex"),
            [
                "xetex",
                "-ini",
                "-interaction=batchmode",
                "-halt-on-error",
                "-recorder",
                "-jobname=preamble",
                "&xelatex",
                "mylatexformat.ltx",
                ".labtex-main.tex"
            ]
        );
        assert_eq!(
            epstopdf_plan("plot.eps"),
            [
                "epstopdf",
                "--outfile=./plot-eps-converted-to.pdf",
                "./plot.eps"
            ]
        );
        assert_eq!(
            epstopdf_plan("|touch pwned;.eps"),
            [
                "epstopdf",
                "--outfile=./|touch pwned;-eps-converted-to.pdf",
                "./|touch pwned;.eps"
            ]
        );
    }
}
