//! labtex-worker: the compile executor of ARCH §6. The binary (`main.rs`) is a thin shell around this
//! library so that integration tests (`tests/`) can drive the same code: start the HTTP API on a free
//! port, run jobs through the sandbox, and compare command lines with golden files.
//!
//! Module map (ARCH §6.1):
//!
//! | module | role |
//! |---|---|
//! | [`api`] | axum routes `/v1/*`, Bearer check, slots, 409/503, graceful shutdown |
//! | [`boot`] | startup shared by `serve` and `selftest` |
//! | [`job`] | one compile job / one format dump end to end |
//! | [`workdir`] | warm directories: incremental sync, `aux-good`, eviction (§6.7) |
//! | [`fsx`] | file operations that never follow symlinks (§6.7) |
//! | [`collect`] | artifacts into `buildsDir`, quick log scan (§6.12) |
//! | [`fmt`] | preamble split, format cache, fallback rules (§6.11) |
//! | [`engine`] | command lines of texlive / tectonic / fake, derived main file (§6.8) |
//! | [`sandbox`] | bwrap argv, limiter, `pre_exec`, running one sandboxed command (§6.9, §6.10) |
//! | [`fake_tex`] | the fake engine itself (§6.15) |
//! | [`selftest`] | the 8 checks of §10.1 |
//! | [`warm`] | `tectonic-argv`, the sandboxed tectonic argv for `scripts/warm-tectonic.mjs` |
//! | [`protocol`] | WP0's frozen serde types (§6.6) |

pub mod api;
pub mod boot;
pub mod collect;
pub mod config;
pub mod engine;
pub mod fake_tex;
pub mod fmt;
pub mod fsx;
pub mod job;
pub mod paths;
pub mod protocol;
pub mod sandbox;
pub mod selftest;
pub mod tex;
pub mod util;
pub mod warm;
pub mod workdir;
