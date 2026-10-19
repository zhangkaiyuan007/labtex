//! Worker boot configuration (ARCH §10.4): `/etc/labtex/worker.json`, or the file named by
//! `--config` / `LABTEX_WORKER_CONFIG`; `LABTEX_ENGINE` overrides `engine`.
//!
//! Unknown keys are rejected so a typo names its field instead of being ignored. Path strings expand
//! `${VAR}`, and relative paths are resolved against the current directory once at startup, so bwrap
//! and the no-follow file layer only ever see absolute paths.

use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::protocol::{EngineKind, SandboxKind};
use crate::util::hex;

pub const DEFAULT_CONFIG: &str = "/etc/labtex/worker.json";

/// The file as written (§10.4). Only `workerId`, `listen`, `secretFile` and `engine` are required;
/// the rest default to the production values of §10.1 / §10.4.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawConfig {
    pub worker_id: String,
    pub listen: String,
    pub secret_file: String,
    #[serde(default)]
    pub blobs_dir: Option<String>,
    #[serde(default)]
    pub builds_dir: Option<String>,
    #[serde(default)]
    pub work_root: Option<String>,
    #[serde(default)]
    pub cache_root: Option<String>,
    pub engine: EngineKind,
    #[serde(default = "default_sandbox")]
    pub sandbox: SandboxKind,
    #[serde(default)]
    pub limiter: LimiterChoice,
    /// 0 = derive from the machine (§6.10).
    #[serde(default)]
    pub slots: u32,
    #[serde(default = "default_max_warm_projects")]
    pub max_warm_projects: u32,
    #[serde(default = "default_max_project_work_mb")]
    pub max_project_work_mb: u64,
    #[serde(default)]
    pub fmt_cache_max_mb: Option<u64>,
    #[serde(default)]
    pub tz: Option<String>,
    #[serde(default)]
    pub texlive: Option<RawTexlive>,
    #[serde(default)]
    pub tectonic: Option<RawTectonic>,
}

/// `limiter` in the configuration: `auto` probes in the §6.10 order.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LimiterChoice {
    #[default]
    Auto,
    Cgroup,
    SystemdRun,
    Rlimit,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawTexlive {
    #[serde(default)]
    pub root: Option<String>,
    #[serde(default)]
    pub bin: Option<String>,
    #[serde(default)]
    pub latexmkrc: Option<String>,
    #[serde(default)]
    pub texmf_var_seed: Option<String>,
    #[serde(default)]
    pub engine_impl: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawTectonic {
    #[serde(default)]
    pub bin: Option<String>,
    #[serde(default)]
    pub cache_dir: Option<String>,
}

fn default_sandbox() -> SandboxKind {
    SandboxKind::Bwrap
}
fn default_max_warm_projects() -> u32 {
    64
}
fn default_max_project_work_mb() -> u64 {
    1024
}

/// TeX Live paths (§10.4 `texlive`).
#[derive(Debug, Clone)]
pub struct Texlive {
    pub root: PathBuf,
    pub bin: PathBuf,
    pub latexmkrc: PathBuf,
    /// The pre-warmed TEXMFVAR seed (§10.1); `None` when not configured.
    pub texmf_var_seed: Option<PathBuf>,
    pub engine_impl: String,
}

/// tectonic paths (§10.4 `tectonic`).
#[derive(Debug, Clone)]
pub struct Tectonic {
    pub bin: PathBuf,
    pub cache_dir: PathBuf,
}

/// The resolved configuration: absolute paths, defaults filled in.
#[derive(Debug, Clone)]
pub struct Config {
    pub worker_id: String,
    pub listen: SocketAddr,
    pub secret_file: PathBuf,
    pub blobs_dir: PathBuf,
    pub builds_dir: PathBuf,
    pub work_root: PathBuf,
    pub cache_root: PathBuf,
    pub engine: EngineKind,
    pub sandbox: SandboxKind,
    pub limiter: LimiterChoice,
    pub slots: u32,
    pub max_warm_projects: u32,
    pub max_project_work_mb: u64,
    pub fmt_cache_max_mb: u64,
    pub tz: String,
    pub texlive: Texlive,
    pub tectonic: Tectonic,
}

/// Expands `${VAR}` in configuration paths (§10.4). An unset variable is an error, not an empty
/// string: silently turning `${HOME}/cache` into `/cache` would be worse than refusing to start.
pub fn expand_vars(s: &str) -> Result<String> {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let end = after
            .find('}')
            .with_context(|| format!("unterminated ${{ in {s:?}"))?;
        let name = &after[..end];
        let value = std::env::var(name)
            .with_context(|| format!("environment variable {name} (used in {s:?}) is not set"))?;
        out.push_str(&value);
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

/// `${VAR}` expansion, then an absolute path (relative to the current directory).
fn resolve_path(field: &str, s: &str) -> Result<PathBuf> {
    let expanded = expand_vars(s).with_context(|| format!("in {field}"))?;
    if expanded.is_empty() {
        bail!("{field} must not be empty");
    }
    let p = PathBuf::from(expanded);
    Ok(if p.is_absolute() {
        p
    } else {
        std::env::current_dir()
            .context("reading the current directory")?
            .join(p)
    })
}

fn resolve_opt(field: &str, v: Option<&str>, default: &str) -> Result<PathBuf> {
    resolve_path(field, v.unwrap_or(default))
}

/// Paths of the engine sections (`texlive`, `tectonic`). Only the configured engine's section must
/// resolve: a TeX Live worker running as a system user without `$HOME` must not refuse to start over
/// the unused tectonic default `${HOME}/.cache/tectonic`. An inactive section that cannot be expanded
/// keeps its text as written; nothing reads it.
fn resolve_engine_path(
    active: bool,
    field: &str,
    v: Option<&str>,
    default: &str,
) -> Result<PathBuf> {
    let raw = v.unwrap_or(default);
    match resolve_path(field, raw) {
        Err(_) if !active => Ok(PathBuf::from(raw)),
        r => r,
    }
}

/// Reads the configuration file named by `--config`, else `LABTEX_WORKER_CONFIG`, else the default.
pub fn config_path(explicit: Option<&str>) -> PathBuf {
    explicit.map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(
            std::env::var("LABTEX_WORKER_CONFIG").unwrap_or_else(|_| DEFAULT_CONFIG.to_owned()),
        )
    })
}

pub fn parse_raw(text: &str) -> Result<RawConfig> {
    Ok(serde_json::from_str(text)?)
}

/// Loads and resolves the configuration at `path`, applying `LABTEX_ENGINE`.
pub fn load(path: &Path) -> Result<Config> {
    let text = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    let mut raw: RawConfig =
        parse_raw(&text).with_context(|| format!("invalid worker config {}", path.display()))?;
    if let Ok(engine) = std::env::var("LABTEX_ENGINE") {
        raw.engine = serde_json::from_value(serde_json::Value::String(engine.clone()))
            .with_context(|| {
                format!("LABTEX_ENGINE={engine:?} is not texlive | tectonic | fake")
            })?;
    }
    resolve(raw)
}

/// Fills in defaults and turns every path absolute.
pub fn resolve(raw: RawConfig) -> Result<Config> {
    if raw.worker_id.is_empty() {
        bail!("workerId must not be empty");
    }
    let listen: SocketAddr = raw
        .listen
        .parse()
        .with_context(|| format!("listen {:?} is not host:port", raw.listen))?;
    let tl = raw.texlive.unwrap_or_default();
    let tl_on = raw.engine == EngineKind::Texlive;
    let root = resolve_engine_path(
        tl_on,
        "texlive.root",
        tl.root.as_deref(),
        "/usr/local/texlive/2026",
    )?;
    let texlive = Texlive {
        bin: match tl.bin.as_deref() {
            Some(b) => resolve_engine_path(tl_on, "texlive.bin", Some(b), "")?,
            None => root.join("bin/x86_64-linux"),
        },
        root,
        latexmkrc: resolve_engine_path(
            tl_on,
            "texlive.latexmkrc",
            tl.latexmkrc.as_deref(),
            "/etc/labtex/latexmkrc",
        )?,
        texmf_var_seed: tl
            .texmf_var_seed
            .as_deref()
            .map(|s| resolve_engine_path(tl_on, "texlive.texmfVarSeed", Some(s), ""))
            .transpose()?,
        engine_impl: tl.engine_impl.unwrap_or_else(|| "texlive-2026".to_owned()),
    };
    if texlive.engine_impl.is_empty() {
        bail!("texlive.engineImpl must not be empty");
    }
    let tc = raw.tectonic.unwrap_or_default();
    let tc_on = raw.engine == EngineKind::Tectonic;
    let tectonic = Tectonic {
        bin: resolve_engine_path(
            tc_on,
            "tectonic.bin",
            tc.bin.as_deref(),
            "/usr/bin/tectonic",
        )?,
        cache_dir: resolve_engine_path(
            tc_on,
            "tectonic.cacheDir",
            tc.cache_dir.as_deref(),
            "${HOME}/.cache/tectonic",
        )?,
    };
    Ok(Config {
        worker_id: raw.worker_id,
        listen,
        secret_file: resolve_path("secretFile", &raw.secret_file)?,
        blobs_dir: resolve_opt(
            "blobsDir",
            raw.blobs_dir.as_deref(),
            "/var/lib/labtex/blobs",
        )?,
        builds_dir: resolve_opt(
            "buildsDir",
            raw.builds_dir.as_deref(),
            "/var/lib/labtex/builds",
        )?,
        work_root: resolve_opt("workRoot", raw.work_root.as_deref(), "/var/lib/labtex-work")?,
        cache_root: resolve_opt(
            "cacheRoot",
            raw.cache_root.as_deref(),
            "/var/cache/labtex-worker",
        )?,
        engine: raw.engine,
        sandbox: raw.sandbox,
        limiter: raw.limiter,
        slots: raw.slots,
        max_warm_projects: raw.max_warm_projects.max(1),
        max_project_work_mb: raw.max_project_work_mb,
        fmt_cache_max_mb: raw.fmt_cache_max_mb.unwrap_or(2048),
        tz: raw
            .tz
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| "UTC".to_owned()),
        texlive,
        tectonic,
    })
}

/// Reads the shared Bearer secret (§6.6), trimmed. An empty file is refused.
pub fn read_secret(path: &Path) -> Result<String> {
    let secret = fs::read_to_string(path)
        .with_context(|| format!("reading secret {}", path.display()))?
        .trim()
        .to_owned();
    if secret.is_empty() {
        bail!("secret file {} is empty", path.display());
    }
    Ok(secret)
}

/// `rcHash`: the first 16 hex digits of sha256(latexmkrc) for texlive, `-` otherwise (§6.6).
pub fn rc_hash(cfg: &Config) -> Result<String> {
    if cfg.engine != EngineKind::Texlive {
        return Ok("-".to_owned());
    }
    let bytes = fs::read(&cfg.texlive.latexmkrc)
        .with_context(|| format!("reading latexmkrc {}", cfg.texlive.latexmkrc.display()))?;
    Ok(hex(&Sha256::digest(&bytes)[..8]))
}

/// `engineImpl`: `texlive-2026` (from the configuration), `tectonic-<version>` (asked from the
/// binary), `fake-1`.
pub fn engine_impl(cfg: &Config) -> String {
    match cfg.engine {
        EngineKind::Texlive => cfg.texlive.engine_impl.clone(),
        EngineKind::Fake => "fake-1".to_owned(),
        EngineKind::Tectonic => match tectonic_version(&cfg.tectonic.bin) {
            Some(v) => format!("tectonic-{v}"),
            None => {
                tracing::warn!(bin = %cfg.tectonic.bin.display(), "could not read the tectonic version");
                "tectonic-unknown".to_owned()
            }
        },
    }
}

/// `tectonic --version` prints `Tectonic 0.17.0`.
pub fn tectonic_version(bin: &Path) -> Option<String> {
    let out = std::process::Command::new(bin)
        .arg("--version")
        .output()
        .ok()?;
    let text = String::from_utf8(out.stdout).ok()?;
    text.split_whitespace().nth(1).map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expand_vars_substitutes_and_rejects_unset() {
        // PATH is always set; reading it avoids mutating the process environment from a test.
        let path = std::env::var("PATH").unwrap();
        assert_eq!(expand_vars("${PATH}/x").unwrap(), format!("{path}/x"));
        assert_eq!(expand_vars("/plain/path").unwrap(), "/plain/path");
        assert!(expand_vars("${LABTEX_SURELY_UNSET_VAR_42}").is_err());
        assert!(expand_vars("${PATH").is_err());
    }

    #[test]
    fn config_rejects_unknown_keys() {
        let ok =
            r#"{ "workerId": "w", "listen": "127.0.0.1:0", "secretFile": "/s", "engine": "fake" }"#;
        assert!(parse_raw(ok).is_ok());
        let typo = r#"{ "workerId": "w", "listen": "127.0.0.1:0", "secretFile": "/s", "engine": "fake", "slotz": 2 }"#;
        assert!(parse_raw(typo).is_err());
        let nested = r#"{ "workerId": "w", "listen": "127.0.0.1:0", "secretFile": "/s", "engine": "fake", "texlive": { "rot": "/x" } }"#;
        assert!(parse_raw(nested).is_err());
    }

    #[test]
    fn resolve_fills_defaults_and_absolutises() {
        let raw = parse_raw(
            r#"{ "workerId": "w", "listen": "127.0.0.1:0", "secretFile": ".data/s", "engine": "texlive",
                 "workRoot": "rel/work", "texlive": { "root": "/opt/tl" } }"#,
        )
        .unwrap();
        let cfg = resolve(raw).unwrap();
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(cfg.secret_file, cwd.join(".data/s"));
        assert_eq!(cfg.work_root, cwd.join("rel/work"));
        assert_eq!(cfg.blobs_dir, PathBuf::from("/var/lib/labtex/blobs"));
        assert_eq!(cfg.texlive.bin, PathBuf::from("/opt/tl/bin/x86_64-linux"));
        assert_eq!(cfg.texlive.engine_impl, "texlive-2026");
        assert_eq!(cfg.fmt_cache_max_mb, 2048);
        assert_eq!(cfg.tz, "UTC");
        assert_eq!(cfg.limiter, LimiterChoice::Auto);
    }

    #[test]
    fn only_the_active_engine_section_must_expand() {
        let text = |engine: &str| {
            format!(
                r#"{{ "workerId": "w", "listen": "127.0.0.1:0", "secretFile": "/s", "engine": "{engine}",
                     "texlive": {{ "root": "${{LABTEX_SURELY_UNSET_VAR_42}}/tl" }},
                     "tectonic": {{ "cacheDir": "${{LABTEX_SURELY_UNSET_VAR_42}}/cache" }} }}"#
            )
        };
        // A TeX Live worker without the variable: the tectonic section is not used.
        let err = resolve(parse_raw(&text("texlive")).unwrap()).unwrap_err();
        assert!(format!("{err:#}").contains("texlive.root"), "{err:#}");
        let err = resolve(parse_raw(&text("tectonic")).unwrap()).unwrap_err();
        assert!(format!("{err:#}").contains("tectonic.cacheDir"), "{err:#}");
        let cfg = resolve(parse_raw(&text("fake")).unwrap()).unwrap();
        assert_eq!(
            cfg.tectonic.cache_dir,
            PathBuf::from("${LABTEX_SURELY_UNSET_VAR_42}/cache")
        );
    }

    #[test]
    fn the_dev_config_parses() {
        let text = include_str!("../../../worker.dev.json");
        let cfg = resolve(parse_raw(text).unwrap()).unwrap();
        assert_eq!(cfg.engine, EngineKind::Tectonic);
        assert!(cfg.work_root.is_absolute());
    }
}
