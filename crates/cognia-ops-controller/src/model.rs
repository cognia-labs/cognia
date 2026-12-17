//! Domain data types shared across the ops controller API, storage, and agent gateway.

use chrono::{DateTime, Utc};
use cognia_deployment::{OperationKind, OperationState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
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
    pub release_digest: Option<String>,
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
    pub capabilities: ProviderCapabilities,
}

/// Supported topologies, snapshot/secret/TLS providers, and object-store protocols advertised by the controller.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub topologies: Vec<String>,
    pub snapshot_providers: Vec<String>,
    pub secret_providers: Vec<String>,
    pub tls_providers: Vec<String>,
    pub object_store_protocols: Vec<String>,
    pub requires_provider_credentials: bool,
}

impl Default for ProviderCapabilities {
    fn default() -> Self {
        Self {
            topologies: vec!["compose".into(), "kubernetes".into()],
            snapshot_providers: vec!["kubernetes-csi".into(), "external-command".into()],
            secret_providers: vec![
                "file".into(),
                "kubernetes".into(),
                "vault".into(),
                "aws-secrets-manager".into(),
            ],
            tls_providers: vec![
                "ingress".into(),
                "acme-http01".into(),
                "acme-dns01".into(),
                "existing".into(),
            ],
            object_store_protocols: vec!["s3-compatible".into()],
            requires_provider_credentials: false,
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
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecoveryPointKind {
    Snapshot,
    ObjectStore,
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

/// Authenticated deploy agent identity resolved from a verified client certificate fingerprint.
#[derive(Clone, Debug)]
pub struct AgentIdentity {
    pub tenant_id: String,
    pub target_id: String,
    pub agent_id: String,
}
