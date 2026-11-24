//! Open-arrival load through the in-process gateway (ADR-0259 §10, audit F17).
//!
//! Requests are planned by time from a scenario under `protocol/load/scenarios/`
//! and sent whether or not earlier ones finished; an arrival with no free
//! generator slot is dropped and counted. The upstream is a slow streaming
//! stub timed by the scenario's provider profile, with faults mixed in, and
//! the gateway runs with the scenario's own rate and concurrency limits. The
//! report follows `protocol/load/report.schema.json`.
//!
//! ```text
//! cargo bench --profile dev -p cognia-gateway --bench gateway_arrival -- --quick
//! cargo bench -p cognia-gateway --bench gateway_arrival -- --scenario protocol/load/scenarios/gateway-step.json
//! ```
//!
//! Generator and gateway share one process and machine, so the report is
//! always marked colocated: it compares gateway builds and limits, it is not
//! a capacity claim (ADR-0259 §12). `gateway_e2e` stays the closed-loop
//! proxy-overhead baseline.

#[path = "support/arrival.rs"]
mod arrival;
#[path = "support/client.rs"]
mod client;
#[path = "support/gateway_fixture.rs"]
#[allow(dead_code)]
mod gateway_fixture;
#[path = "support/latency.rs"]
mod latency;
#[path = "support/load_contract.rs"]
#[allow(dead_code)]
mod load_contract;
#[path = "support/load_report.rs"]
mod load_report;
#[path = "support/responses.rs"]
#[allow(dead_code)]
mod responses;
#[path = "support/stats.rs"]
#[allow(dead_code)]
mod stats;
#[path = "support/upstream.rs"]
#[allow(dead_code)]
mod upstream;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use arrival::{plan_arrivals, run_arrivals};
use client::{load_client, observe, RequestSpec};
use gateway_fixture::{request_body, start_gateway, SnapshotScale};
use load_contract::{load_scenario, protocol_load_dir, Runner, Workload};
use load_report::{build_report, environment, head_commit, ReportContext};
use upstream::start_provider_stub;

struct Args {
    scenario: PathBuf,
    output: Option<PathBuf>,
}

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("gateway crate must live under workspace/crates")
}

impl Args {
    fn parse() -> Self {
        let mut scenario = None;
        let mut output = None;
        let mut args = std::env::args().skip(1);
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--scenario" => {
                    scenario = Some(PathBuf::from(
                        args.next().expect("--scenario requires a path"),
                    ));
                }
                "--output" => {
                    output = Some(PathBuf::from(
                        args.next().expect("--output requires a path"),
                    ));
                }
                "--quick" => {
                    scenario = Some(protocol_load_dir().join("scenarios/gateway-quick.json"))
                }
                "--bench" => {}
                other => panic!("unknown gateway_arrival argument: {other}"),
            }
        }
        let scenario = scenario
            .map(|path| {
                if path.is_absolute() {
                    path
                } else {
                    workspace_root().join(path)
                }
            })
            .unwrap_or_else(|| protocol_load_dir().join("scenarios/gateway-quick.json"));
        Self { scenario, output }
    }
}

fn describe(name: &str, window: &load_contract::Window) -> String {
    let p95 = |latency: &Option<load_contract::Latency>| {
        latency
            .as_ref()
            .and_then(|latency| latency.p95)
            .map(|quantile| {
                format!(
                    "{}{:.1} ms",
                    if quantile.at_least { "≥" } else { "" },
                    quantile.us / 1_000.0
                )
            })
            .unwrap_or_else(|| "—".into())
    };
    format!(
        "{name}: planned {} sent {} dropped {} completed {} | first text p95 {} | completion p95 {} | goodput {:.1}/s | {:?}",
        window.counts.planned,
        window.counts.sent,
        window.counts.dropped,
        window.counts.completed,
        p95(&window.first_text_us),
        p95(&window.completion_us),
        window.goodput_per_second,
        window.outcomes,
    )
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let args = Args::parse();
    let loaded = load_scenario(&args.scenario, &protocol_load_dir())
        .unwrap_or_else(|problem| panic!("invalid scenario: {problem}"));
    let scenario = &loaded.scenario;
    let Workload::GatewayRequest {
        path,
        request_bytes,
        max_tokens,
        gateway,
    } = &scenario.workload
    else {
        panic!(
            "{} is a {} scenario: the Host capacity runner runs it (node scripts/load/host-capacity/run.ts), not this bench",
            scenario.name,
            scenario.workload.kind()
        );
    };
    let stub = start_provider_stub(
        loaded.profile.clone(),
        scenario.provider.faults.clone(),
        scenario.seed,
    )
    .await;
    let fixture = start_gateway(stub.address, SnapshotScale::Small, gateway).await;
    let client = load_client(scenario.max_in_flight.min(1_024));
    let spec = Arc::new(RequestSpec {
        url: format!("http://127.0.0.1:{}{}", fixture.port, path.gateway_path()),
        body: request_body(*path, *request_bytes, *max_tokens),
        gateway_auth: true,
        protocol: path.gateway_protocol(),
    });
    let timeout = Duration::from_millis(scenario.request_timeout_ms);
    let arrivals = plan_arrivals(scenario);
    eprintln!(
        "{}: {} arrivals planned over {} stages, provider {} ({})",
        scenario.name,
        arrivals.len(),
        scenario.stages.len(),
        loaded.profile.name,
        loaded.profile.source.kind()
    );
    let started_at = chrono::Utc::now().to_rfc3339();
    let run = run_arrivals(
        arrivals,
        scenario.stages.len(),
        scenario.max_in_flight,
        |_arrival| {
            let client = client.clone();
            let spec = Arc::clone(&spec);
            async move { observe(&client, &spec, Some(timeout)).await }
        },
    )
    .await;
    let finished_at = chrono::Utc::now().to_rfc3339();
    stub.shutdown();
    let report = build_report(
        &loaded,
        &run,
        ReportContext {
            runner: Runner {
                kind: "gateway-bench",
                commit: head_commit(&workspace_root()),
                colocated: true,
                build_profile: if cfg!(debug_assertions) {
                    "dev"
                } else {
                    "release"
                },
            },
            environment: environment(),
            started_at,
            finished_at,
        },
    );
    for stage in &report.stages {
        eprintln!("{}", describe(&stage.name, &stage.window));
    }
    eprintln!("{}", describe("total", &report.total));
    if !report.valid {
        eprintln!("INVALID RUN: {}", report.invalid_reasons.join("; "));
    }
    let output = args.output.unwrap_or_else(|| {
        workspace_root().join("target/perf/load").join(format!(
            "{}-{}.json",
            scenario.name,
            chrono::Utc::now().format("%Y%m%dT%H%M%SZ")
        ))
    });
    write_report(&output, &report);
    println!("{}", output.display());
}

fn write_report(output: &Path, report: &load_contract::Report) {
    if let Some(parent) = output.parent() {
        std::fs::create_dir_all(parent).expect("create the report directory");
    }
    let json = serde_json::to_vec_pretty(report).expect("serialize the load report");
    std::fs::write(output, json).expect("write the load report");
}
