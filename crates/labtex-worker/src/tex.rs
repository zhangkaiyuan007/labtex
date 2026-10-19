//! Just enough LaTeX reading for the derived main file (§6.8) and the preamble split (§6.11): comment
//! stripping that keeps byte offsets, line numbering, and finding `\documentclass` and
//! `\begin{document}` outside comments. All line numbers here are 0-based.

use std::sync::LazyLock;

use regex::Regex;

static DOCUMENTCLASS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}").expect("valid regex")
});
static BEGIN_DOCUMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\\begin\s*\{document\}").expect("valid regex"));

/// The text with every comment (from an unescaped `%` to the end of its line) replaced by spaces,
/// byte for byte, so offsets and line numbers in the result match the original.
pub fn code_only(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let mut in_comment = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\n' {
            in_comment = false;
            out.push(b);
            i += 1;
            continue;
        }
        if in_comment {
            out.push(b' ');
            i += 1;
            continue;
        }
        match b {
            // A backslash escapes the next byte (`\%` is a percent sign, `\\` a line break).
            b'\\' if i + 1 < bytes.len() && bytes[i + 1] != b'\n' => {
                out.push(b);
                out.push(bytes[i + 1]);
                i += 2;
                continue;
            }
            b'%' => {
                in_comment = true;
                out.push(b' ');
            }
            _ => out.push(b),
        }
        i += 1;
    }
    // Escaped pairs are copied whole and comments become ASCII spaces, so this stays UTF-8 except
    // when a backslash precedes the first byte of a multi-byte character, which `from_utf8_lossy`
    // would alter; replace such bytes too, keeping lengths equal.
    match String::from_utf8(out) {
        Ok(s) => s,
        Err(e) => {
            let mut v = e.into_bytes();
            for b in v.iter_mut() {
                if *b >= 0x80 {
                    *b = b' ';
                }
            }
            String::from_utf8(v).expect("ASCII")
        }
    }
}

/// Byte offset at which each line starts (`starts[0] == 0`).
pub fn line_starts(text: &str) -> Vec<usize> {
    let mut v = vec![0];
    v.extend(text.match_indices('\n').map(|(i, _)| i + 1));
    v
}

/// The 0-based line containing byte `offset`.
pub fn line_of(starts: &[usize], offset: usize) -> usize {
    match starts.binary_search(&offset) {
        Ok(i) => i,
        Err(i) => i - 1,
    }
}

/// `\documentclass[…]{name}` outside comments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocClass {
    pub name: String,
    /// Line of `\documentclass`.
    pub line: usize,
    /// Line of the closing brace of the class name.
    pub end_line: usize,
    /// Byte offset just after that closing brace.
    pub end_offset: usize,
}

/// The first `\documentclass` outside comments (options may span lines).
pub fn find_documentclass(text: &str) -> Option<DocClass> {
    let code = code_only(text);
    let starts = line_starts(text);
    let m = DOCUMENTCLASS.captures(&code)?;
    let whole = m.get(0)?;
    Some(DocClass {
        name: m.get(1)?.as_str().trim().to_owned(),
        line: line_of(&starts, whole.start()),
        end_line: line_of(&starts, whole.end() - 1),
        end_offset: whole.end(),
    })
}

/// The 0-based line of the first `\begin{document}` outside comments.
pub fn begin_document_line(text: &str) -> Option<usize> {
    let code = code_only(text);
    let m = BEGIN_DOCUMENT.find(&code)?;
    Some(line_of(&line_starts(text), m.start()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comments_are_blanked_but_escaped_percent_is_kept() {
        let t = "a % c\n50\\% b % x\n\\\\%y\n";
        let c = code_only(t);
        assert_eq!(c.len(), t.len());
        assert_eq!(c, "a    \n50\\% b    \n\\\\  \n");
    }

    #[test]
    fn documentclass_outside_comments_with_options_over_lines() {
        let t = "% \\documentclass{ctexart}\n\\documentclass[\n  a4paper]{ article }\n\\begin{document}\n";
        let d = find_documentclass(t).unwrap();
        assert_eq!(d.name, "article");
        assert_eq!(d.line, 1);
        assert_eq!(d.end_line, 2);
        assert_eq!(
            &t[..d.end_offset],
            "% \\documentclass{ctexart}\n\\documentclass[\n  a4paper]{ article }"
        );
        assert_eq!(begin_document_line(t), Some(3));
    }

    #[test]
    fn begin_document_in_a_comment_does_not_count() {
        assert_eq!(begin_document_line("%\\begin{document}\nx\n"), None);
        assert_eq!(begin_document_line("x\n\\begin {document}"), Some(1));
    }

    #[test]
    fn multibyte_text_keeps_offsets() {
        let t = "你好 % 注释\n\\documentclass{article}\n";
        let c = code_only(t);
        assert_eq!(c.len(), t.len());
        assert_eq!(find_documentclass(t).unwrap().line, 1);
    }
}
