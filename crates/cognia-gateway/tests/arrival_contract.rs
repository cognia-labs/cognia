//! The open-arrival bench's support code (ADR-0259 §9, §10): the contract
//! readers against the committed fixtures and the JSON Schemas, the arrival
//! math and scheduler, the provider stub, the gateway refusal
//! classification, and a short real run whose report must match the schema.

#[path = "../benches/support/arrival.rs"]
mod arrival;
#[path = "../benches/support/client.rs"]
mod client;
#[path = "../benches/support/gateway_fixture.rs"]
#[allow(dead_code)]
mod gateway_fixture;
#[path = "../benches/support/latency.rs"]
mod latency;
#[path = "../benches/support/load_contract.rs"]
#[allow(dead_code)]
mod load_contract;
#[path = "../benches/support/load_report.rs"]
#[allow(dead_code)]
mod load_report;
#[path = "../benches/support/responses.rs"]
#[allow(dead_code)]
mod responses;
#[path = "../benches/support/stats.rs"]
#[allow(dead_code)]
mod stats;
#[path = "../benches/support/upstream.rs"]
mod upstream;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use arrival::{
    plan_arrivals, run_arrivals, stage_offsets, stage_time_of_count, ArrivalRun, PlannedArrival,
    Sent, StageCounts,
};
use client::{load_client, observe, RequestSpec};
use gateway_fixture::{request_body, start_gateway, SnapshotScale};
use load_contract::{
    load_scenario, protocol_load_dir, ArrivalProcess, Distribution, DistributionBucket,
    GatewayLimits, GatewayPath, LoadedScenario, ProviderFaults, ProviderProfile, Runner, Stage,
};
use load_report::{build_report, environment, ReportContext};
use responses::{Observation, Outcome, Protocol};
use upstream::{plan_request, start_provider_stub, Answer};

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(path).expect("read fixture")).expect("fixture is JSON")
}

fn schema(name: &str) -> jsonschema::Validator {
    jsonschema::validator_for(&read_json(&protocol_load_dir().join(name)))
        .unwrap_or_else(|error| panic!("{name} is a valid schema: {error}"))
}

fn schema_errors(validator: &jsonschema::Validator, instance: &Value) -> Vec<String> {
    validator
        .iter_errors(instance)
        .map(|error| format!("{} {error}", error.instance_path()))
        .collect()
}

fn json_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .expect("read fixture directory")
        .map(|entry| entry.expect("directory entry").path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "json")
        })
        .collect();
    files.sort();
    files
}

fn no_faults() -> ProviderFaults {
    ProviderFaults {
        rate_limit_share: 0.0,
        server_error_share: 0.0,
        cut_share: 0.0,
        stall_share: 0.0,
        retry_after_seconds: 3,
    }
}

fn fast_profile() -> ProviderProfile {
    serde_json::from_value(read_json(
        &protocol_load_dir().join("provider-profiles/synthetic-fast.json"),
    ))
    .expect("synthetic-fast parses")
}

// ---- contract ------------------------------------------------------------------

#[test]
fn committed_scenarios_and_profiles_match_the_schemas_and_load() {
    let scenario_schema = schema("scenario.schema.json");
    let profile_schema = schema("provider-profile.schema.json");
    let scenarios = json_files(&protocol_load_dir().join("scenarios"));
    assert!(!scenarios.is_empty());
    for file in &scenarios {
        assert_eq!(
            schema_errors(&scenario_schema, &read_json(file)),
            Vec::<String>::new(),
            "{}",
            file.display()
        );
        let loaded =
            load_scenario(file, &protocol_load_dir()).unwrap_or_else(|problem| panic!("{problem}"));
        assert_eq!(
            Some(loaded.scenario.name.as_str()),
            file.file_stem().and_then(|stem| stem.to_str())
        );
        assert_eq!(loaded.digest.len(), 64);
    }
    for file in json_files(&protocol_load_dir().join("provider-profiles")) {
        assert_eq!(
            schema_errors(&profile_schema, &read_json(&file)),
            Vec::<String>::new(),
            "{}",
            file.display()
        );
        let profile: ProviderProfile =
            serde_json::from_value(read_json(&file)).expect("profile parses");
        assert!(load_contract::profile_problems(&profile).is_empty());
    }
}

fn quick_scenario() -> Value {
    read_json(&protocol_load_dir().join("scenarios/gateway-quick.json"))
}

fn write_scenario(dir: &Path, value: &Value) -> PathBuf {
    let file = dir.join("scenario.json");
    std::fs::write(&file, serde_json::to_vec(value).expect("serialize")).expect("write scenario");
    file
}

#[test]
fn unknown_fields_duplicate_stages_and_missing_profiles_are_refused() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut extra = quick_scenario();
    extra["burst"] = json!({});
    let error = load_scenario(&write_scenario(dir.path(), &extra), &protocol_load_dir())
        .err()
        .expect("unknown field refused");
    assert!(error.contains("unknown field"), "{error}");

    let mut twice = quick_scenario();
    twice["stages"][1]["name"] = twice["stages"][0]["name"].clone();
    let error = load_scenario(&write_scenario(dir.path(), &twice), &protocol_load_dir())
        .err()
        .expect("duplicate refused");
    assert!(error.contains("stage \"warmup\" is named twice"), "{error}");

    let mut faults = quick_scenario();
    faults["provider"]["faults"]["cutShare"] = json!(0.7);
    faults["provider"]["faults"]["stallShare"] = json!(0.4);
    let error = load_scenario(&write_scenario(dir.path(), &faults), &protocol_load_dir())
        .err()
        .expect("fault shares above 1 refused");
    assert!(error.contains("more than 1"), "{error}");

    let mut missing = quick_scenario();
    missing["provider"]["profile"] = json!("not-there");
    let error = load_scenario(&write_scenario(dir.path(), &missing), &protocol_load_dir())
        .err()
        .expect("missing profile refused");
    assert!(
        error.contains("provider profile \"not-there\" does not exist"),
        "{error}"
    );
}

#[test]
fn a_network_profile_names_unique_toxics_and_real_stages_and_only_on_a_host() {
    let dir = tempfile::tempdir().expect("tempdir");
    let weak = || -> serde_json::Value {
        serde_json::from_str(
            &std::fs::read_to_string(protocol_load_dir().join("scenarios/host-weak-network.json"))
                .expect("read host-weak-network"),
        )
        .expect("parse host-weak-network")
    };
    let loaded = load_scenario(&write_scenario(dir.path(), &weak()), &protocol_load_dir())
        .expect("host-weak-network loads");
    let network = loaded.scenario.network.expect("a network profile");
    assert_eq!(network.toxics.len(), 5);
    assert_eq!(network.toxics[2].stages(), ["slow-link".to_string()]);

    let mut twice = weak();
    twice["network"]["toxics"][1]["name"] = twice["network"]["toxics"][0]["name"].clone();
    twice["network"]["toxics"][2]["stages"] = json!(["nowhere"]);
    let error = load_scenario(&write_scenario(dir.path(), &twice), &protocol_load_dir())
        .err()
        .expect("duplicate toxic refused");
    assert!(
        error.contains("toxic \"slow-up\" is named twice"),
        "{error}"
    );
    assert!(
        error.contains("toxic \"narrow\" names no stage \"nowhere\""),
        "{error}"
    );

    let mut crossed = weak();
    crossed["network"]["toxics"][2]["latencyMs"] = json!(5);
    let error = load_scenario(&write_scenario(dir.path(), &crossed), &protocol_load_dir())
        .err()
        .expect("another kind's attribute refused");
    assert!(error.contains("unknown field"), "{error}");

    let mut gateway = quick_scenario();
    gateway["network"] = weak()["network"].clone();
    let error = load_scenario(&write_scenario(dir.path(), &gateway), &protocol_load_dir())
        .err()
        .expect("a gateway scenario with a network refused");
    assert!(error.contains("no network to shape"), "{error}");
}

// ---- arrival math --------------------------------------------------------------

fn flat(rate: f64, duration_ms: u64) -> Stage {
    Stage {
        name: "flat".into(),
        duration_ms,
        rate_per_second: rate,
        ramp_from_per_second: None,
        judged: true,
    }
}

fn seeded() -> rand::rngs::StdRng {
    <rand::rngs::StdRng as rand::SeedableRng>::seed_from_u64(42)
}

#[test]
fn a_flat_constant_stage_plans_rate_times_duration_mid_interval() {
    let offsets = stage_offsets(&flat(50.0, 2_000), ArrivalProcess::Constant, &mut seeded());
    assert_eq!(offsets.len(), 100);
    assert!((offsets[0] - 10.0).abs() < 1e-9);
    for pair in offsets.windows(2) {
        assert!((pair[1] - pair[0] - 20.0).abs() < 1e-9);
    }
}

#[test]
fn a_ramp_from_zero_plans_its_integral_and_packs_toward_the_end() {
    let stage = Stage {
        ramp_from_per_second: Some(0.0),
        ..flat(100.0, 1_000)
    };
    assert_eq!(stage.expected_arrivals(), 50.0);
    let offsets = stage_offsets(&stage, ArrivalProcess::Constant, &mut seeded());
    assert_eq!(offsets.len(), 50);
    let first_gap = offsets[1] - offsets[0];
    let last_gap = offsets[49] - offsets[48];
    assert!(last_gap < first_gap / 4.0, "{first_gap} → {last_gap}");
}

#[test]
fn the_inverse_cumulative_count_answers_none_past_the_stage() {
    assert_eq!(stage_time_of_count(0.0, 10.0, 10.0, 1_000.0), Some(0.0));
    assert!((stage_time_of_count(5.0, 10.0, 10.0, 1_000.0).unwrap() - 500.0).abs() < 1e-9);
    assert_eq!(stage_time_of_count(10.5, 10.0, 10.0, 1_000.0), None);
    assert_eq!(stage_time_of_count(1.0, 0.0, 0.0, 1_000.0), None);
    assert_eq!(stage_time_of_count(60.0, 100.0, 0.0, 1_000.0), None);
}

/// The same literals are pinned in `scripts/load/lib/arrival.test.ts`: the
/// constant process plans identical times in both runners. (A Poisson plan
/// agrees only in distribution: the PRNGs differ.)
#[test]
fn the_constant_plan_matches_the_node_runner() {
    let ramp = Stage {
        ramp_from_per_second: Some(20.0),
        ..flat(100.0, 1_000)
    };
    let offsets = stage_offsets(&ramp, ArrivalProcess::Constant, &mut seeded());
    assert_eq!(offsets.len(), 60);
    let pinned = [
        (0, 23.861278752583054),
        (1, 66.22776601683793),
        (2, 103.55339059327376),
        (58, 984.9089035228469),
        (59, 994.9899597988732),
    ];
    for (index, at_ms) in pinned {
        assert!(
            (offsets[index] - at_ms).abs() < 1e-9,
            "{index}: {}",
            offsets[index]
        );
    }

    let overload = load_scenario(
        &protocol_load_dir().join("scenarios/gateway-overload.json"),
        &protocol_load_dir(),
    )
    .expect("scenario loads")
    .scenario;
    let plan = plan_arrivals(&overload);
    let per_stage: Vec<usize> = (0..overload.stages.len())
        .map(|stage| {
            plan.iter()
                .filter(|arrival| arrival.stage_index == stage)
                .count()
        })
        .collect();
    assert_eq!(per_stage, vec![300, 12_000, 600]);
    assert_eq!(
        (plan[0].at_ms, plan[1].at_ms, plan[plan.len() - 1].at_ms),
        (50.0, 150.0, 149_950.0)
    );
}

#[test]
fn a_poisson_stage_plans_about_its_mean_and_repeats_by_seed() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut value = quick_scenario();
    value["arrival"]["process"] = json!("poisson");
    value["stages"] =
        json!([{ "name": "only", "durationMs": 10000, "ratePerSecond": 100, "judged": true }]);
    let scenario = load_scenario(&write_scenario(dir.path(), &value), &protocol_load_dir())
        .expect("scenario loads")
        .scenario;
    let first = plan_arrivals(&scenario);
    // Mean 1000, σ ≈ 31.6: four sigma either way.
    assert!(first.len().abs_diff(1_000) < 127, "{}", first.len());
    assert!(first.windows(2).all(|pair| pair[1].at_ms >= pair[0].at_ms));
    assert_eq!(first, plan_arrivals(&scenario));
    let mut other = scenario.clone();
    other.seed += 1;
    assert_ne!(first, plan_arrivals(&other));
}

fn arrival_at(at_ms: f64, index: usize) -> PlannedArrival {
    PlannedArrival {
        index,
        stage_index: 0,
        at_ms,
    }
}

#[tokio::test(start_paused = true)]
async fn an_arrival_with_no_free_slot_is_dropped_not_delayed() {
    let run = run_arrivals(
        vec![
            arrival_at(0.0, 0),
            arrival_at(10.0, 1),
            arrival_at(20.0, 2),
            arrival_at(60.0, 3),
        ],
        1,
        1,
        |_| tokio::time::sleep(Duration::from_millis(50)),
    )
    .await;
    assert_eq!(
        run.stages,
        vec![StageCounts {
            planned: 4,
            sent: 2,
            dropped: 2,
            peak_in_flight: 1
        }]
    );
    assert_eq!(
        run.sent
            .iter()
            .map(|item| item.arrival.index)
            .collect::<Vec<_>>(),
        vec![0, 3]
    );
    assert!(run.sent.iter().all(|item| item.lag == Duration::ZERO));
}

// ---- provider stub -------------------------------------------------------------

#[test]
fn a_distribution_draw_stays_inside_the_chosen_bucket() {
    let distribution = Distribution {
        buckets: vec![
            DistributionBucket {
                lower: 0.0,
                upper: 10.0,
                count: 1,
            },
            DistributionBucket {
                lower: 10.0,
                upper: 20.0,
                count: 3,
            },
        ],
    };
    assert_eq!(distribution.draw(0.0, 0.5), 5.0);
    assert_eq!(distribution.draw(0.24, 0.0), 0.0);
    assert_eq!(distribution.draw(0.25, 0.0), 10.0);
    assert!(distribution.draw(0.999_999, 0.999_999) < 20.0);
}

#[test]
fn fault_shares_pick_answers_and_draws_repeat_by_seed() {
    let profile = fast_profile();
    let all_limited = ProviderFaults {
        rate_limit_share: 1.0,
        ..no_faults()
    };
    assert!((0..100).all(
        |request| plan_request(&profile, &all_limited, 1, request).answer == Answer::RateLimit
    ));
    let quarters = ProviderFaults {
        rate_limit_share: 0.25,
        server_error_share: 0.25,
        cut_share: 0.25,
        stall_share: 0.25,
        retry_after_seconds: 1,
    };
    let mut counts = std::collections::HashMap::new();
    for request in 0..4_000 {
        *counts
            .entry(format!(
                "{:?}",
                plan_request(&profile, &quarters, 3, request).answer
            ))
            .or_insert(0) += 1;
    }
    for answer in ["RateLimit", "ServerError", "Cut", "Stall"] {
        let count = counts[answer];
        assert!((850..1_150).contains(&count), "{answer}: {count}");
    }
    assert!(!counts.contains_key("Normal"));
    let plan = plan_request(&profile, &no_faults(), 5, 17);
    assert_eq!(plan, plan_request(&profile, &no_faults(), 5, 17));
    assert!((4..=16).contains(&plan.tokens()), "{}", plan.tokens());
    assert!(
        plan.first_token >= Duration::from_millis(1)
            && plan.first_token <= Duration::from_millis(5)
    );
}

fn direct(address: std::net::SocketAddr) -> RequestSpec {
    RequestSpec {
        url: format!("http://{address}/v1/chat/completions"),
        body: request_body(GatewayPath::StreamingOpenai, 512, 16),
        gateway_auth: false,
        protocol: Protocol::OpenAiStream,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_stub_streams_normally_and_answers_each_fault() {
    let client = load_client(8);
    let normal = start_provider_stub(fast_profile(), no_faults(), 1).await;
    let completed = observe(
        &client,
        &direct(normal.address),
        Some(Duration::from_secs(5)),
    )
    .await;
    assert_eq!(completed.outcome, Outcome::Completed);
    assert!(completed.ttft_ms.is_some());
    assert!(
        completed.ttft_ms.unwrap() >= 1.0,
        "first token waits its draw"
    );

    let limited = start_provider_stub(
        fast_profile(),
        ProviderFaults {
            rate_limit_share: 1.0,
            ..no_faults()
        },
        1,
    )
    .await;
    let response = client
        .post(direct(limited.address).url)
        .json(&request_body(GatewayPath::StreamingOpenai, 512, 16))
        .send()
        .await
        .expect("stub answers");
    assert_eq!(response.status().as_u16(), 429);
    assert_eq!(response.headers()["retry-after"], "3");
    // The stub's own 429 is an upstream error, never a gateway refusal.
    let outcome = observe(&client, &direct(limited.address), None)
        .await
        .outcome;
    assert_eq!(outcome, Outcome::NonSuccessStatus);

    let failing = start_provider_stub(
        fast_profile(),
        ProviderFaults {
            server_error_share: 1.0,
            ..no_faults()
        },
        1,
    )
    .await;
    let failed = observe(&client, &direct(failing.address), None).await;
    assert_eq!(
        (failed.outcome, failed.status),
        (Outcome::NonSuccessStatus, Some(500))
    );

    let cut = start_provider_stub(
        fast_profile(),
        ProviderFaults {
            cut_share: 1.0,
            ..no_faults()
        },
        1,
    )
    .await;
    let cut_off = observe(&client, &direct(cut.address), Some(Duration::from_secs(5))).await;
    assert_ne!(cut_off.outcome, Outcome::Completed);

    let stall = start_provider_stub(
        fast_profile(),
        ProviderFaults {
            stall_share: 1.0,
            ..no_faults()
        },
        1,
    )
    .await;
    let stalled = observe(
        &client,
        &direct(stall.address),
        Some(Duration::from_millis(300)),
    )
    .await;
    assert_eq!(stalled.outcome, Outcome::Timeout);
    stall.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn upstream_faults_through_the_gateway_never_count_as_completed() {
    let client = load_client(8);
    let paths = [
        GatewayPath::BufferedOpenai,
        GatewayPath::StreamingOpenai,
        GatewayPath::StreamingTranslatedAnthropic,
    ];
    let faults = [
        (
            "rate-limit",
            ProviderFaults {
                rate_limit_share: 1.0,
                ..no_faults()
            },
        ),
        (
            "server-error",
            ProviderFaults {
                server_error_share: 1.0,
                ..no_faults()
            },
        ),
        (
            "cut",
            ProviderFaults {
                cut_share: 1.0,
                ..no_faults()
            },
        ),
        (
            "stall",
            ProviderFaults {
                stall_share: 1.0,
                ..no_faults()
            },
        ),
    ];
    for (fault, shares) in faults {
        let stub = start_provider_stub(fast_profile(), shares, 1).await;
        let gateway =
            start_gateway(stub.address, SnapshotScale::Small, &limits(1_000_000, 0)).await;
        for path in paths {
            let spec = RequestSpec {
                url: format!("http://127.0.0.1:{}{}", gateway.port, path.gateway_path()),
                body: request_body(path, 512, 16),
                gateway_auth: true,
                protocol: path.gateway_protocol(),
            };
            let seen = observe(&client, &spec, Some(Duration::from_millis(500))).await;
            let case = format!("{fault} on {}", path.name());
            assert_ne!(seen.outcome, Outcome::Completed, "{case}");
            match fault {
                // The upstream's own 429 is relayed as an upstream failure,
                // never as one of the gateway's refusals.
                "rate-limit" | "server-error" => {
                    assert_eq!(seen.outcome, Outcome::NonSuccessStatus, "{case}");
                }
                "stall" => assert_eq!(seen.outcome, Outcome::Timeout, "{case}"),
                _ => {}
            }
        }
        stub.shutdown();
    }
}

// ---- gateway refusals ----------------------------------------------------------

fn limits(rate_limit_per_min: u32, max_concurrent_per_key: u32) -> GatewayLimits {
    GatewayLimits {
        rate_limit_per_min,
        max_concurrent_per_key,
        max_concurrent_per_upstream_key: 0,
        concurrency_wait_ms: 0,
    }
}

fn through(port: u16) -> RequestSpec {
    RequestSpec {
        url: format!("http://127.0.0.1:{port}/v1/chat/completions"),
        body: request_body(GatewayPath::StreamingOpenai, 512, 16),
        gateway_auth: true,
        protocol: Protocol::OpenAiStream,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_gateways_own_refusals_are_classified_by_reason() {
    let client = load_client(8);

    // A full per-key concurrency slot: the first request stalls upstream.
    let stall = start_provider_stub(
        fast_profile(),
        ProviderFaults {
            stall_share: 1.0,
            ..no_faults()
        },
        1,
    )
    .await;
    let capped = start_gateway(stall.address, SnapshotScale::Small, &limits(1_000_000, 1)).await;
    let holder = {
        let client = client.clone();
        let spec = through(capped.port);
        tokio::spawn(async move { observe(&client, &spec, Some(Duration::from_secs(10))).await })
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while stall.requests() == 0 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the first request reached the stub"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let refused = observe(&client, &through(capped.port), Some(Duration::from_secs(5))).await;
    assert_eq!(
        (refused.outcome, refused.status),
        (Outcome::RejectedCapacity, Some(429))
    );
    stall.shutdown();
    holder.abort();

    // A one-request-per-minute budget.
    let normal = start_provider_stub(fast_profile(), no_faults(), 1).await;
    let limited = start_gateway(normal.address, SnapshotScale::Small, &limits(1, 0)).await;
    let first = observe(
        &client,
        &through(limited.port),
        Some(Duration::from_secs(5)),
    )
    .await;
    assert_eq!(first.outcome, Outcome::Completed);
    let second = observe(
        &client,
        &through(limited.port),
        Some(Duration::from_secs(5)),
    )
    .await;
    assert_eq!(
        (second.outcome, second.status),
        (Outcome::RejectedRateLimit, Some(429))
    );
}

// ---- report --------------------------------------------------------------------

fn short_quick(dir: &Path) -> LoadedScenario {
    let mut value = quick_scenario();
    value["stages"] = json!([
        { "name": "warmup", "durationMs": 200, "ratePerSecond": 20, "judged": false },
        { "name": "steady", "durationMs": 500, "ratePerSecond": 40, "judged": true }
    ]);
    load_scenario(&write_scenario(dir, &value), &protocol_load_dir()).expect("scenario loads")
}

fn context() -> ReportContext {
    ReportContext {
        runner: Runner {
            kind: "gateway-bench",
            commit: None,
            colocated: true,
            build_profile: "dev",
        },
        environment: environment(),
        started_at: "2026-11-23T10:00:00Z".into(),
        finished_at: "2026-11-23T10:00:01Z".into(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_short_run_reports_every_arrival_and_matches_the_schema() {
    let dir = tempfile::tempdir().expect("tempdir");
    let loaded = short_quick(dir.path());
    let stub = start_provider_stub(loaded.profile.clone(), no_faults(), loaded.scenario.seed).await;
    let gateway = start_gateway(stub.address, SnapshotScale::Small, &limits(1_000_000, 0)).await;
    let client = load_client(8);
    let spec = Arc::new(through(gateway.port));
    let run = run_arrivals(
        plan_arrivals(&loaded.scenario),
        loaded.scenario.stages.len(),
        loaded.scenario.max_in_flight,
        |_| {
            let client = client.clone();
            let spec = Arc::clone(&spec);
            async move { observe(&client, &spec, Some(Duration::from_secs(10))).await }
        },
    )
    .await;
    let report = build_report(&loaded, &run, context());
    let value = serde_json::to_value(&report).expect("report serializes");
    assert_eq!(
        schema_errors(&schema("report.schema.json"), &value),
        Vec::<String>::new()
    );

    assert_eq!(report.stages.len(), 2);
    assert_eq!(report.stages[0].window.counts.planned, 4);
    assert_eq!(report.stages[1].window.counts.planned, 20);
    for stage in &report.stages {
        let counts = &stage.window.counts;
        assert_eq!(counts.planned, counts.sent + counts.dropped);
        assert_eq!(counts.completed, counts.sent, "{:?}", stage.window.outcomes);
    }
    assert_eq!(report.total.counts.planned, 24);
    assert!(report.valid, "{:?}", report.invalid_reasons);
    assert!(report
        .total
        .first_text_us
        .as_ref()
        .is_some_and(|latency| latency.count == 24));
    assert!(report.total.inter_text_us.is_some());
    assert_eq!(report.provider_profile.source, "synthetic");
    assert!(report.environment.logical_cpus >= 1);
}

fn observation(outcome: Outcome) -> Observation {
    Observation {
        outcome,
        status: Some(200),
        ttfb_ms: Some(1.0),
        ttft_ms: Some(2.0),
        inter_text_ms: vec![1.0],
        completion_ms: 3.0,
        response_bytes: 10,
    }
}

#[test]
fn a_run_that_measured_the_generator_says_why() {
    let dir = tempfile::tempdir().expect("tempdir");
    let loaded = short_quick(dir.path());
    let sent = (0..90)
        .map(|index| Sent {
            arrival: PlannedArrival {
                index,
                stage_index: 1,
                at_ms: index as f64,
            },
            lag: Duration::from_millis(120),
            value: observation(Outcome::Completed),
        })
        .collect();
    let run = ArrivalRun {
        stages: vec![
            StageCounts::default(),
            StageCounts {
                planned: 100,
                sent: 90,
                dropped: 10,
                peak_in_flight: 9,
            },
        ],
        sent,
    };
    let report = build_report(&loaded, &run, context());
    assert!(!report.valid);
    assert_eq!(
        report.invalid_reasons.len(),
        2,
        "{:?}",
        report.invalid_reasons
    );
    assert!(report.invalid_reasons[0].contains("dropped 10 of 100"));
    assert!(report.invalid_reasons[1].contains("send lag p99"));
    let value = serde_json::to_value(&report).expect("report serializes");
    assert_eq!(
        schema_errors(&schema("report.schema.json"), &value),
        Vec::<String>::new()
    );
}

#[test]
fn goodput_counts_only_completions_within_both_thresholds() {
    let dir = tempfile::tempdir().expect("tempdir");
    let loaded = short_quick(dir.path());
    // gateway-quick: first text within 500 ms, completion within 2000 ms.
    let mut slow_text = observation(Outcome::Completed);
    slow_text.ttft_ms = Some(600.0);
    let mut slow_end = observation(Outcome::Completed);
    slow_end.completion_ms = 2_500.0;
    let mut failed = observation(Outcome::StreamError);
    failed.ttft_ms = None;
    let sent = [observation(Outcome::Completed), slow_text, slow_end, failed]
        .into_iter()
        .enumerate()
        .map(|(index, value)| Sent {
            arrival: PlannedArrival {
                index,
                stage_index: 1,
                at_ms: 0.0,
            },
            lag: Duration::ZERO,
            value,
        })
        .collect();
    let run = ArrivalRun {
        stages: vec![
            StageCounts::default(),
            StageCounts {
                planned: 4,
                sent: 4,
                dropped: 0,
                peak_in_flight: 4,
            },
        ],
        sent,
    };
    let steady = &build_report(&loaded, &run, context()).stages[1].window;
    assert_eq!(steady.counts.completed, 3);
    // 1 good completion over the 0.5 s stage.
    assert_eq!(steady.goodput_per_second, 2.0);
    assert_eq!(steady.completed_per_second, 6.0);
    assert_eq!(steady.outcomes["stream-error"], 1);
}
