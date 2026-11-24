//! The open-arrival load contract, read and written by the gateway bench
//! (ADR-0259 §9).
//!
//! `protocol/load/*.schema.json` is the contract; the Node runner
//! (`scripts/load/lib/scenario.ts`) reads the same files. Parsing refuses
//! unknown fields, and [`scenario_problems`] / [`profile_problems`] make the
//! checks a schema cannot express, as the Node reader does.
//! `tests/arrival_contract.rs` validates every committed fixture and a
//! produced report against the schemas themselves.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ArrivalProcess {
    Constant,
    Poisson,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Arrival {
    pub process: ArrivalProcess,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Stage {
    pub name: String,
    pub duration_ms: u64,
    pub rate_per_second: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ramp_from_per_second: Option<f64>,
    pub judged: bool,
}

impl Stage {
    /// The rate the stage starts at: its ramp origin, or its flat rate.
    pub fn start_rate(&self) -> f64 {
        self.ramp_from_per_second.unwrap_or(self.rate_per_second)
    }

    /// The stage's mean planned rate, per second.
    pub fn mean_rate(&self) -> f64 {
        (self.start_rate() + self.rate_per_second) / 2.0
    }

    /// Arrivals the stage plans on average: the integral of its rate.
    pub fn expected_arrivals(&self) -> f64 {
        self.mean_rate() * self.duration_ms as f64 / 1_000.0
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Validity {
    pub max_dropped_share: f64,
    pub max_send_lag_p99_ms: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Goodput {
    pub max_first_text_ms: f64,
    pub max_completion_ms: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderFaults {
    pub rate_limit_share: f64,
    pub server_error_share: f64,
    pub cut_share: f64,
    pub stall_share: f64,
    pub retry_after_seconds: u32,
}

impl ProviderFaults {
    pub fn total_share(&self) -> f64 {
        self.rate_limit_share + self.server_error_share + self.cut_share + self.stall_share
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Provider {
    pub profile: String,
    pub faults: ProviderFaults,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum GatewayPath {
    BufferedOpenai,
    StreamingOpenai,
    StreamingTranslatedAnthropic,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GatewayLimits {
    pub rate_limit_per_min: u32,
    pub max_concurrent_per_key: u32,
    pub max_concurrent_per_upstream_key: u32,
    pub concurrency_wait_ms: u32,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum HostMode {
    Owner,
    Persons,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum HostConversation {
    PerTurn,
    PerSender,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostModel {
    pub provider: String,
    pub model: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SenderGroup {
    pub group: String,
    pub count: u32,
    pub weight: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Workload {
    #[serde(rename_all = "camelCase")]
    GatewayRequest {
        path: GatewayPath,
        request_bytes: usize,
        max_tokens: u32,
        gateway: GatewayLimits,
    },
    /// Run by the Node Host capacity runner (`scripts/load/host-capacity/`),
    /// never by the gateway bench. Read here so every committed scenario
    /// parses on both sides of the contract.
    #[serde(rename_all = "camelCase")]
    HostChatTurn {
        mode: HostMode,
        conversation: HostConversation,
        prompt_bytes: u32,
        model: HostModel,
        senders: Vec<SenderGroup>,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ToxicStream {
    Upstream,
    Downstream,
}

/// One Toxiproxy toxic on the Host runner's link (ADR-0259 §11). The gateway
/// bench runs in process and refuses a scenario that has any.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Toxic {
    #[serde(rename_all = "camelCase")]
    Latency {
        name: String,
        stream: ToxicStream,
        toxicity: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stages: Option<Vec<String>>,
        latency_ms: u32,
        jitter_ms: u32,
    },
    #[serde(rename_all = "camelCase")]
    Bandwidth {
        name: String,
        stream: ToxicStream,
        toxicity: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stages: Option<Vec<String>>,
        #[serde(rename = "rateKBps")]
        rate_kbps: u32,
    },
    #[serde(rename_all = "camelCase")]
    Reset {
        name: String,
        stream: ToxicStream,
        toxicity: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stages: Option<Vec<String>>,
        after_ms: u32,
    },
    #[serde(rename_all = "camelCase")]
    Timeout {
        name: String,
        stream: ToxicStream,
        toxicity: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stages: Option<Vec<String>>,
        after_ms: u32,
    },
}

impl Toxic {
    pub fn name(&self) -> &str {
        match self {
            Self::Latency { name, .. }
            | Self::Bandwidth { name, .. }
            | Self::Reset { name, .. }
            | Self::Timeout { name, .. } => name,
        }
    }

    pub fn stages(&self) -> &[String] {
        match self {
            Self::Latency { stages, .. }
            | Self::Bandwidth { stages, .. }
            | Self::Reset { stages, .. }
            | Self::Timeout { stages, .. } => stages.as_deref().unwrap_or(&[]),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NetworkProfile {
    pub toxics: Vec<Toxic>,
}

impl Workload {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::GatewayRequest { .. } => "gateway-request",
            Self::HostChatTurn { .. } => "host-chat-turn",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Scenario {
    #[serde(default, rename = "$schema", skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub name: String,
    pub description: String,
    pub seed: u32,
    pub arrival: Arrival,
    pub max_in_flight: usize,
    pub request_timeout_ms: u64,
    pub validity: Validity,
    pub goodput: Goodput,
    pub provider: Provider,
    pub workload: Workload,
    pub stages: Vec<Stage>,
    /// Host scenarios only (the Node runner applies it through Toxiproxy).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<NetworkProfile>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DistributionBucket {
    pub lower: f64,
    pub upper: f64,
    pub count: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Distribution {
    pub buckets: Vec<DistributionBucket>,
}

impl Distribution {
    /// A draw: a bucket chosen by its count, then a value uniform inside it.
    /// `pick` and `within` are two uniform draws in `[0, 1)`.
    pub fn draw(&self, pick: f64, within: f64) -> f64 {
        let total: u64 = self.buckets.iter().map(|bucket| bucket.count).sum();
        let mut target = pick * total as f64;
        for bucket in &self.buckets {
            if target < bucket.count as f64 {
                return bucket.lower + within * (bucket.upper - bucket.lower);
            }
            target -= bucket.count as f64;
        }
        let last = self.buckets.last().expect("a distribution has buckets");
        last.lower + within * (last.upper - last.lower)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum ProfileSource {
    Synthetic {
        note: String,
    },
    #[serde(rename_all = "camelCase")]
    Calibrated {
        endpoint: String,
        model: String,
        turns: u64,
        measured_at: String,
    },
}

impl ProfileSource {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Synthetic { .. } => "synthetic",
            Self::Calibrated { .. } => "calibrated",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderProfile {
    #[serde(default, rename = "$schema", skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub name: String,
    pub source: ProfileSource,
    pub first_token_us: Distribution,
    pub inter_token_us: Distribution,
    pub output_tokens: Distribution,
}

/// The checks the scenario schema cannot express.
pub fn scenario_problems(scenario: &Scenario) -> Vec<String> {
    let mut problems = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for stage in &scenario.stages {
        if !seen.insert(stage.name.as_str()) {
            problems.push(format!("stage \"{}\" is named twice", stage.name));
        }
    }
    let faults = scenario.provider.faults.total_share();
    if faults > 1.0 + 1e-9 {
        problems.push(format!("fault shares sum to {faults}, more than 1"));
    }
    if !scenario.stages.iter().any(|stage| stage.judged) {
        problems.push("no stage is judged".into());
    }
    if let Workload::HostChatTurn { senders, .. } = &scenario.workload {
        let mut groups = std::collections::BTreeSet::new();
        for sender in senders {
            if !groups.insert(sender.group.as_str()) {
                problems.push(format!("sender group \"{}\" is named twice", sender.group));
            }
        }
    }
    if let Some(network) = &scenario.network {
        if matches!(scenario.workload, Workload::GatewayRequest { .. }) {
            problems.push(
                "a gateway-request scenario has no network to shape: the bench runs in process"
                    .into(),
            );
        }
        let mut toxics = std::collections::BTreeSet::new();
        for toxic in &network.toxics {
            if !toxics.insert(toxic.name()) {
                problems.push(format!("toxic \"{}\" is named twice", toxic.name()));
            }
            for stage in toxic.stages() {
                if !seen.contains(stage.as_str()) {
                    problems.push(format!(
                        "toxic \"{}\" names no stage \"{stage}\"",
                        toxic.name()
                    ));
                }
            }
        }
    }
    problems
}

/// The checks the profile schema cannot express.
pub fn profile_problems(profile: &ProviderProfile) -> Vec<String> {
    let mut problems = Vec::new();
    for (field, distribution) in [
        ("firstTokenUs", &profile.first_token_us),
        ("interTokenUs", &profile.inter_token_us),
        ("outputTokens", &profile.output_tokens),
    ] {
        let mut previous_upper = 0.0;
        for (index, bucket) in distribution.buckets.iter().enumerate() {
            if bucket.upper <= bucket.lower {
                problems.push(format!("{field}.buckets[{index}] has upper ≤ lower"));
            }
            if bucket.lower < previous_upper {
                problems.push(format!(
                    "{field}.buckets[{index}] overlaps or precedes the bucket before it"
                ));
            }
            previous_upper = bucket.upper;
        }
    }
    problems
}

/// `protocol/load/` in this checkout.
pub fn protocol_load_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/load")
}

pub struct LoadedScenario {
    pub scenario: Scenario,
    pub profile: ProviderProfile,
    /// SHA-256 of the scenario file's bytes, hex.
    pub digest: String,
}

/// Reads a scenario and the provider profile it names, both checked.
pub fn load_scenario(file: &Path, protocol_dir: &Path) -> Result<LoadedScenario, String> {
    let bytes = std::fs::read(file).map_err(|error| format!("{}: {error}", file.display()))?;
    let scenario: Scenario =
        serde_json::from_slice(&bytes).map_err(|error| format!("{}: {error}", file.display()))?;
    let problems = scenario_problems(&scenario);
    if !problems.is_empty() {
        return Err(format!("{}: {}", file.display(), problems.join("; ")));
    }
    let profile_file = protocol_dir
        .join("provider-profiles")
        .join(format!("{}.json", scenario.provider.profile));
    let profile_bytes = std::fs::read(&profile_file).map_err(|_| {
        format!(
            "{}: provider profile \"{}\" does not exist",
            file.display(),
            scenario.provider.profile
        )
    })?;
    let profile: ProviderProfile = serde_json::from_slice(&profile_bytes)
        .map_err(|error| format!("{}: {error}", profile_file.display()))?;
    let problems = profile_problems(&profile);
    if !problems.is_empty() {
        return Err(format!(
            "{}: {}",
            profile_file.display(),
            problems.join("; ")
        ));
    }
    if profile.name != scenario.provider.profile {
        return Err(format!(
            "{}: names itself \"{}\", not \"{}\"",
            profile_file.display(),
            profile.name,
            scenario.provider.profile
        ));
    }
    Ok(LoadedScenario {
        scenario,
        profile,
        digest: hex::encode(Sha256::digest(&bytes)),
    })
}

// ---- report ------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Quantile {
    pub us: f64,
    pub at_least: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatencyBucket {
    pub lower_us: u64,
    pub upper_us: Option<u64>,
    pub count: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Latency {
    pub count: u64,
    pub min_us: Option<f64>,
    pub max_us: Option<f64>,
    pub p50: Option<Quantile>,
    pub p95: Option<Quantile>,
    pub p99: Option<Quantile>,
    pub buckets: Vec<LatencyBucket>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub planned: u64,
    pub sent: u64,
    pub dropped: u64,
    pub admitted: u64,
    pub completed: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub counts: Counts,
    pub outcomes: std::collections::BTreeMap<String, u64>,
    pub statuses: std::collections::BTreeMap<String, u64>,
    pub send_lag_us: Latency,
    pub first_byte_us: Option<Latency>,
    pub first_text_us: Option<Latency>,
    pub inter_text_us: Option<Latency>,
    pub completion_us: Option<Latency>,
    pub completed_per_second: f64,
    pub goodput_per_second: f64,
    pub peak_in_flight: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageReport {
    pub name: String,
    pub judged: bool,
    pub duration_ms: u64,
    pub mean_planned_rate_per_second: f64,
    #[serde(flatten)]
    pub window: Window,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRef {
    pub name: String,
    pub source: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Runner {
    pub kind: &'static str,
    pub commit: Option<String>,
    pub colocated: bool,
    pub build_profile: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Environment {
    pub os: String,
    pub os_version: Option<String>,
    pub arch: String,
    pub cpu_model: Option<String>,
    pub logical_cpus: usize,
    pub total_memory_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub scenario: Scenario,
    pub scenario_digest: String,
    pub provider_profile: ProfileRef,
    pub runner: Runner,
    pub environment: Environment,
    pub started_at: String,
    pub finished_at: String,
    pub valid: bool,
    pub invalid_reasons: Vec<String>,
    pub stages: Vec<StageReport>,
    pub total: Window,
}
