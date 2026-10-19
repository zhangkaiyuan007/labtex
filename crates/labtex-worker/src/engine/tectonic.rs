//! tectonic command lines (ARCH §6.8; checked on this machine inside the §6.9 sandbox, §0.5 item 5).
//! tectonic only has XeTeX: every compiler runs as XeTeX, shell escape is refused by `--untrusted`,
//! there is no format cache, includeOnly is ignored and memoize is never injected.
//!
//! WP5 addition: `-Z continue-on-errors`. Without it tectonic stops at the first TeX error and writes
//! no PDF, so a document with an error is `failed` under tectonic but `errors` under TeX Live (latexmk
//! `-f`, and the batch-mode fast pass). With it tectonic finishes the run, keeps the error in the log
//! and writes the PDF, like TeX Live (checked with tectonic 0.17.0 on `fixtures/tex/error`).

use crate::protocol::Stage;

/// `tectonic -X compile <input> --outdir . --synctex --keep-logs --keep-intermediates --untrusted
/// --only-cached -Z continue-on-errors [--reruns 0]` — `--reruns 0` for the fast single pass. `input`
/// is the main file's basename, or `.labtex-main.tex` when that name is not plain
/// ([`super::is_plain_file_name`]).
pub fn plan(bin: &str, stage: Stage, input: &str) -> Vec<String> {
    debug_assert!(super::is_plain_file_name(input) || input == super::DERIVED_MAIN);
    let mut v: Vec<String> = [
        bin,
        "-X",
        "compile",
        input,
        "--outdir",
        ".",
        "--synctex",
        "--keep-logs",
        "--keep-intermediates",
        "--untrusted",
        "--only-cached",
        "-Z",
        "continue-on-errors",
    ]
    .map(String::from)
    .to_vec();
    if stage == Stage::Fast {
        v.extend(["--reruns", "0"].map(String::from));
    }
    v
}

/// tectonic names its outputs after the input: `main.tex` → `main.pdf`, `main.log`, ….
pub fn output_stem(input: &str) -> &str {
    input.rsplit_once('.').map_or(input, |(stem, _)| stem)
}

/// Whether tectonic's output shows that it could not build its HTTPS client for want of CA
/// certificates (`reqwest` panics in `Client::new()`). It does that when its cache is a week past
/// the last bundle check, before compiling anything; see [`crate::sandbox::bwrap::CA_CERT_DIRS`].
pub fn lacks_ca_certificates(output: &str) -> bool {
    output.contains("No CA certificates were loaded")
}

/// The fix to print when [`lacks_ca_certificates`] is true.
pub const CA_CERTIFICATES_HINT: &str = "tectonic panicked building its HTTPS client: there are no CA certificates under /etc/ssl/certs or /etc/ca-certificates on this host (they are bound read-only into the sandbox). tectonic checks its bundle again once its cache is a week past the last check, and needs them even though the check then fails offline and the cache is used; install the ca-certificates package";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fast_adds_reruns_zero() {
        let fast = plan("/usr/bin/tectonic", Stage::Fast, "main.tex");
        assert_eq!(&fast[fast.len() - 2..], ["--reruns", "0"]);
        let full = plan("/usr/bin/tectonic", Stage::Full, "main.tex");
        assert_eq!(
            &full[full.len() - 3..],
            ["--only-cached", "-Z", "continue-on-errors"]
        );
        assert_eq!(output_stem("main.tex"), "main");
        assert_eq!(output_stem("paper"), "paper");
        assert_eq!(output_stem(".labtex-main.tex"), ".labtex-main");
    }

    #[test]
    fn recognises_the_missing_ca_panic() {
        let out = "note: using only cached resource files\n\nthread 'main' (2) panicked at reqwest-0.13.4/src/blocking/client.rs:1268:38:\nClient::new(): reqwest::Error { kind: Builder, source: General(\"No CA certificates were loaded from the system\") }\n";
        assert!(lacks_ca_certificates(out));
        assert!(!lacks_ca_certificates("note: Writing `./main.pdf`"));
    }
}
