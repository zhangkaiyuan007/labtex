//! Contract test for the core <-> worker protocol (ARCH §6.6, §9.1): every sample message in
//! `fixtures/protocol/*.json` must deserialize into its `protocol.rs` type and serialize back to a value
//! equal to the original JSON. The TS side parses the same files with zod
//! (`packages/shared/src/worker-protocol.test.ts`), so both mirrors are pinned to one set of samples.
//!
//! Fixture names are `<kebab-case type>.<variant>.json`, e.g. `job-result.timeout.json`.

#[allow(dead_code)]
#[path = "../src/protocol.rs"]
mod protocol;

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use protocol::{FormatRequest, FormatResult, JobRequest, JobResult, WorkerHealth};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

const TYPES: [&str; 5] = [
    "worker-health",
    "job-request",
    "job-result",
    "format-request",
    "format-result",
];

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/protocol")
}

/// All fixtures, grouped by type prefix, as (file name, parsed JSON).
fn fixtures() -> BTreeMap<String, Vec<(String, Value)>> {
    let mut by_type: BTreeMap<String, Vec<(String, Value)>> = BTreeMap::new();
    for entry in fs::read_dir(fixtures_dir()).expect("fixtures/protocol exists") {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if !name.ends_with(".json") {
            continue;
        }
        let ty = name.split('.').next().unwrap().to_owned();
        let json: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap())
            .unwrap_or_else(|e| panic!("{name}: not JSON: {e}"));
        by_type.entry(ty).or_default().push((name, json));
    }
    by_type
}

fn round_trip<T: DeserializeOwned + Serialize>(name: &str, original: &Value) -> Result<(), String> {
    let typed: T = serde_json::from_value(original.clone())
        .map_err(|e| format!("{name}: does not deserialize: {e}"))?;
    let back =
        serde_json::to_value(&typed).map_err(|e| format!("{name}: does not serialize: {e}"))?;
    if &back != original {
        return Err(format!(
            "{name}: round trip changed the message\n  original: {original}\n  back:     {back}"
        ));
    }
    Ok(())
}

fn check(ty: &str, name: &str, json: &Value) -> Result<(), String> {
    match ty {
        "worker-health" => round_trip::<WorkerHealth>(name, json),
        "job-request" => round_trip::<JobRequest>(name, json),
        "job-result" => round_trip::<JobResult>(name, json),
        "format-request" => round_trip::<FormatRequest>(name, json),
        "format-result" => round_trip::<FormatResult>(name, json),
        other => Err(format!("{name}: unknown message type prefix {other:?}")),
    }
}

#[test]
fn protocol_fixtures_round_trip() {
    let all = fixtures();
    for ty in TYPES {
        assert!(
            all.contains_key(ty),
            "no fixture for {ty}: add fixtures/protocol/{ty}.<variant>.json"
        );
    }
    let failures: Vec<String> = all
        .iter()
        .flat_map(|(ty, files)| files.iter().map(move |(name, json)| check(ty, name, json)))
        .filter_map(Result::err)
        .collect();
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn protocol_rejects_unknown_fields() {
    for (ty, files) in fixtures() {
        for (name, json) in files {
            let mut extra = json.clone();
            extra
                .as_object_mut()
                .unwrap()
                .insert("unexpected".into(), Value::Bool(true));
            assert!(
                check(&ty, &name, &extra).is_err(),
                "{name}: an unknown top-level field was accepted"
            );
        }
    }
    // …also inside nested objects.
    let (_, mut job) = fixtures()["job-request"][0].clone();
    job["limits"]
        .as_object_mut()
        .unwrap()
        .insert("gpuMb".into(), Value::from(1));
    assert!(check("job-request", "job-request(limits.gpuMb)", &job).is_err());
}

#[test]
fn protocol_rejects_missing_nullable_and_wrong_version() {
    let (_, result) = fixtures()["job-result"][0].clone();

    let mut missing = result.clone();
    missing.as_object_mut().unwrap().remove("reason");
    assert!(
        check("job-result", "job-result(-reason)", &missing).is_err(),
        "a missing nullable field was accepted"
    );

    let mut v2 = result.clone();
    v2["protocol"] = Value::from(2);
    assert!(
        check("job-result", "job-result(protocol 2)", &v2).is_err(),
        "protocol 2 was accepted"
    );

    let mut bad_enum = result;
    bad_enum["status"] = Value::from("done");
    assert!(check("job-result", "job-result(status done)", &bad_enum).is_err());
}
