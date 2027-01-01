//! Domain data types shared across the ops controller API, storage, and agent gateway.

use chrono::{DateTime, Utc};
use cognia_deployment::agent_protocol::RestoreSource;
use cognia_deployment::{DeploymentTopology, OperationKind, OperationState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use uuid::Uuid;

/// Compact summary of a managed deployment target returned in fleet listings.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerSummary {
    pub id: String,
    pub label: String,
    pub topology: String,
    pub public_url: String,
    pub health: ServerHealth,
    /// The last release an agent verified on the target.
    pub release_digest: Option<String>,
    /// A release operation ended since then without a verified release, so the
    /// target may be running something else.
    pub release_unknown: bool,
    pub last_seen_at: Option<DateTime<Utc>>,
}

/// Aggregate health status reported for a managed deployment target.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerHealth {
    Healthy,
    Degraded,
    Unavailable,
    Unknown,
}

/// Detailed view of a deployment target including revision, certification issues, and capabilities.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerDetail {
    #[serde(flatten)]
    pub summary: ServerSummary,
    pub target_revision: i64,
    pub production_certified: bool,
    pub certification_issues: Vec<String>,
    /// What this target's own topology supports.
    pub capabilities: TopologyCapabilities,
}

/// What a deployment target may use, per topology, and the object-store protocols of either.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub topologies: BTreeMap<String, TopologyCapabilities>,
    pub object_store_protocols: Vec<String>,
    pub requires_provider_credentials: bool,
}

impl Default for ProviderCapabilities {
    fn default() -> Self {
        Self {
            topologies: DeploymentTopology::ALL
                .map(|topology| (topology.as_str().to_owned(), topology.into()))
                .into(),
            object_store_protocols: vec!["s3-compatible".into()],
            requires_provider_credentials: false,
        }
    }
}

/// The providers one topology's driver carries out.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopologyCapabilities {
    pub snapshot_providers: Vec<String>,
    pub secret_providers: Vec<String>,
    pub tls_providers: Vec<String>,
}

impl From<DeploymentTopology> for TopologyCapabilities {
    fn from(topology: DeploymentTopology) -> Self {
        let supported = topology.supported_providers();
        let names = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect();
        Self {
            snapshot_providers: names(supported.snapshots),
            secret_providers: names(supported.secrets),
            tls_providers: names(supported.tls),
        }
    }
}

/// Recorded backup snapshot or object-store archive available for target restore.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryPoint {
    pub id: String,
    pub server_id: String,
    pub created_at: DateTime<Utc>,
    pub kind: RecoveryPointKind,
    pub manifest_sha256: String,
    pub size_bytes: i64,
    pub verified: bool,
}

/// Structured backup completion payload reported by a deploy agent.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentBackupResult {
    pub recovery_points: Vec<AgentRecoveryPoint>,
}

/// Individual recovery point entry reported by a deploy agent after a backup operation.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentRecoveryPoint {
    pub id: String,
    pub kind: RecoveryPointKind,
    pub manifest_sha256: String,
    pub size_bytes: i64,
    pub verified: bool,
    pub created_at: DateTime<Utc>,
}

/// Storage mechanism backing a [`RecoveryPoint`].
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecoveryPointKind {
    Snapshot,
    ObjectStore,
}

/// What an operator asks a restore for, and what the operation keeps as its
/// request. Another source is another request, also for a repeated
/// idempotency key.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreRequest {
    pub recovery_point_id: String,
    /// Left out of the stored request for the default, so asking for the local
    /// copy by name and not naming one are the same request.
    #[serde(default, skip_serializing_if = "RestoreSource::is_local")]
    pub source: RestoreSource,
}

/// An agent bundle a target has run (ADR-0183). The controller keeps the
/// current one and the [`RETAINED_AGENT_BUNDLE_LIMIT`] before it, newest
/// `last_active_at` first, and signs the older ones into the next release so
/// projects pinned to them keep working.
///
/// [`RETAINED_AGENT_BUNDLE_LIMIT`]: cognia_deployment::agent_protocol::RETAINED_AGENT_BUNDLE_LIMIT
#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseBundle {
    pub image: String,
    pub first_active_at: DateTime<Utc>,
    pub last_active_at: DateTime<Utc>,
}

/// Persisted diagnostic log entry collected from a managed deployment target.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub id: i64,
    pub server_id: String,
    pub timestamp: DateTime<Utc>,
    pub level: String,
    pub component: String,
    pub message: String,
}

/// Stateful lifecycle operation queued by an operator and executed by a deploy agent.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    pub id: Uuid,
    #[serde(skip_serializing)]
    pub tenant_id: String,
    pub target_id: String,
    pub kind: OperationKind,
    pub state: OperationState,
    pub request: Value,
    pub result: Option<Value>,
    pub error: Option<OpsErrorBody>,
    pub created_by: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Append-only state transition event emitted for an [`Operation`].
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationEvent {
    pub id: i64,
    pub operation_id: Uuid,
    pub target_id: String,
    pub state: OperationState,
    pub timestamp: DateTime<Utc>,
    pub message: String,
}

/// Tenant-scoped wrapper pairing an [`OperationEvent`] with its owning tenant identifier.
#[derive(Clone, Debug)]
pub struct TenantOperationEvent {
    pub tenant_id: String,
    pub event: OperationEvent,
}

/// Machine-readable error envelope returned by controller APIs and failed operations.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpsErrorBody {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

/// Input parameters for queuing a new idempotent operation in the store.
#[derive(Clone, Debug)]
pub struct NewOperation {
    pub tenant_id: String,
    pub target_id: String,
    pub kind: OperationKind,
    pub request: Value,
    pub created_by: String,
    pub idempotency_key: String,
    pub admin_lease: Option<String>,
}

/// Request payload for minting a single-use admin lease authorizing a high-risk operation.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateAdminLeaseRequest {
    pub target_id: String,
    pub operation: OperationKind,
    pub ttl_seconds: Option<u64>,
}

/// Issued single-use admin lease token and expiration timestamp.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminLease {
    pub token: String,
    pub expires_at: DateTime<Utc>,
}

/// Request payload for generating a time-limited deploy agent enrollment token.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateEnrollmentTokenRequest {
    pub target_id: String,
    pub ttl_seconds: Option<u64>,
}

/// Issued one-time enrollment token and expiration timestamp for onboarding an agent.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollmentToken {
    pub token: String,
    pub expires_at: DateTime<Utc>,
}

/// Request payload submitting an enrollment token and CSR to issue an agent client certificate.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnrollAgentRequest {
    pub token: String,
    pub agent_id: String,
    pub csr_pem: String,
}

/// Enrollment response containing the signed client certificate, CA chain, and controller signing key.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollAgentResponse {
    pub target_id: String,
    pub certificate_pem: String,
    pub ca_certificate_pem: String,
    pub certificate_fingerprint: String,
    pub expires_at: DateTime<Utc>,
    pub controller_signing_key_id: String,
    pub controller_signing_key: String,
}

/// Tenant and target binding unlocked by consuming a valid enrollment token.
#[derive(Clone, Debug)]
pub struct EnrollmentGrant {
    pub tenant_id: String,
    pub target_id: String,
}

/// One connection of a deploy agent. The connection holds an operation's lease;
/// what was given to the agent stays the agent's over its next connections.
#[derive(Clone, Debug)]
pub struct AgentWorker {
    pub agent_id: String,
    pub connection_id: Uuid,
}

impl AgentWorker {
    pub fn lease_owner(&self) -> String {
        format!("{}:{}", self.agent_id, self.connection_id)
    }
}

/// An operation an agent connection may work on now.
#[derive(Clone, Debug)]
pub struct ClaimedOperation {
    pub operation: Operation,
    /// What the agent was given before, when that result is still missing. It
    /// is sent again as it was, so the agent answers from what it saved.
    pub dispatched_payload: Option<Value>,
}

/// Authenticated deploy agent identity resolved from a verified client certificate fingerprint.
#[derive(Clone, Debug)]
pub struct AgentIdentity {
    pub tenant_id: String,
    pub target_id: String,
    pub agent_id: String,
}
