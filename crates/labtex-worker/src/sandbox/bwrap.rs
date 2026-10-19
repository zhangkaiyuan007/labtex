//! The bwrap command line (ARCH §6.9), as a pure function so it can be pinned by golden tests
//! (`tests/golden/*.txt`, §9.4).
//!
//! Order matters in two places: `--clearenv` comes before every `--setenv`, and `--size` comes before
//! the `--tmpfs` it applies to (written after, it is silently ignored; §0.5 item 2).

use std::path::Path;

use crate::protocol::ShellEscape;

/// Where things appear inside the sandbox.
pub const WORK: &str = "/work";
pub const FMT_MOUNT: &str = "/fmt";
pub const LATEXMKRC_MOUNT: &str = "/etc/labtex/latexmkrc";
pub const TECTONIC_CACHE_MOUNT: &str = "/opt/tectonic-cache";
/// A tectonic binary outside `/usr` is bound here (the sandbox only sees `/usr`).
pub const TECTONIC_BIN_MOUNT: &str = "/opt/labtex/tectonic";
/// The worker executable, bound read-only; run under this name it acts as the fake engine (§6.8).
pub const FAKE_TEX: &str = "/opt/labtex/fake-tex";
/// Size of `/texmf-var` when there is no pre-warmed seed to overlay (development).
pub const TEXMF_VAR_TMPFS_BYTES: u64 = 64 * 1024 * 1024;
/// The host's CA certificates, bound read-only for tectonic (WP5 addition to §6.9). Debian keeps the
/// bundle in `/etc/ssl/certs` (its entries link into `/usr/share/ca-certificates`, already bound);
/// Arch links `/etc/ssl/certs/ca-certificates.crt` into `/etc/ca-certificates/extracted`.
///
/// Why tectonic needs them without network: once its cache has gone a week without a bundle-digest
/// check (`bundles/hashes/*.lock`), tectonic builds an HTTPS client to check again, and without any
/// CA certificate `reqwest`'s `Client::new()` panics before anything is compiled. The cache is
/// read-only here, so tectonic can never refresh that timestamp itself. With the certificates the
/// client builds, the request fails at once in the empty network namespace, and tectonic carries on
/// from its cache (checked with tectonic 0.17.0 and a 9-day-old lock).
pub const CA_CERT_DIRS: &[&str] = &["/etc/ssl/certs", "/etc/ca-certificates"];

/// Everything that varies between sandboxed runs.
#[derive(Debug, Clone)]
pub struct SandboxSpec<'a> {
    /// `PATH` inside: `<texBin>:/usr/bin` for TeX Live.
    pub path_env: &'a str,
    pub tz: &'a str,
    pub shell_escape: ShellEscape,
    /// Adds `TEXFORMATS=/fmt:` (the trailing colon keeps the default search path after `/fmt`).
    pub use_format: bool,
    /// The host tectonic cache: bound at [`TECTONIC_CACHE_MOUNT`] and named by `TECTONIC_CACHE_DIR`.
    pub tectonic_cache: Option<&'a Path>,
    /// Bind [`CA_CERT_DIRS`] read-only (tectonic only).
    pub ca_certificates: bool,
    /// A tectonic binary outside `/usr`, bound at [`TECTONIC_BIN_MOUNT`].
    pub tectonic_bin: Option<&'a Path>,
    /// Further variables, set after the standard ones (the fake engine's inputs).
    pub extra_env: &'a [(String, String)],
    /// The TeX Live installation root, bound read-only at the same path.
    pub tex_root: Option<&'a Path>,
    /// The site latexmkrc, bound at [`LATEXMKRC_MOUNT`].
    pub latexmkrc: Option<&'a Path>,
    /// The worker executable for the fake engine, bound at [`FAKE_TEX`].
    pub fake_exe: Option<&'a Path>,
    /// Pre-warmed TEXMFVAR + fontconfig cache, overlaid read-only at `/texmf-var`.
    pub texmf_var_seed: Option<&'a Path>,
    /// The format candidate directory, bound at [`FMT_MOUNT`].
    pub fmt_dir: Option<&'a Path>,
    pub tmp_mb: u64,
    /// The host directory bound read-write at `/work`.
    pub work: &'a Path,
    /// Working directory inside, `/work` or `/work/<mainDir>`.
    pub chdir: &'a str,
    pub argv: &'a [String],
}

/// `kpathsea`'s `shell_escape` value for the project setting (second line of defence, §6.8).
pub fn shell_escape_env(se: ShellEscape) -> &'static str {
    match se {
        ShellEscape::Off => "f",
        ShellEscape::Restricted => "p",
        ShellEscape::Full => "t",
    }
}

/// `/work` or `/work/<dir>`.
pub fn work_dir(dir: &str) -> String {
    if dir.is_empty() {
        WORK.to_owned()
    } else {
        format!("{WORK}/{dir}")
    }
}

fn p(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// The full argv, starting with `bwrap` (§6.9).
pub fn build(s: &SandboxSpec<'_>) -> Vec<String> {
    let mut a: Vec<String> = Vec::with_capacity(96);
    let mut push = |items: &[&str]| a.extend(items.iter().map(|x| (*x).to_owned()));
    push(&["bwrap", "--die-with-parent", "--new-session"]);
    // No network (only lo); own user/pid/ipc/uts/cgroup namespaces; no nested user namespaces.
    push(&["--unshare-all", "--unshare-user", "--disable-userns"]);
    push(&["--cap-drop", "ALL", "--hostname", "labtex"]);
    push(&["--clearenv"]);
    push(&[
        "--setenv",
        "PATH",
        s.path_env,
        "--setenv",
        "HOME",
        "/tmp/home",
    ]);
    push(&[
        "--setenv", "TMPDIR", "/tmp", "--setenv", "LANG", "C.UTF-8", "--setenv", "TZ", s.tz,
    ]);
    push(&["--setenv", "TEXMFVAR", "/texmf-var"]);
    push(&["--setenv", "TEXMFCONFIG", "/texmf-var/config"]);
    push(&["--setenv", "TEXMFHOME", "/nonexistent"]);
    push(&["--setenv", "XDG_CACHE_HOME", "/texmf-var/cache"]);
    // TeX may only write in the working directory and below.
    push(&[
        "--setenv",
        "openout_any",
        "p",
        "--setenv",
        "openin_any",
        "a",
    ]);
    push(&["--setenv", "shell_escape", shell_escape_env(s.shell_escape)]);
    if s.use_format {
        push(&["--setenv", "TEXFORMATS", "/fmt:"]);
    }
    if s.tectonic_cache.is_some() {
        push(&["--setenv", "TECTONIC_CACHE_DIR", TECTONIC_CACHE_MOUNT]);
    }
    for (k, v) in s.extra_env {
        a.extend(["--setenv".to_owned(), k.clone(), v.clone()]);
    }
    let mut push = |items: &[&str]| a.extend(items.iter().map(|x| (*x).to_owned()));
    push(&["--ro-bind", "/usr", "/usr"]);
    push(&[
        "--symlink",
        "usr/bin",
        "/bin",
        "--symlink",
        "usr/sbin",
        "/sbin",
    ]);
    push(&[
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib64",
        "/lib64",
    ]);
    push(&["--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache"]);
    push(&["--ro-bind-try", "/etc/fonts", "/etc/fonts"]);
    push(&[
        "--ro-bind-try",
        "/var/cache/fontconfig",
        "/var/cache/fontconfig",
    ]);
    push(&["--ro-bind-try", "/etc/passwd", "/etc/passwd"]);
    push(&["--ro-bind-try", "/etc/group", "/etc/group"]);
    push(&["--ro-bind-try", "/etc/localtime", "/etc/localtime"]);
    push(&["--ro-bind-try", "/etc/texmf", "/etc/texmf"]);
    if let Some(root) = s.tex_root {
        let root = p(root);
        a.extend(["--ro-bind".to_owned(), root.clone(), root]);
    }
    if let Some(rc) = s.latexmkrc {
        a.extend(["--ro-bind".into(), p(rc), LATEXMKRC_MOUNT.into()]);
    }
    if let Some(cache) = s.tectonic_cache {
        a.extend(["--ro-bind".into(), p(cache), TECTONIC_CACHE_MOUNT.into()]);
    }
    if s.ca_certificates {
        for dir in CA_CERT_DIRS {
            a.extend(["--ro-bind-try".into(), (*dir).into(), (*dir).into()]);
        }
    }
    if let Some(bin) = s.tectonic_bin {
        a.extend(["--ro-bind".into(), p(bin), TECTONIC_BIN_MOUNT.into()]);
    }
    if let Some(exe) = s.fake_exe {
        a.extend(["--ro-bind".into(), p(exe), FAKE_TEX.into()]);
    }
    match s.texmf_var_seed {
        // Readable seed; writes land in a tmpfs and are discarded.
        Some(seed) => a.extend([
            "--overlay-src".into(),
            p(seed),
            "--tmp-overlay".into(),
            "/texmf-var".into(),
        ]),
        None => a.extend([
            "--size".into(),
            TEXMF_VAR_TMPFS_BYTES.to_string(),
            "--tmpfs".into(),
            "/texmf-var".into(),
        ]),
    }
    if let Some(fmt) = s.fmt_dir {
        a.extend(["--ro-bind".into(), p(fmt), FMT_MOUNT.into()]);
    }
    a.extend([
        "--proc".into(),
        "/proc".into(),
        "--dev".into(),
        "/dev".into(),
    ]);
    a.extend([
        "--size".into(),
        (s.tmp_mb.saturating_mul(1024 * 1024)).to_string(),
        "--tmpfs".into(),
        "/tmp".into(),
        "--dir".into(),
        "/tmp/home".into(),
    ]);
    a.extend(["--bind".into(), p(s.work), WORK.into()]);
    a.extend(["--chdir".into(), s.chdir.to_owned()]);
    a.push("--".into());
    a.extend(s.argv.iter().cloned());
    a
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec<'a>(argv: &'a [String], work: &'a Path) -> SandboxSpec<'a> {
        SandboxSpec {
            path_env: "/usr/bin",
            tz: "UTC",
            shell_escape: ShellEscape::Off,
            use_format: false,
            tectonic_cache: None,
            ca_certificates: false,
            tectonic_bin: None,
            extra_env: &[],
            tex_root: None,
            latexmkrc: None,
            fake_exe: None,
            texmf_var_seed: None,
            fmt_dir: None,
            tmp_mb: 256,
            work,
            chdir: "/work",
            argv,
        }
    }

    fn index(a: &[String], x: &str) -> usize {
        a.iter()
            .position(|v| v == x)
            .unwrap_or_else(|| panic!("{x} missing"))
    }

    #[test]
    fn clearenv_precedes_setenv_and_size_precedes_tmpfs() {
        let argv = vec!["true".to_owned()];
        let a = build(&spec(&argv, Path::new("/w")));
        assert!(index(&a, "--clearenv") < index(&a, "--setenv"));
        let tmp = a.iter().rposition(|v| v == "/tmp").unwrap(); // the mount, not TMPDIR's value
        assert_eq!(a[tmp - 1], "--tmpfs");
        assert_eq!(a[tmp - 3], "--size");
        assert_eq!(a[tmp - 2], (256u64 * 1024 * 1024).to_string());
        assert_eq!(a.last().unwrap(), "true");
        assert_eq!(a[a.len() - 2], "--");
    }

    #[test]
    fn optional_parts_appear_only_when_asked() {
        let argv = vec!["x".to_owned()];
        let a = build(&spec(&argv, Path::new("/w")));
        assert!(!a.iter().any(|v| v == "TEXFORMATS" || v == FMT_MOUNT));
        let mut s = spec(&argv, Path::new("/w"));
        s.use_format = true;
        s.fmt_dir = Some(Path::new("/c/fmt/k"));
        s.texmf_var_seed = Some(Path::new("/seed"));
        let a = build(&s);
        assert_eq!(a[index(&a, "TEXFORMATS") + 1], "/fmt:");
        assert_eq!(a[index(&a, "/c/fmt/k") + 1], "/fmt");
        assert_eq!(a[index(&a, "--overlay-src") + 1], "/seed");
        assert!(!a.iter().any(|v| v == "/etc/ssl/certs"));
        s.ca_certificates = true;
        let a = build(&s);
        let i = index(&a, "/etc/ssl/certs");
        assert_eq!(
            a[i - 1..i + 5],
            [
                "--ro-bind-try",
                "/etc/ssl/certs",
                "/etc/ssl/certs",
                "--ro-bind-try",
                "/etc/ca-certificates",
                "/etc/ca-certificates"
            ]
        );
    }
}
