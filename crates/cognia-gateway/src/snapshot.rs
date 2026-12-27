//! Routing + credential snapshot pushed by the renderer.
//!
//! The routing ENGINE (alias mappings, strategy scoring, health/circuit
//! telemetry) lives renderer-side; the gateway consumes its OUTPUT: per-alias
//! pre-ordered deployment lists plus the provider credentials needed to
//! execute upstream calls in Rust. Pushed on boot + on settings changes +
//! periodically (`gateway_push_snapshot`), so the gateway keeps serving with
//! the last-known snapshot when the window is closed.
//!
//! API keys live in this struct in memory only — never logged, never
//! persisted, never echoed back to the renderer.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotEntry {
    pub provider_id: String,
    pub model_id: String,
    /// Share of a weighted alias. 0 is tried only after every other entry.
    #[serde(default)]
    pub weight: Option<f64>,
    #[serde(default)]
    pub deployment_id: Option<String>,
    #[serde(default)]
    pub available: Option<bool>,
    /// `auto` may not pick this model by itself. An alias may still name it.
    #[serde(default)]
    pub auto_excluded: bool,
    /// "local" | "remote", where it differs from the provider's own.
    #[serde(default)]
    pub locality: Option<String>,
    #[serde(default)]
    pub capabilities: Option<CandidateCapabilities>,
    /// Blended USD per 1M tokens, for ranking and price ceilings. 0 is free,
    /// absent is unknown.
    #[serde(default)]
    pub pricing_per_1_m: Option<f64>,
    /// USD per 1M tokens in each direction, for the cap on one request.
    #[serde(default)]
    pub input_per_1_m: Option<f64>,
    #[serde(default)]
    pub output_per_1_m: Option<f64>,
    /// The provider's median latency. Absent until one was measured.
    #[serde(default)]
    pub latency_ms: Option<f64>,
    #[serde(default)]
    pub health: Option<DeploymentHealth>,
    /// An open circuit breaker keeps requests away until this time.
    #[serde(default)]
    pub circuit_open_until_ms: Option<i64>,
    #[serde(default)]
    pub conditions: Option<EntryConditions>,
}

impl SnapshotEntry {
    /// Whether its provider is ready and the user has not turned the model off.
    pub fn is_available(&self) -> bool {
        self.available != Some(false)
    }
}

/// Recent results of a deployment, or of its provider while the deployment
/// has none of its own.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentHealth {
    pub requests: u64,
    pub success_rate: f64,
    /// 95th percentile, or the median when that is all there is.
    #[serde(default)]
    pub latency_ms: Option<f64>,
    #[serde(default)]
    pub last_error_at_ms: Option<i64>,
}

/// What a model can do. An absent flag is unknown, not "no".
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateCapabilities {
    #[serde(default)]
    pub tools: Option<bool>,
    #[serde(default)]
    pub vision: Option<bool>,
    #[serde(default)]
    pub audio: Option<bool>,
    #[serde(default)]
    pub video: Option<bool>,
    #[serde(default)]
    pub structured_output: Option<bool>,
    #[serde(default)]
    pub streaming: Option<bool>,
    /// Input tokens it takes: the window minus room for the answer.
    #[serde(default)]
    pub context_tokens: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryConditions {
    #[serde(default)]
    pub max_cost_per_1_m: Option<f64>,
    #[serde(default)]
    pub max_latency_ms: Option<f64>,
}

fn default_distribution() -> String {
    "priority".to_string()
}

/// Wire/auth behavior for a provider entry (ADR-0090). Projected from
/// the Provider Profile Store's TransportProfile; validated at snapshot ingest
/// by the shared header policy. Absent ⇒ the legacy protocol defaults
/// (anthropic → x-api-key + pinned version header, else Bearer).
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransportSnapshot {
    /// "x-api-key" | "bearer" | "custom-header".
    pub auth_scheme: String,
    /// Custom auth header name (only for `auth_scheme == "custom-header"`).
    #[serde(default)]
    pub auth_header_name: Option<String>,
    /// Extra static headers, policy-validated at ingest AND at send time.
    #[serde(default)]
    pub static_headers: Vec<(String, String)>,
    /// Additional inbound semantic headers forwarded on same-protocol routes.
    #[serde(default)]
    pub forwarded_semantic_headers: Vec<String>,
}

/// Who produced a snapshot — the CAS authority axis (R3). Same-version pushes
/// from DIFFERENT authorities are rejected; last-writer-wins is forbidden.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SnapshotAuthority {
    Renderer,
    ProfileStore,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AliasSnapshot {
    pub alias: String,
    #[serde(default = "default_distribution")]
    pub distribution: String,
    /// Pre-ordered by the renderer's routing engine: primary first, then the
    /// fallback chain. The gateway walks it in order.
    pub entries: Vec<SnapshotEntry>,
    /// Cognia's own guess at a tier rather than an alias the user wrote.
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub parameter_defaults: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoRoutingPolicy {
    pub model_id: String,
    pub strategy: String,
    /// The tiers `auto` picks from, low to high. A name no alias has is skipped.
    #[serde(default)]
    pub candidate_aliases: Vec<String>,
    #[serde(default)]
    pub thresholds: Option<AutoRoutingThresholds>,
    /// The published strategy when the gateway cannot run it. `strategy` is then
    /// the one it runs instead.
    #[serde(skip)]
    pub strategy_unavailable: Option<String>,
    /// Task category to alias, tried before the tiers.
    #[serde(default)]
    pub category_aliases: HashMap<String, String>,
    /// Every model `auto` may use, tried after the tiers.
    #[serde(default)]
    pub catalog: AutoCatalog,
    #[serde(default)]
    pub fallback: AutoFallback,
    /// The pair the `difficulty` strategy picks from, while it is set up.
    #[serde(default)]
    pub difficulty: Option<DifficultyPair>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AutoRoutingThresholds {
    #[serde(default = "not_a_number", deserialize_with = "number_or_nan")]
    pub balanced: f64,
    #[serde(default = "not_a_number", deserialize_with = "number_or_nan")]
    pub powerful: f64,
}

fn not_a_number() -> f64 {
    f64::NAN
}

/// JSON has no NaN and writes it as null. Refusing to parse that would lose the
/// whole snapshot over one number; [`RoutingSnapshot::leave_out_invalid`] takes
/// out the pair instead.
fn number_or_nan<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    Ok(Option::deserialize(deserializer)?.unwrap_or(f64::NAN))
}

/// The models of every provider the user switched on. Each tier lists all of
/// them, best first, as positions in `entries`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AutoCatalog {
    pub entries: Vec<SnapshotEntry>,
    pub fast: Vec<usize>,
    pub balanced: Vec<usize>,
    pub powerful: Vec<usize>,
}

/// Where `auto` goes when nothing else can serve: an alias, then these entries.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AutoFallback {
    pub alias: Option<String>,
    pub entries: Vec<SnapshotEntry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DifficultyPair {
    pub threshold: f64,
    pub strong: ModelRef,
    pub weak: ModelRef,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRef {
    pub provider_id: String,
    pub model_id: String,
}

/// Which providers Cognia may choose on its own. It never binds a request that
/// names its provider and model.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataPolicySnapshot {
    /// "any" | "local-only"
    pub locality: String,
    #[serde(default)]
    pub allowed_provider_ids: Option<Vec<String>>,
    #[serde(default)]
    pub excluded_provider_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingPolicySnapshotV2 {
    pub schema_version: u32,
    pub policy_revision: String,
    pub auto: AutoRoutingPolicy,
    /// Deployments tried after the first one. 0 means one attempt.
    pub max_fallback_attempts: u32,
    #[serde(default)]
    pub data_policy: Option<DataPolicySnapshot>,
    /// Tried ahead of the rest, in this order.
    #[serde(default)]
    pub preferred_providers: Vec<String>,
    #[serde(default)]
    pub max_cost_per_request_usd: Option<f64>,
    /// The user's own pre-call filters. Absent runs the built-in ones.
    #[serde(default)]
    pub filter_chain: Option<Vec<String>>,
    #[serde(default)]
    pub provider_constraints: Vec<ProviderConstraintSnapshot>,
}

/// Limits of one provider, with what it had used when the snapshot was built.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConstraintSnapshot {
    pub provider_id: String,
    pub enabled: bool,
    #[serde(default)]
    pub max_requests_per_minute: Option<f64>,
    #[serde(default)]
    pub max_tokens_per_minute: Option<f64>,
    #[serde(default)]
    pub daily_cost_budget: Option<f64>,
    #[serde(default)]
    pub current_requests_per_minute: Option<f64>,
    #[serde(default)]
    pub current_tokens_per_minute: Option<f64>,
    #[serde(default)]
    pub current_daily_cost: Option<f64>,
    /// When the day the cost belongs to ends.
    #[serde(default)]
    pub daily_cost_resets_at_ms: Option<i64>,
}

/// A deployment's price for a model (ADR-0253 §10): USD per million tokens,
/// prompt and completion required, the two cache rates optional, nothing else.
fn valid_model_pricing(value: &serde_json::Value) -> bool {
    let Some(rates) = value.as_object() else {
        return false;
    };
    let rate = |field: &str| rates.get(field).and_then(serde_json::Value::as_f64);
    rate("promptPer1M").is_some()
        && rate("completionPer1M").is_some()
        && rates.iter().all(|(field, value)| {
            matches!(
                field.as_str(),
                "promptPer1M" | "completionPer1M" | "cachedInputPer1M" | "cacheCreationPer1M"
            ) && value
                .as_f64()
                .is_some_and(|rate| rate.is_finite() && rate >= 0.0)
        })
}

/// Optional facts from the selected account's model catalog. Unknown is absent.
#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelMetadata {
    pub id: String,
    #[serde(flatten)]
    pub fields: std::collections::BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionWindow {
    pub id: String,
    pub used_pct: f64,
    #[serde(default)]
    pub reset_at_ms: Option<i64>,
    #[serde(default)]
    pub model_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionAccountSnapshot {
    /// The provider login this pool entry is. The snapshot key stays `accountId`.
    #[serde(rename = "accountId")]
    pub provider_account_id: String,
    pub api_key: String,
    pub base_url: String,
    #[serde(default)]
    pub protocol: Option<String>,
    #[serde(default)]
    pub api_flavor: Option<String>,
    #[serde(default)]
    pub transport: Option<TransportSnapshot>,
    #[serde(default)]
    pub expires_at_ms: Option<i64>,
    #[serde(default)]
    pub last_used_at_ms: i64,
    #[serde(default)]
    pub quota_observed_at_ms: Option<i64>,
    #[serde(default)]
    pub windows: Vec<SubscriptionWindow>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionPoolSnapshot {
    pub strategy: String,
    pub quota_freshness_ms: u32,
    pub accounts: Vec<SubscriptionAccountSnapshot>,
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionRotationProvider {
    pub provider_id: String,
    pub account_count: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSnapshot {
    pub id: String,
    #[serde(default)]
    pub source_provider_id: Option<String>,
    /// Wire protocol: "openai" | "anthropic" (others are not yet executable
    /// by the gateway and are skipped by the fallback walk).
    pub protocol: String,
    pub base_url: String,
    #[serde(default)]
    pub api_flavor: Option<String>,
    #[serde(default)]
    pub model_metadata: Vec<ModelMetadata>,
    /// The primary / single credential. Always the fallback when no rotation
    /// pool is configured (or rotation is disabled).
    #[serde(default)]
    pub api_key: Option<String>,
    /// Upstream multi-account pool. Mirrors the app's per-provider
    /// `UserProviderSettings.apiKeys[]` so the gateway rotates / fails over
    /// across the same accounts the chat pipeline does. Empty = single-key.
    #[serde(default)]
    pub api_keys: Vec<String>,
    /// Rotation strategy for the pool: "round-robin" | "random" | "least-used".
    /// `None` defaults to round-robin. Only consulted when `rotation_enabled`
    /// and `api_keys` is non-empty.
    #[serde(default)]
    pub rotation_strategy: Option<String>,
    /// Whether the pool actually rotates. Mirrors
    /// `UserProviderSettings.apiKeyRotationEnabled`; when false the gateway
    /// uses `api_key` alone (matching the app's single-key send path).
    #[serde(default)]
    pub rotation_enabled: bool,
    pub enabled: bool,
    /// "local" when its requests stay on this device or its private network.
    #[serde(default)]
    pub locality: Option<String>,
    /// What its requests are paid with: "subscription" | "metered". Absent is
    /// not known to be a subscription. See [`crate::execute::within_billing`].
    #[serde(default)]
    pub billing: Option<String>,
    #[serde(default)]
    pub models: Vec<String>,
    /// The Provider Profile Store deployment this entry projects.
    #[serde(default)]
    pub deployment_id: Option<String>,
    /// Transport behavior override; absent ⇒ legacy protocol defaults.
    #[serde(default)]
    pub transport: Option<TransportSnapshot>,
    #[serde(default)]
    pub subscription_pool: Option<SubscriptionPoolSnapshot>,
    #[serde(default)]
    pub selected_subscription_account_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingSnapshot {
    #[serde(default)]
    pub subscription_rotation_providers: Vec<SubscriptionRotationProvider>,
    #[serde(default)]
    pub aliases: Vec<AliasSnapshot>,
    #[serde(default)]
    pub providers: Vec<ProviderSnapshot>,
    pub generated_at_ms: i64,
    #[serde(default)]
    pub routing_policy: Option<RoutingPolicySnapshotV2>,
    /// Provider Profile Store CAS version this snapshot projects. Legacy
    /// (pre-Phase-2) publishers omit it.
    #[serde(default)]
    pub profile_version: Option<u64>,
    /// Which publisher produced it. Required alongside `profile_version`.
    #[serde(default)]
    pub authority: Option<SnapshotAuthority>,
    /// The Router + Fusion surfaces this host has switched on (ADR-0188).
    /// Absent — every snapshot written before B2 — means both off, which is the
    /// default and leaves every endpoint exactly as it was.
    #[serde(default)]
    pub router_fusion: Option<crate::runs::RouterFusionGatewaySwitches>,
}

impl ProviderSnapshot {
    /// A plan the user signed up for pays its requests, not a metered key.
    pub fn on_plan(&self) -> bool {
        self.billing.as_deref() == Some("subscription")
    }
}

impl RoutingSnapshot {
    pub fn find_alias(&self, alias: &str) -> Option<&AliasSnapshot> {
        let needle = alias.to_lowercase();
        self.aliases
            .iter()
            .find(|a| a.alias.to_lowercase() == needle)
    }

    pub fn provider(&self, id: &str) -> Option<&ProviderSnapshot> {
        self.providers.iter().find(|p| p.id == id && p.enabled)
    }

    /// Provider entry projecting a given Profile Store deployment (ticket
    /// candidates address deployments, not live provider ids).
    pub fn provider_by_deployment(&self, deployment_id: &str) -> Option<&ProviderSnapshot> {
        self.providers
            .iter()
            .find(|p| p.enabled && p.deployment_id.as_deref() == Some(deployment_id))
    }

    /// Split `provider:model`. Provider ids and model ids may both contain a
    /// colon, so a model some provider lists under the whole name comes first,
    /// then the longest provider id the name starts with.
    pub fn split_provider<'a>(&self, model: &'a str) -> Option<(&ProviderSnapshot, &'a str)> {
        if self
            .providers
            .iter()
            .any(|provider| provider.enabled && provider.models.iter().any(|id| id == model))
        {
            return None;
        }
        self.providers
            .iter()
            .filter_map(|provider| {
                let rest = model
                    .strip_prefix(provider.id.as_str())?
                    .strip_prefix(':')?;
                (!rest.is_empty()).then_some((provider, rest))
            })
            .max_by_key(|(provider, _)| provider.id.len())
    }

    /// Whether the user's data policy lets Cognia choose this provider on its
    /// own. A request that names provider and model is not asked.
    pub fn may_choose(
        &self,
        provider_id: &str,
        entry_locality: Option<&str>,
        local_only: bool,
    ) -> bool {
        let policy = self
            .routing_policy
            .as_ref()
            .and_then(|policy| policy.data_policy.as_ref());
        let named = |ids: &[String]| ids.iter().any(|id| id == provider_id);
        if let Some(policy) = policy {
            if named(&policy.excluded_provider_ids)
                || policy
                    .allowed_provider_ids
                    .as_deref()
                    .is_some_and(|ids| !named(ids))
            {
                return false;
            }
        }
        if !local_only && policy.is_none_or(|policy| policy.locality == "any") {
            return true;
        }
        let locality = entry_locality.or_else(|| self.provider(provider_id)?.locality.as_deref());
        locality == Some("local")
    }

    /// Fail-closed check of a snapshot no part of which may be left out.
    pub fn validate(&self) -> Result<(), String> {
        self.check_envelope()?;
        match self.clone().leave_out_invalid().first() {
            Some(problem) => Err(problem.to_string()),
            None => Ok(()),
        }
    }

    /// What the publisher itself has to get right. No setting of the user's can
    /// cause one of these, so the snapshot is refused whole.
    pub fn check_envelope(&self) -> Result<(), String> {
        if self.profile_version.is_some() && self.authority.is_none() {
            return Err("versioned snapshot must declare its authority".into());
        }
        let Some(policy) = &self.routing_policy else {
            return Ok(());
        };
        if policy.schema_version != 2 {
            return Err(format!(
                "unsupported routing policy schema {}",
                policy.schema_version
            ));
        }
        if policy.policy_revision.trim().is_empty() {
            return Err("routing policy revision must not be blank".into());
        }
        if policy.auto.model_id != "auto" {
            return Err("routing policy virtual model must be 'auto'".into());
        }
        Ok(())
    }

    /// Take out every provider, alias and limit the gateway cannot serve and
    /// say why. The rest goes into service: refusing the whole snapshot would
    /// keep removed providers and replaced keys working.
    pub fn leave_out_invalid(&mut self) -> Vec<SnapshotProblem> {
        let mut problems = Vec::new();
        let mut provider_ids = HashSet::new();
        let mut deployment_ids = HashSet::new();
        self.providers.retain_mut(|provider| {
            let id = provider.id.clone();
            provider.model_metadata.retain(|metadata| {
                let Some(field) = invalid_metadata_field(metadata) else {
                    return true;
                };
                problems.push(SnapshotProblem::new(
                    SnapshotProblemCode::ModelDetails,
                    &id,
                    Some(format!("{}: {field}", metadata.id)),
                ));
                false
            });
            let problem = provider_problem(provider).or_else(|| {
                let unique = provider_ids.insert(id.trim().to_ascii_lowercase())
                    && provider.deployment_id.as_deref().is_none_or(|deployment| {
                        deployment_ids.insert(deployment.trim().to_ascii_lowercase())
                    });
                (!unique).then(|| {
                    SnapshotProblem::new(SnapshotProblemCode::ProviderDuplicate, &id, None)
                })
            });
            let valid = problem.is_none();
            problems.extend(problem);
            valid
        });

        let mut inventory = HashSet::new();
        self.subscription_rotation_providers.retain(|provider| {
            inventory.len() < 256
                && !provider.provider_id.trim().is_empty()
                && inventory.insert(provider.provider_id.clone())
        });

        let mut aliases = HashSet::new();
        self.aliases.retain_mut(|alias| {
            let name = alias.alias.trim().to_lowercase();
            alias.entries.retain(|entry| {
                let valid = entry_is_valid(entry);
                if !valid {
                    problems.push(SnapshotProblem::new(
                        SnapshotProblemCode::AliasEntryInvalid,
                        &alias.alias,
                        Some(format!("{}:{}", entry.provider_id, entry.model_id)),
                    ));
                }
                valid
            });
            let code = if name == "auto" {
                SnapshotProblemCode::AliasReserved
            } else if name.is_empty()
                || alias.entries.is_empty()
                || !matches!(
                    alias.distribution.as_str(),
                    "priority" | "weighted" | "round-robin"
                )
            {
                SnapshotProblemCode::AliasInvalid
            } else if !aliases.insert(name) {
                SnapshotProblemCode::AliasDuplicate
            } else {
                return true;
            };
            problems.push(SnapshotProblem::new(code, &alias.alias, None));
            false
        });

        if let Some(policy) = &mut self.routing_policy {
            if !matches!(
                policy.auto.strategy.as_str(),
                "reliability"
                    | "quality"
                    | "cost"
                    | "speed"
                    | "balanced"
                    | "adaptive"
                    | "least-busy"
                    | "difficulty"
            ) {
                let unknown = std::mem::replace(&mut policy.auto.strategy, "reliability".into());
                policy.auto.strategy_unavailable = Some(unknown);
            }
            if policy.auto.thresholds.as_ref().is_some_and(|thresholds| {
                !(0.0..=1.0).contains(&thresholds.balanced)
                    || !(0.0..=1.0).contains(&thresholds.powerful)
                    || thresholds.balanced >= thresholds.powerful
            }) {
                policy.auto.thresholds = None;
                problems.push(SnapshotProblem::new(
                    SnapshotProblemCode::ThresholdsInvalid,
                    "auto",
                    None,
                ));
            }
            policy.max_cost_per_request_usd = policy
                .max_cost_per_request_usd
                .filter(|cap| cap.is_finite() && *cap >= 0.0);
            policy.provider_constraints.retain(|constraint| {
                let valid = [
                    constraint.max_requests_per_minute,
                    constraint.max_tokens_per_minute,
                    constraint.daily_cost_budget,
                    constraint.current_requests_per_minute,
                    constraint.current_tokens_per_minute,
                    constraint.current_daily_cost,
                ]
                .into_iter()
                .flatten()
                .all(is_non_negative);
                if !valid {
                    problems.push(SnapshotProblem::new(
                        SnapshotProblemCode::LimitInvalid,
                        &constraint.provider_id,
                        None,
                    ));
                }
                valid
            });
        }
        problems
    }
}

/// Why a part of the published settings is not in service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SnapshotProblemCode {
    ProviderDuplicate,
    /// A static or forwarded header the gateway may not send.
    ProviderHeader,
    /// A subscription account or its allowance data.
    ProviderAccount,
    ProviderInvalid,
    /// The provider works, but the facts about one of its models are unusable.
    ModelDetails,
    AliasDuplicate,
    /// `auto` belongs to automatic routing.
    AliasReserved,
    AliasInvalid,
    AliasEntryInvalid,
    ThresholdsInvalid,
    LimitInvalid,
}

/// One setting the gateway left out. It carries names, never credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotProblem {
    pub code: SnapshotProblemCode,
    /// The provider or alias it belongs to.
    pub subject: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl SnapshotProblem {
    fn new(code: SnapshotProblemCode, subject: &str, detail: Option<String>) -> Self {
        Self {
            code,
            subject: subject.to_string(),
            detail,
        }
    }
}

impl std::fmt::Display for SnapshotProblem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?} '{}'", self.code, self.subject)?;
        match &self.detail {
            Some(detail) => write!(f, " ({detail})"),
            None => Ok(()),
        }
    }
}

fn is_non_negative(value: f64) -> bool {
    value.is_finite() && value >= 0.0
}

fn entry_is_valid(entry: &SnapshotEntry) -> bool {
    let health = entry.health.as_ref();
    !entry.provider_id.trim().is_empty()
        && !entry.model_id.trim().is_empty()
        && entry
            .locality
            .as_deref()
            .is_none_or(|value| matches!(value, "local" | "remote"))
        && [
            entry.weight,
            entry.pricing_per_1_m,
            entry.input_per_1_m,
            entry.output_per_1_m,
            entry.latency_ms,
            health.and_then(|health| health.latency_ms),
        ]
        .into_iter()
        .flatten()
        .all(is_non_negative)
        && health.is_none_or(|health| (0.0..=1.0).contains(&health.success_rate))
}

/// The first model fact the gateway cannot use, or `id` for a nameless model.
fn invalid_metadata_field(metadata: &ModelMetadata) -> Option<&str> {
    if metadata.id.is_empty() {
        return Some("id");
    }
    metadata.fields.iter().find_map(|(field, value)| {
        let valid = match field.as_str() {
            "name" => value.is_string(),
            "contextLength" | "maxInputTokens" | "maxOutputTokens" => {
                value.as_u64().is_some_and(|v| v > 0)
            }
            "supportsTools"
            | "supportsReasoning"
            | "supportsVision"
            | "supportsAudio"
            | "supportsVideo"
            | "supportsStreaming"
            | "supportsStructuredOutput"
            | "supportsDecisions" => value.is_boolean(),
            "supportedEndpoints" => value.as_array().is_some_and(|items| {
                items.len() <= 32
                    && items
                        .iter()
                        .all(|item| item.as_str().is_some_and(|s| !s.trim().is_empty()))
            }),
            "pricing" => valid_model_pricing(value),
            _ => false,
        };
        (!valid).then_some(field.as_str())
    })
}

/// What keeps a provider out of service on its own, whoever else is listed.
fn provider_problem(provider: &ProviderSnapshot) -> Option<SnapshotProblem> {
    let problem = |code, detail: &str| {
        Some(SnapshotProblem::new(
            code,
            &provider.id,
            Some(detail.to_string()),
        ))
    };
    if provider.id.trim().is_empty()
        || provider
            .deployment_id
            .as_deref()
            .is_some_and(|id| id.trim().is_empty())
        || [
            &provider.source_provider_id,
            &provider.selected_subscription_account_id,
        ]
        .into_iter()
        .flatten()
        .any(|id| id.trim().is_empty() || id.len() > 256)
    {
        return problem(SnapshotProblemCode::ProviderInvalid, "id");
    }
    if provider
        .rotation_strategy
        .as_deref()
        .is_some_and(|strategy| !matches!(strategy, "round-robin" | "random" | "least-used"))
    {
        return problem(SnapshotProblemCode::ProviderInvalid, "rotationStrategy");
    }
    if provider
        .api_flavor
        .as_deref()
        .is_some_and(|flavor| !matches!(flavor, "chat" | "responses"))
    {
        return problem(SnapshotProblemCode::ProviderInvalid, "apiFlavor");
    }
    if !provider
        .locality
        .as_deref()
        .is_none_or(|value| matches!(value, "local" | "remote"))
    {
        return problem(SnapshotProblemCode::ProviderInvalid, "locality");
    }
    if let Some(pool) = &provider.subscription_pool {
        if let Some(detail) = subscription_pool_problem(pool, provider) {
            return problem(SnapshotProblemCode::ProviderAccount, detail);
        }
    }
    std::iter::once(provider.transport.as_ref())
        .chain(provider.subscription_pool.iter().flat_map(|pool| {
            pool.accounts
                .iter()
                .map(|account| account.transport.as_ref())
        }))
        .flatten()
        .find_map(|transport| transport_problem(&provider.id, transport))
}

fn subscription_pool_problem(
    pool: &SubscriptionPoolSnapshot,
    provider: &ProviderSnapshot,
) -> Option<&'static str> {
    if pool.strategy != "allowance-reset"
        || pool.quota_freshness_ms == 0
        || pool.quota_freshness_ms > 300_000
        || pool.accounts.is_empty()
        || pool.accounts.len() > 128
    {
        return Some("pool");
    }
    let mut accounts = HashSet::new();
    for account in &pool.accounts {
        let Ok(base) = reqwest::Url::parse(&account.base_url) else {
            return Some("endpoint");
        };
        if account.provider_account_id.trim().is_empty()
            || account.provider_account_id.len() > 256
            || !accounts.insert(&account.provider_account_id)
            || account.api_key.trim().is_empty()
            || account.api_key.len() > 65_536
            || account.base_url.len() > 8192
            || !matches!(base.scheme(), "http" | "https")
            || base.host_str().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
            || account.last_used_at_ms < 0
            || account.expires_at_ms.is_some_and(|time| time < 0)
            || account.quota_observed_at_ms.is_some_and(|time| time < 0)
            || account.windows.len() > 64
            || account.protocol.as_ref().is_some_and(|protocol| {
                !matches!(
                    protocol.as_str(),
                    "openai" | "responses" | "anthropic" | "google" | "gemini"
                )
            })
            || account
                .api_flavor
                .as_ref()
                .is_some_and(|flavor| !matches!(flavor.as_str(), "chat" | "responses"))
        {
            return Some("account");
        }
        let mut windows = HashSet::new();
        for window in &account.windows {
            if window.id.trim().is_empty()
                || window.id.len() > 256
                || !windows.insert(&window.id)
                || !window.used_pct.is_finite()
                || !(0.0..=10_000.0).contains(&window.used_pct)
                || window.reset_at_ms.is_some_and(|time| time < 0)
                || window.model_ids.len() > 128
                || window
                    .model_ids
                    .iter()
                    .any(|model| model.trim().is_empty() || model.len() > 1024)
            {
                return Some("allowance");
            }
        }
    }
    provider
        .selected_subscription_account_id
        .as_ref()
        .is_some_and(|selected| {
            !pool
                .accounts
                .iter()
                .any(|account| &account.provider_account_id == selected)
        })
        .then_some("selected account")
}

/// Every header a transport adds has to pass the shared header policy.
fn transport_problem(provider_id: &str, transport: &TransportSnapshot) -> Option<SnapshotProblem> {
    use crate::header_policy::{check_header, HeaderContext, HeaderPolicyReason};
    let header = |name: &str| {
        Some(SnapshotProblem::new(
            SnapshotProblemCode::ProviderHeader,
            provider_id,
            Some(name.to_string()),
        ))
    };
    match transport.auth_scheme.as_str() {
        "x-api-key" | "bearer" => {}
        "custom-header" => {
            let name = transport.auth_header_name.as_deref().unwrap_or("");
            // The auth header itself may be a normally-blocked name
            // ONLY if it is a well-formed token that is not hop-by-hop
            // or internal; re-use the policy but allow the dedicated
            // auth classification (a custom auth header IS an auth
            // header by design — e.g. `x-goog-api-key`).
            let verdict = check_header(name, Some("x"), HeaderContext::Static);
            if !verdict.allowed && verdict.reason != HeaderPolicyReason::AuthHeader {
                return header(name);
            }
        }
        _ => {
            return Some(SnapshotProblem::new(
                SnapshotProblemCode::ProviderInvalid,
                provider_id,
                Some("authScheme".into()),
            ))
        }
    }
    let violations = crate::header_policy::validate_static_headers(
        transport
            .static_headers
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str())),
    );
    if let Some((name, _)) = violations.first() {
        return header(name);
    }
    transport
        .forwarded_semantic_headers
        .iter()
        .find(|name| !check_header(name, None, HeaderContext::Forward).allowed)
        .and_then(|name| header(name))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot() -> RoutingSnapshot {
        serde_json::from_value(serde_json::json!({
            "aliases": [
                { "alias": "Fast", "entries": [
                    { "providerId": "groq", "modelId": "llama-3.3-70b" },
                    { "providerId": "openai", "modelId": "gpt-4o-mini" }
                ]}
            ],
            "providers": [
                { "id": "groq", "protocol": "openai", "baseUrl": "https://api.groq.com/openai/v1",
                  "apiKey": "sk-g", "enabled": true, "models": ["llama-3.3-70b"] },
                { "id": "openai", "protocol": "openai", "baseUrl": "https://api.openai.com/v1",
                  "apiKey": "sk-o", "enabled": false }
            ],
            "generatedAtMs": 1750000000000i64
        }))
        .unwrap()
    }

    #[test]
    fn deserializes_camel_case_and_defaults() {
        let s = snapshot();
        assert_eq!(s.aliases[0].entries[0].provider_id, "groq");
        assert_eq!(s.providers[0].base_url, "https://api.groq.com/openai/v1");
        assert_eq!(s.providers[1].models.len(), 0); // defaulted
    }

    #[test]
    fn subscription_pool_validates_identities_allowance_bounds_and_transport_policy() {
        let account = serde_json::json!({"accountId":"account","apiKey":"credential","baseUrl":"https://account.invalid/v1","lastUsedAtMs":0,"windows":[{"id":"session","usedPct":25,"resetAtMs":10000}],"transport":{"authScheme":"custom-header","authHeaderName":"x-goog-api-key","staticHeaders":[["x-tenant","tenant"]]}});
        let value = serde_json::json!({"providers":[{"id":"provider","protocol":"google","baseUrl":"https://default.invalid/v1beta","enabled":true,"subscriptionPool":{"strategy":"allowance-reset","quotaFreshnessMs":300000,"accounts":[account]}}],"generatedAtMs":1});
        let valid: RoutingSnapshot = serde_json::from_value(value.clone()).unwrap();
        assert!(valid.validate().is_ok());
        for (path, replacement) in [
            (
                "/providers/0/subscriptionPool/quotaFreshnessMs",
                serde_json::json!(300001),
            ),
            (
                "/providers/0/subscriptionPool/accounts/0/baseUrl",
                serde_json::json!("file:///private/data"),
            ),
            (
                "/providers/0/subscriptionPool/accounts/0/windows/0/usedPct",
                serde_json::json!(-1),
            ),
            (
                "/providers/0/subscriptionPool/accounts/0/transport/staticHeaders",
                serde_json::json!([["authorization", "secret"]]),
            ),
        ] {
            let mut invalid = value.clone();
            *invalid.pointer_mut(path).unwrap() = replacement;
            assert!(
                serde_json::from_value::<RoutingSnapshot>(invalid)
                    .unwrap()
                    .validate()
                    .is_err(),
                "{path}"
            );
        }
        let mut duplicate = value;
        duplicate["providers"][0]["subscriptionPool"]["accounts"]
            .as_array_mut()
            .unwrap()
            .push(account);
        assert!(serde_json::from_value::<RoutingSnapshot>(duplicate)
            .unwrap()
            .validate()
            .is_err());
    }

    #[test]
    fn adr0253_model_pricing_metadata_accepts_only_known_non_negative_rates() {
        let with = |pricing: serde_json::Value| {
            serde_json::from_value::<RoutingSnapshot>(serde_json::json!({
                "providers":[{"id":"provider","protocol":"openai","baseUrl":"https://x.invalid/v1",
                    "enabled":true,"models":["m"],
                    "modelMetadata":[{"id":"m","pricing":pricing}]}],
                "generatedAtMs":1}))
            .unwrap()
            .validate()
        };
        assert!(with(serde_json::json!({"promptPer1M":0.5,"completionPer1M":1.5})).is_ok());
        assert!(with(serde_json::json!({"promptPer1M":0,"completionPer1M":0,
            "cachedInputPer1M":0.05,"cacheCreationPer1M":0.6}))
        .is_ok());
        for bad in [
            serde_json::json!({"promptPer1M":0.5}),
            serde_json::json!({"promptPer1M":-1,"completionPer1M":1}),
            serde_json::json!({"promptPer1M":"0.5","completionPer1M":1}),
            serde_json::json!({"promptPer1M":1,"completionPer1M":1,"perSeat":2}),
            serde_json::json!([1, 2]),
        ] {
            assert!(with(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn alias_lookup_is_case_insensitive() {
        let s = snapshot();
        assert!(s.find_alias("fast").is_some());
        assert!(s.find_alias("FAST").is_some());
        assert!(s.find_alias("ghost").is_none());
    }

    #[test]
    fn provider_lookup_skips_disabled() {
        let s = snapshot();
        assert!(s.provider("groq").is_some());
        assert!(s.provider("openai").is_none()); // disabled
        assert!(s.provider("ghost").is_none());
    }

    #[test]
    fn unavailable_alias_does_not_reject_other_routes_or_credential_revocation() {
        let mut s = snapshot();
        s.providers[0].enabled = false;
        assert!(s.validate().is_ok());
        assert!(crate::execute::resolve_candidates(&s, "fast").is_empty());
        s.providers[1].enabled = true;
        assert!(s.validate().is_ok());
        assert!(!crate::execute::resolve_candidates(&s, "openai:gpt-4o").is_empty());
    }

    #[test]
    fn provider_pool_fields_deserialize_with_defaults() {
        // Pool fields absent → single-key defaults.
        let single: ProviderSnapshot = serde_json::from_value(serde_json::json!({
            "id": "p", "protocol": "openai", "baseUrl": "u", "apiKey": "sk-1", "enabled": true
        }))
        .unwrap();
        assert!(single.api_keys.is_empty());
        assert!(!single.rotation_enabled);
        assert!(single.rotation_strategy.is_none());

        // Pool fields present → carried through.
        let pooled: ProviderSnapshot = serde_json::from_value(serde_json::json!({
            "id": "p", "protocol": "openai", "baseUrl": "u", "enabled": true,
            "apiKeys": ["sk-a", "sk-b"], "rotationEnabled": true,
            "rotationStrategy": "least-used"
        }))
        .unwrap();
        assert_eq!(
            pooled.api_keys,
            vec!["sk-a".to_string(), "sk-b".to_string()]
        );
        assert!(pooled.rotation_enabled);
        assert_eq!(pooled.rotation_strategy.as_deref(), Some("least-used"));
    }

    #[test]
    fn validates_v2_policy_and_alias_distribution() {
        let value = serde_json::json!({
            "aliases": [{
                "alias": "fast",
                "distribution": "round-robin",
                "entries": [
                    { "providerId": "groq", "modelId": "llama", "weight": 1 },
                    { "providerId": "anthropic", "modelId": "claude", "weight": 1 }
                ]
            }],
            "providers": [
                { "id": "groq", "protocol": "openai", "baseUrl": "https://g/v1", "enabled": true },
                { "id": "anthropic", "protocol": "anthropic", "baseUrl": "https://a/v1", "enabled": true }
            ],
            "routingPolicy": {
                "schemaVersion": 2,
                "policyRevision": "7",
                "auto": { "modelId": "auto", "strategy": "reliability", "candidateAliases": ["fast"] },
                "maxFallbackAttempts": 3
            },
            "generatedAtMs": 7
        });
        let snapshot: RoutingSnapshot = serde_json::from_value(value).unwrap();
        assert_eq!(snapshot.aliases[0].distribution.as_str(), "round-robin");
        assert_eq!(snapshot.routing_policy.as_ref().unwrap().schema_version, 2);
        assert!(snapshot.validate().is_ok());
    }

    fn routed(patch: impl FnOnce(&mut serde_json::Value)) -> RoutingSnapshot {
        let mut value = serde_json::json!({
          "aliases": [
            { "alias": "fast", "entries": [{ "providerId": "groq", "modelId": "m" }] }
          ],
          "providers": [
            { "id": "groq", "protocol": "openai", "baseUrl": "https://g/v1", "enabled": true },
            { "id": "openai", "protocol": "openai", "baseUrl": "https://o/v1", "enabled": true }
          ],
          "routingPolicy": {
            "schemaVersion": 2,
            "policyRevision": "1",
            "auto": { "modelId": "auto", "strategy": "reliability", "candidateAliases": ["fast"] },
            "maxFallbackAttempts": 3
          },
          "generatedAtMs": 1
        });
        patch(&mut value);
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn one_bad_setting_leaves_every_other_provider_and_alias_in_service() {
        let mut snapshot = routed(|value| {
            let aliases = value["aliases"].as_array_mut().unwrap();
            aliases.push(serde_json::json!(
                { "alias": "FAST", "entries": [{ "providerId": "openai", "modelId": "x" }] }));
            aliases.push(serde_json::json!(
                { "alias": "Auto", "entries": [{ "providerId": "openai", "modelId": "x" }] }));
            aliases.push(serde_json::json!({ "alias": "negative", "entries": [
                { "providerId": "openai", "modelId": "x", "weight": -1 },
                { "providerId": "groq", "modelId": "m" }
            ]}));
            value["providers"].as_array_mut().unwrap().push(serde_json::json!({
                "id": "leaky", "protocol": "openai", "baseUrl": "https://l/v1", "enabled": true,
                "apiKey": "sk-secret",
                "transport": { "authScheme": "bearer", "staticHeaders": [["authorization", "sk-secret"]] }
            }));
            value["routingPolicy"]["auto"]["thresholds"] =
                serde_json::json!({ "balanced": 0.7, "powerful": 0.3 });
        });
        assert!(snapshot.validate().is_err());

        let problems = snapshot.leave_out_invalid();
        let codes: Vec<_> = problems.iter().map(|problem| problem.code).collect();
        assert_eq!(
            codes,
            [
                SnapshotProblemCode::ProviderHeader,
                SnapshotProblemCode::AliasDuplicate,
                SnapshotProblemCode::AliasReserved,
                SnapshotProblemCode::AliasEntryInvalid,
                SnapshotProblemCode::ThresholdsInvalid,
            ]
        );
        assert!(!serde_json::to_string(&problems)
            .unwrap()
            .contains("sk-secret"));

        let providers: Vec<_> = snapshot.providers.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(providers, ["groq", "openai"]);
        let aliases: Vec<_> = snapshot.aliases.iter().map(|a| a.alias.as_str()).collect();
        assert_eq!(aliases, ["fast", "negative"]);
        // The first alias of a name is the one that counts, as in the app.
        assert_eq!(snapshot.aliases[0].entries[0].provider_id, "groq");
        assert_eq!(snapshot.aliases[1].entries.len(), 1);
        assert!(snapshot.validate().is_ok());
    }

    #[test]
    fn every_value_the_settings_page_accepts_is_served() {
        let mut snapshot = routed(|value| {
            value["aliases"][0]["distribution"] = serde_json::json!("weighted");
            value["aliases"][0]["entries"] = serde_json::json!([
                { "providerId": "groq", "modelId": "m", "weight": 1.5 },
                { "providerId": "groq", "modelId": "m", "weight": 0 },
                { "providerId": "gone", "modelId": "m" }
            ]);
            value["routingPolicy"]["maxFallbackAttempts"] = serde_json::json!(0);
            value["routingPolicy"]["auto"]["candidateAliases"] = serde_json::json!(["missing"]);
            value["routingPolicy"]["providerConstraints"] = serde_json::json!([
                { "providerId": "groq", "enabled": true, "maxRequestsPerMinute": 0.5 },
                { "providerId": "gone", "enabled": true, "maxRequestsPerMinute": 5 }
            ]);
        });
        assert_eq!(snapshot.validate(), Ok(()));
        assert!(snapshot.leave_out_invalid().is_empty());
        assert_eq!(snapshot.aliases[0].entries.len(), 3);
    }

    #[test]
    fn a_threshold_that_is_no_number_is_reported_and_the_rest_is_served() {
        for thresholds in [
            serde_json::json!({ "balanced": null, "powerful": 0.8 }),
            serde_json::json!({ "balanced": 0.2 }),
            serde_json::json!({ "balanced": 0.5, "powerful": 0.5 }),
        ] {
            let mut snapshot =
                routed(|value| value["routingPolicy"]["auto"]["thresholds"] = thresholds);
            let problems = snapshot.leave_out_invalid();
            assert_eq!(problems.len(), 1);
            assert_eq!(problems[0].code, SnapshotProblemCode::ThresholdsInvalid);
            assert!(snapshot
                .routing_policy
                .as_ref()
                .unwrap()
                .auto
                .thresholds
                .is_none());
            assert_eq!(snapshot.aliases.len(), 1);
        }
    }

    #[test]
    fn a_strategy_only_the_app_can_run_is_reported_not_refused() {
        let mut snapshot =
            routed(|value| value["routingPolicy"]["auto"]["strategy"] = "plugin:x".into());
        assert!(snapshot.leave_out_invalid().is_empty());
        let auto = &snapshot.routing_policy.as_ref().unwrap().auto;
        assert_eq!(auto.strategy, "reliability");
        assert_eq!(auto.strategy_unavailable.as_deref(), Some("plugin:x"));
    }

    #[test]
    fn a_snapshot_its_publisher_got_wrong_is_refused_whole() {
        for patch in [
            ("/routingPolicy/schemaVersion", serde_json::json!(3)),
            ("/routingPolicy/policyRevision", serde_json::json!(" ")),
            ("/routingPolicy/auto/modelId", serde_json::json!("best")),
        ] {
            let snapshot = routed(|value| *value.pointer_mut(patch.0).unwrap() = patch.1.clone());
            assert!(snapshot.check_envelope().is_err(), "{}", patch.0);
        }
        let unowned = routed(|value| value["profileVersion"] = serde_json::json!(4));
        assert!(unowned.check_envelope().is_err());
        assert!(routed(|_| {}).check_envelope().is_ok());
    }

    #[test]
    fn the_data_policy_binds_what_cognia_chooses() {
        let policy = |policy: serde_json::Value| {
            routed(|value| {
                value["providers"][0]["locality"] = serde_json::json!("local");
                value["providers"][1]["locality"] = serde_json::json!("remote");
                value["routingPolicy"]["dataPolicy"] = policy;
            })
        };
        let any = policy(serde_json::json!({ "locality": "any" }));
        assert!(any.may_choose("groq", None, false) && any.may_choose("openai", None, false));
        // The caller may ask for local providers on its own.
        assert!(any.may_choose("groq", None, true) && !any.may_choose("openai", None, true));

        let local = policy(serde_json::json!({ "locality": "local-only" }));
        assert!(local.may_choose("groq", None, false));
        assert!(!local.may_choose("openai", None, false));
        assert!(local.may_choose("openai", Some("local"), false));

        let listed = policy(serde_json::json!({
            "locality": "any", "allowedProviderIds": ["openai"], "excludedProviderIds": []
        }));
        assert!(!listed.may_choose("groq", None, false));
        assert!(listed.may_choose("openai", None, false));

        let excluded = policy(serde_json::json!({
            "locality": "any", "excludedProviderIds": ["openai"]
        }));
        assert!(!excluded.may_choose("openai", None, false));
    }

    #[test]
    fn a_provider_prefix_is_the_longest_id_and_a_listed_model_wins() {
        let snapshot = routed(|value| {
            value["providers"] = serde_json::json!([
                { "id": "acct", "protocol": "openai", "baseUrl": "https://a/v1", "enabled": true,
                  "models": ["llama3:8b"] },
                { "id": "acct:eu", "protocol": "openai", "baseUrl": "https://e/v1", "enabled": true },
                { "id": "llama3", "protocol": "openai", "baseUrl": "https://l/v1", "enabled": true }
            ]);
        });
        let split = |model| {
            snapshot
                .split_provider(model)
                .map(|(provider, rest)| (provider.id.as_str(), rest))
        };
        assert_eq!(split("acct:eu:m"), Some(("acct:eu", "m")));
        assert_eq!(split("acct:llama3:8b"), Some(("acct", "llama3:8b")));
        // A model id with a colon in it is not a provider and a model.
        assert_eq!(split("llama3:8b"), None);
        assert_eq!(split("acct:"), None);
        assert_eq!(split("ghost:m"), None);
    }

    #[test]
    fn validates_decision_model_metadata_fields() {
        let valid: RoutingSnapshot = serde_json::from_value(serde_json::json!({
          "providers": [{
            "id": "aiden",
            "protocol": "openai",
            "baseUrl": "http://127.0.0.1:8788/v1",
            "enabled": true,
            "models": ["gemini-decision-2"],
            "modelMetadata": [{
              "id": "gemini-decision-2",
              "supportsDecisions": true,
              "supportedEndpoints": ["/api/v1/systemone"]
            }]
          }],
          "generatedAtMs": 1
        }))
        .unwrap();
        assert!(valid.validate().is_ok());

        let bad: RoutingSnapshot = serde_json::from_value(serde_json::json!({
          "providers": [{
            "id": "aiden",
            "protocol": "openai",
            "baseUrl": "http://127.0.0.1:8788/v1",
            "enabled": true,
            "modelMetadata": [{
              "id": "gemini-decision-2",
              "supportedEndpoints": [123]
            }]
          }],
          "generatedAtMs": 1
        }))
        .unwrap();
        assert!(bad.validate().unwrap_err().contains("supportedEndpoints"));
    }
}
