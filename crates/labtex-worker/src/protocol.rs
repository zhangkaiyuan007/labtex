//! core <-> worker protocol (ARCH §6.6), HTTP JSON on the loopback interface.
//!
//! This is a field-for-field mirror of `packages/shared/src/worker-protocol.ts`, which is the single
//! source of truth. Frozen by WP0: change it only through `docs/contract-changes.md`, and together with
//! the TS side and `fixtures/protocol/*.json` (both sides' contract tests read those files).
//!
//! What deserialization checks, the same way the zod schemas on the TS side do:
//! - every struct uses `deny_unknown_fields`;
//! - `protocol` must be exactly `1` ([`ProtocolVersion`]);
//! - nullable fields (`T | null` in TS) are `Option<T>` that must be *present*: they deserialize with
//!   [`nullable`], so a missing key is an error rather than a silent `None`;
//! - enum spellings;
//! - string formats: blob hashes are 64 lowercase hex digits ([`Sha256Hex`]), job ids are build ids
//!   ([`BuildId`], `BUILD_ID_RE`), project ids are ≥ 1, and the strings TS requires to be non-empty
//!   (paths, keys, names) are [`NonEmptyString`]. The wire format is plain JSON strings and numbers.
//!
//! - integer ranges: counts are u32 and `exitCode` i32 on both sides; sizes, times and ids are u64 limited
//!   to `Number.MAX_SAFE_INTEGER` ([`safe_u64`]), the largest integer zod's `z.int()` accepts.
//!
//! What it does not check, on either side: that `mainPath`, `includeOnly[i]`, `manifest[].path` and
//! `outDir` are safe relative paths. The worker validates those before touching the file system
//! (`bad_path`).

use std::fmt;
use std::num::NonZeroU64;
use std::ops::Deref;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// `WORKER_PROTOCOL` in TS.
pub const WORKER_PROTOCOL: u32 = 1;

/// The literal `protocol: 1` field. Serializes as `1`; deserializing anything else is an error, so a
/// worker never misreads a request from a newer or older core.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProtocolVersion;

impl Serialize for ProtocolVersion {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_u32(WORKER_PROTOCOL)
    }
}

impl<'de> Deserialize<'de> for ProtocolVersion {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let v = u64::deserialize(d)?;
        if v == u64::from(WORKER_PROTOCOL) {
            Ok(ProtocolVersion)
        } else {
            Err(serde::de::Error::custom(format!(
                "unsupported protocol version {v}, expected {WORKER_PROTOCOL}"
            )))
        }
    }
}

/// `Number.MAX_SAFE_INTEGER`: the largest integer a JS number holds exactly, and zod's `z.int()` limit.
pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// Deserializes a u64 that TS can represent exactly (≤ [`MAX_SAFE_INTEGER`]).
/// Used as `#[serde(deserialize_with = "safe_u64")]` on sizes and times.
pub fn safe_u64<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let v = u64::deserialize(d)?;
    if v > MAX_SAFE_INTEGER {
        return Err(serde::de::Error::custom(format!(
            "{v} is above Number.MAX_SAFE_INTEGER"
        )));
    }
    Ok(v)
}

/// [`safe_u64`] for a `number | null` field (which, like [`nullable`], must be present).
pub fn nullable_safe_u64<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    match Option::<u64>::deserialize(d)? {
        Some(v) if v > MAX_SAFE_INTEGER => Err(serde::de::Error::custom(format!(
            "{v} is above Number.MAX_SAFE_INTEGER"
        ))),
        v => Ok(v),
    }
}

/// A database id: 1 ..= [`MAX_SAFE_INTEGER`].
pub fn safe_id<'de, D: Deserializer<'de>>(d: D) -> Result<NonZeroU64, D::Error> {
    NonZeroU64::new(safe_u64(d)?)
        .ok_or_else(|| serde::de::Error::custom("an id must be at least 1"))
}

/// Deserializes a `T | null` field that must be present in the JSON object. Used as
/// `#[serde(deserialize_with = "nullable")]`; serde's derive only treats a missing key as `None` for
/// plain `Option` fields, not for fields with a custom deserializer.
pub fn nullable<'de, D, T>(d: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d)
}

// ---------------------------------------------------------------------------------------------------
// Validated strings
// ---------------------------------------------------------------------------------------------------

/// Why a string was refused by one of the validated string types.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidString {
    what: &'static str,
    value: String,
}

impl fmt::Display for InvalidString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Bounded: the value may be an attacker-sized string.
        let shown: String = self.value.chars().take(80).collect();
        write!(f, "not {}: {shown:?}", self.what)
    }
}

impl std::error::Error for InvalidString {}

/// Defines a `String` newtype that is checked on construction and (de)serializes as a plain string.
macro_rules! validated_string {
    ($(#[$doc:meta])* $name:ident, $what:literal, $check:expr) => {
        $(#[$doc])*
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name(String);

        impl $name {
            pub fn as_str(&self) -> &str {
                &self.0
            }

            pub fn into_inner(self) -> String {
                self.0
            }
        }

        impl TryFrom<String> for $name {
            type Error = InvalidString;

            fn try_from(value: String) -> Result<Self, InvalidString> {
                let check: fn(&str) -> bool = $check;
                if check(&value) {
                    Ok(Self(value))
                } else {
                    Err(InvalidString { what: $what, value })
                }
            }
        }

        impl TryFrom<&str> for $name {
            type Error = InvalidString;

            fn try_from(value: &str) -> Result<Self, InvalidString> {
                Self::try_from(value.to_owned())
            }
        }

        impl From<$name> for String {
            fn from(v: $name) -> String {
                v.0
            }
        }

        impl Deref for $name {
            type Target = str;

            fn deref(&self) -> &str {
                &self.0
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }
    };
}

validated_string!(
    /// A sha256 digest in lowercase hex: the content address of a blob (`blobsDir/<h0h1>/<h2h3>/<hash>`).
    Sha256Hex,
    "a lowercase sha256 hex digest",
    |s| s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
);

validated_string!(
    /// A build id, `BUILD_ID_RE` in TS: `^[0-9a-z]{8,11}-[0-9a-z]{4}$` (base-36 time, dash, 4 random).
    BuildId,
    "a build id",
    |s| {
        let base36 = |p: &str| p.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_lowercase());
        match s.split_once('-') {
            Some((time, rand)) => {
                (8..=11).contains(&time.len()) && rand.len() == 4 && base36(time) && base36(rand)
            }
            None => false,
        }
    }
);

validated_string!(
    /// A string that must not be empty (`z.string().min(1)` in TS).
    NonEmptyString,
    "a non-empty string",
    |s| !s.is_empty()
);

// ---------------------------------------------------------------------------------------------------
// Enums (string unions in TS)
// ---------------------------------------------------------------------------------------------------

/// `Compiler` (types.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Compiler {
    Pdflatex,
    Xelatex,
    Lualatex,
}

/// The compilers a preamble format can be dumped for: `'pdflatex' | 'xelatex'`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DumpCompiler {
    Pdflatex,
    Xelatex,
}

/// `ShellEscape` (types.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShellEscape {
    Off,
    Restricted,
    Full,
}

/// `Stage` (compile.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Fast,
    Full,
}

/// `FormatState` (compile.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FormatState {
    Used,
    Missing,
    Failed,
    Fallback,
    Disabled,
    Unsupported,
}

/// `EngineKind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineKind {
    Texlive,
    Tectonic,
    Fake,
}

/// `LimiterKind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LimiterKind {
    Cgroup,
    SystemdRun,
    Rlimit,
}

/// `WorkerHealth.sandbox`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SandboxKind {
    Bwrap,
    None,
}

/// `JobRequest.formatPolicy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FormatPolicy {
    Off,
    Use,
}

/// `JobFailReason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobFailReason {
    Oom,
    Killed,
    Sandbox,
    BlobMissing,
    BadPath,
    OutputTooLarge,
    Internal,
}

/// `JobResult.status`. `Finished` = the engine exited on its own, whatever the exit code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Finished,
    Timeout,
    Cancelled,
    Error,
}

/// Files a job can leave in `outDir` (`JobResult.artifacts`). `log.json` is written by core, not here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Artifact {
    #[serde(rename = "output.pdf")]
    Pdf,
    #[serde(rename = "output.log")]
    Log,
    #[serde(rename = "output.synctex.gz")]
    Synctex,
    #[serde(rename = "output.blg")]
    Blg,
    #[serde(rename = "output.aux")]
    Aux,
    #[serde(rename = "output.bbl")]
    Bbl,
}

impl Artifact {
    /// The file name, as written in `outDir`.
    pub fn file_name(self) -> &'static str {
        match self {
            Artifact::Pdf => "output.pdf",
            Artifact::Log => "output.log",
            Artifact::Synctex => "output.synctex.gz",
            Artifact::Blg => "output.blg",
            Artifact::Aux => "output.aux",
            Artifact::Bbl => "output.bbl",
        }
    }
}

/// `JobResult.format.hint`: why the preamble format was not used.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FormatHint {
    NoBeginDocument,
    ClassLoadsFonts,
    Lualatex,
    IncludeOnly,
    Engine,
    PolicyOff,
}

/// `FormatResult.status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FormatStatus {
    Ok,
    Failed,
    Stale,
    Unsupported,
}

// ---------------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------------

/// `GET /v1/health` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerHealth {
    pub protocol: ProtocolVersion,
    pub worker_id: NonEmptyString,
    pub version: NonEmptyString,
    #[serde(deserialize_with = "safe_u64")]
    pub started_at: u64,
    pub engine: EngineKind,
    /// `'texlive-2026' | 'tectonic-0.17.0' | 'fake-1'`.
    pub engine_impl: NonEmptyString,
    /// First 16 hex digits of sha256(latexmkrc); `'-'` for engines other than texlive.
    pub rc_hash: NonEmptyString,
    /// tectonic reports all three, but runs them all with XeTeX.
    pub compilers: Vec<Compiler>,
    /// texlive: pdflatex + xelatex; tectonic: none; fake: pdflatex + xelatex.
    pub format_dump: Vec<DumpCompiler>,
    pub slots: u32,
    pub busy: u32,
    pub format_busy: u32,
    pub sandbox: SandboxKind,
    pub limiter: LimiterKind,
    pub warm_projects: u32,
    #[serde(deserialize_with = "safe_u64")]
    pub work_root_free_mb: u64,
    /// Boot configuration, shown read-only on the admin page (§10.5).
    pub max_warm_projects: u32,
    #[serde(deserialize_with = "safe_u64")]
    pub max_project_work_mb: u64,
}

/// One input file. Content lives in `blobsDir/<h0h1>/<h2h3>/<hash>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManifestEntry {
    /// Project-relative; not yet checked for `..` or a leading `/` (the worker does that: `bad_path`).
    pub path: NonEmptyString,
    pub hash: Sha256Hex,
    #[serde(deserialize_with = "safe_u64")]
    pub size: u64,
}

/// Per-job resource limits, taken from the runtime settings at dispatch time (§6.16).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobLimits {
    /// Wall clock; differs for fast and full, and projects may override it.
    #[serde(deserialize_with = "safe_u64")]
    pub timeout_ms: u64,
    #[serde(deserialize_with = "safe_u64")]
    pub memory_mb: u64,
    pub cpu_percent: u32,
    pub tasks_max: u32,
    /// RLIMIT_FSIZE.
    #[serde(deserialize_with = "safe_u64")]
    pub fsize_mb: u64,
    /// Size of the sandbox's /tmp tmpfs.
    #[serde(deserialize_with = "safe_u64")]
    pub tmp_mb: u64,
    /// Total size of the artifacts.
    #[serde(deserialize_with = "safe_u64")]
    pub output_max_mb: u64,
}

/// `POST /v1/jobs` request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobRequest {
    pub protocol: ProtocolVersion,
    /// = buildId.
    pub job_id: BuildId,
    #[serde(deserialize_with = "safe_id")]
    pub project_id: NonZeroU64,
    pub stage: Stage,
    pub compiler: Compiler,
    pub main_path: NonEmptyString,
    pub shell_escape: ShellEscape,
    /// Only honoured when `stage == Fast`.
    #[serde(deserialize_with = "nullable")]
    pub include_only: Option<Vec<NonEmptyString>>,
    pub format_policy: FormatPolicy,
    /// Inject memoize and extract externs after the job (§6.7, §6.8); texlive only.
    pub memoize: bool,
    pub allow_project_latexmkrc: bool,
    /// Every text and binary file (no folders).
    pub manifest: Vec<ManifestEntry>,
    /// Relative to buildsDir: `<projectId>/<buildId>.tmp`, created by the worker.
    pub out_dir: NonEmptyString,
    pub limits: JobLimits,
}

/// `JobResult.memoize`; the whole object is null when memoize was off for the job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoizeReport {
    pub injected: bool,
    /// Externs newly extracted after this job.
    pub extracted: u32,
    #[serde(deserialize_with = "nullable")]
    pub error: Option<String>,
}

/// `JobResult.format`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormatReport {
    pub state: FormatState,
    #[serde(deserialize_with = "nullable")]
    pub key: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub hint: Option<FormatHint>,
}

/// `JobResult.scan`: a quick look at the log for early display; core's log.json is authoritative.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LogScan {
    pub errors: u32,
    pub warnings: u32,
    pub passes: u32,
}

/// `JobResult.timings`. `cpuMs` and `memPeakMb` are only known in cgroup mode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobTimings {
    #[serde(deserialize_with = "safe_u64")]
    pub sync_ms: u64,
    #[serde(deserialize_with = "safe_u64")]
    pub engine_ms: u64,
    #[serde(deserialize_with = "safe_u64")]
    pub collect_ms: u64,
    #[serde(deserialize_with = "safe_u64")]
    pub total_ms: u64,
    pub files_written: u32,
    #[serde(deserialize_with = "nullable_safe_u64")]
    pub cpu_ms: Option<u64>,
    #[serde(deserialize_with = "nullable_safe_u64")]
    pub mem_peak_mb: Option<u64>,
}

/// `POST /v1/jobs` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobResult {
    pub protocol: ProtocolVersion,
    pub job_id: BuildId,
    pub status: JobStatus,
    #[serde(deserialize_with = "nullable")]
    pub reason: Option<JobFailReason>,
    #[serde(deserialize_with = "nullable")]
    pub exit_code: Option<i32>,
    pub has_pdf: bool,
    /// Files actually written to `outDir`.
    pub artifacts: Vec<Artifact>,
    pub cold_start: bool,
    #[serde(deserialize_with = "nullable")]
    pub memoize: Option<MemoizeReport>,
    pub format: FormatReport,
    pub scan: LogScan,
    pub timings: JobTimings,
    /// At most 8 KiB.
    pub stdout_tail: String,
    /// Explanation when `status == Error`.
    #[serde(deserialize_with = "nullable")]
    pub error: Option<String>,
}

/// `POST /v1/formats` request: dump a preamble format from the project's warm directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormatRequest {
    pub protocol: ProtocolVersion,
    #[serde(deserialize_with = "safe_id")]
    pub project_id: NonZeroU64,
    pub compiler: DumpCompiler,
    pub main_path: NonEmptyString,
    /// The baseKey core computed (§6.11); the worker answers `stale` when its own differs.
    pub key: NonEmptyString,
    pub limits: JobLimits,
}

/// `POST /v1/formats` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormatResult {
    pub protocol: ProtocolVersion,
    pub key: NonEmptyString,
    pub status: FormatStatus,
    #[serde(deserialize_with = "safe_u64")]
    pub duration_ms: u64,
    pub log_tail: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn protocol_version_accepts_only_one() {
        assert_eq!(serde_json::to_value(ProtocolVersion).unwrap(), json!(1));
        assert!(serde_json::from_value::<ProtocolVersion>(json!(1)).is_ok());
        assert!(serde_json::from_value::<ProtocolVersion>(json!(2)).is_err());
        assert!(serde_json::from_value::<ProtocolVersion>(json!("1")).is_err());
    }

    #[test]
    fn protocol_enum_spellings_match_ts() {
        assert_eq!(
            serde_json::to_value(LimiterKind::SystemdRun).unwrap(),
            json!("systemd-run")
        );
        assert_eq!(
            serde_json::to_value(JobFailReason::OutputTooLarge).unwrap(),
            json!("output_too_large")
        );
        assert_eq!(
            serde_json::to_value(FormatHint::NoBeginDocument).unwrap(),
            json!("no_begin_document")
        );
        assert_eq!(
            serde_json::to_value(Artifact::Synctex).unwrap(),
            json!("output.synctex.gz")
        );
        for a in [
            Artifact::Pdf,
            Artifact::Log,
            Artifact::Synctex,
            Artifact::Blg,
            Artifact::Aux,
            Artifact::Bbl,
        ] {
            assert_eq!(serde_json::to_value(a).unwrap(), json!(a.file_name()));
        }
    }

    #[test]
    fn protocol_validated_strings() {
        let hash = "a".repeat(64);
        assert!(Sha256Hex::try_from(hash.as_str()).is_ok());
        for bad in [
            "",
            "x",
            "../x",
            &"A".repeat(64),
            &"a".repeat(63),
            &"a".repeat(65),
        ] {
            assert!(Sha256Hex::try_from(bad).is_err(), "{bad:?}");
        }
        for good in ["mgqakhhc-a1b2", "mgqakhh0-0000", "12345678901-zzzz"] {
            assert!(BuildId::try_from(good).is_ok(), "{good:?}");
        }
        for bad in [
            "x",
            "",
            "mgqakhh-a1b2",
            "mgqakhhc-a1b",
            "MGQAKHHC-A1B2",
            "mgqakhhc_a1b2",
            "../../etc-abcd",
            "mgqakhhc-a1b2-",
        ] {
            assert!(BuildId::try_from(bad).is_err(), "{bad:?}");
        }
        assert!(NonEmptyString::try_from("").is_err());
        // The wire format stays a plain string.
        let entry: ManifestEntry =
            serde_json::from_value(json!({ "path": "main.tex", "hash": hash, "size": 3 })).unwrap();
        assert_eq!(entry.hash.as_str(), hash);
        assert_eq!(
            serde_json::to_value(&entry).unwrap(),
            json!({ "path": "main.tex", "hash": hash, "size": 3 })
        );
        let bad = json!({ "path": "", "hash": hash, "size": 3 });
        assert!(serde_json::from_value::<ManifestEntry>(bad).is_err());
        let bad = json!({ "path": "a", "hash": "../x", "size": 3 });
        let err = serde_json::from_value::<ManifestEntry>(bad).unwrap_err();
        assert!(err.to_string().contains("sha256"), "{err}");
    }

    #[test]
    fn protocol_integers_stay_within_js_safe_range() {
        let limits = |timeout_ms: u64| json!({ "timeoutMs": timeout_ms, "memoryMb": 1, "cpuPercent": 1, "tasksMax": 1, "fsizeMb": 1, "tmpMb": 1, "outputMaxMb": 1 });
        assert!(serde_json::from_value::<JobLimits>(limits(MAX_SAFE_INTEGER)).is_ok());
        assert!(serde_json::from_value::<JobLimits>(limits(MAX_SAFE_INTEGER + 1)).is_err());
        let timings = |cpu: Value| json!({ "syncMs": 1, "engineMs": 1, "collectMs": 1, "totalMs": 1, "filesWritten": 1, "cpuMs": cpu, "memPeakMb": null });
        assert!(serde_json::from_value::<JobTimings>(timings(json!(null))).is_ok());
        assert!(serde_json::from_value::<JobTimings>(timings(json!(5))).is_ok());
        assert!(serde_json::from_value::<JobTimings>(timings(json!(1u64 << 60))).is_err());
        let mut missing = timings(json!(1));
        missing.as_object_mut().unwrap().remove("memPeakMb");
        assert!(serde_json::from_value::<JobTimings>(missing).is_err());
    }

    #[test]
    fn protocol_project_ids_start_at_one() {
        let limits = json!({ "timeoutMs": 1, "memoryMb": 1, "cpuPercent": 1, "tasksMax": 1, "fsizeMb": 1, "tmpMb": 1, "outputMaxMb": 1 });
        let req = |project_id: u64| {
            json!({ "protocol": 1, "projectId": project_id, "compiler": "pdflatex", "mainPath": "main.tex",
                    "key": "k", "limits": limits })
        };
        assert!(serde_json::from_value::<FormatRequest>(req(1)).is_ok());
        assert!(serde_json::from_value::<FormatRequest>(req(0)).is_err());
    }

    #[test]
    fn protocol_nullable_fields_must_be_present() {
        let full = json!({ "state": "used", "key": null, "hint": null });
        assert!(serde_json::from_value::<FormatReport>(full).is_ok());
        let missing = json!({ "state": "used", "key": null });
        assert!(serde_json::from_value::<FormatReport>(missing).is_err());
    }
}
