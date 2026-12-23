//! F09 non-root sandbox spec enforcement & F14 5-path live capability proofs
//! (ADR-0272 §4.2–§4.3).
//!
//! - Enforces explicit non-root UID/GID (`10001`), zero effective capabilities,
//!   `no-new-privileges`, `seccomp`, read-only rootfs, digest-pinned image,
//!   and Off egress (forbidding `local-process` / `hostProcess` / `uid=0` in
//!   multi-tenant mode).
//! - Separately attests the five capability paths (`processReady`,
//!   `personalExecution`, `workspaceExecution`, `memberDesktop`, `assistance`)
//!   with time-bounded proofs bound to Host, deployment generation, provider,
//!   image, policy, kernel, storage enforcement, network, and template digest.
//!   Never deduces `personalExecution` from a remote VM provider or `assistance`
//!   from `memberDesktop`.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// Canonical non-root workload UID/GID required across multi-tenant sandboxes (ADR-0272 F09).
pub const SANDBOX_NON_ROOT_UID: u32 = 10001;
pub const SANDBOX_NON_ROOT_GID: u32 = 10001;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EgressPolicy {
    /// Strict Off egress (generic DNS also disabled; model calls go via route-ticket proxy).
    Off,
    /// Explicitly probed project allowlist (DNS, redirects, rebinding, port & bandwidth verified).
    VerifiedAllowlist,
    /// Arbitrary internet access (forbidden for org personal runs).
    Open,
}

/// Effective container/sandbox spec validated before multi-tenant spawn (F09).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MultiTenantSandboxSpec {
    pub runtime: String,
    pub image_ref: String,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    pub supplementary_groups: Vec<u32>,
    pub effective_capabilities: Vec<String>,
    pub no_new_privileges: bool,
    pub seccomp_enabled: bool,
    pub read_only_rootfs: bool,
    pub privileged: bool,
    pub egress: EgressPolicy,
    pub is_personal_run: bool,
}

/// Validate a sandbox spec against ADR-0272 F09 multi-tenant floor.
pub fn enforce_non_root_sandbox_spec(spec: &MultiTenantSandboxSpec) -> Result<(), &'static str> {
    if matches!(spec.runtime.as_str(), "local-process" | "hostProcess" | "host" | "") {
        return Err("org_host_process_forbidden");
    }
    if spec.privileged {
        return Err("sandbox_privileged_forbidden");
    }
    if !spec.image_ref.rsplit_once('@').is_some_and(|(name, digest)| !name.is_empty() && pinned_digest(digest)) {
        return Err("bundle_unpinned");
    }
    match (spec.uid, spec.gid) {
        (Some(uid), Some(gid)) if uid >= 1000 && gid >= 1000 => {}
        _ => return Err("sandbox_explicit_non_root_uid_gid_required"),
    }
    if !spec.supplementary_groups.is_empty() {
        return Err("sandbox_supplementary_groups_forbidden");
    }
    if !spec.effective_capabilities.is_empty() {
        return Err("sandbox_effective_capabilities_must_be_empty");
    }
    if !spec.no_new_privileges {
        return Err("sandbox_no_new_privileges_required");
    }
    if !spec.seccomp_enabled {
        return Err("sandbox_seccomp_required");
    }
    if !spec.read_only_rootfs {
        return Err("sandbox_readonly_rootfs_required");
    }
    if spec.is_personal_run && spec.egress != EgressPolicy::Off {
        return Err("personal_run_requires_off_egress");
    }
    if !spec.is_personal_run && spec.egress == EgressPolicy::Open {
        return Err("project_run_open_egress_forbidden_without_verified_allowlist");
    }
    Ok(())
}

fn pinned_digest(digest: &str) -> bool {
    digest.strip_prefix("sha256:").is_some_and(|hash| hash.len() == 64
        && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

/// The five independently proved capability paths (ADR-0272 F14 / §4.3).
#[derive(Clone, Copy, Debug, Hash, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityPath {
    ProcessReady,
    PersonalExecution,
    WorkspaceExecution,
    MemberDesktop,
    Assistance,
}

/// Immutable proof artifact produced by a synthetic, quota-bounded probe (never touching user data).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CapabilityProof {
    pub path: CapabilityPath,
    pub host_id: String,
    pub deployment_generation: u64,
    pub provider: String,
    pub image_digest: String,
    pub policy_digest: String,
    pub kernel_version: String,
    pub storage_hard_quota_enforced: bool,
    pub local_runsc_mount_verified: bool,
    pub network_off_verified: bool,
    pub provider_freeze_and_receipt_verified: bool,
    pub per_recipient_stream_revoke_verified: bool,
    pub template_digest: String,
    pub proved_at: Instant,
    pub expires_at: Instant,
}

impl CapabilityProof {
    /// Check path-specific minimum evidence (ADR-0272 §4.3 table).
    /// Explicitly blocks invalid cross-path deductions!
    pub fn satisfies_minimum_evidence(&self) -> Result<(), &'static str> {
        if self.host_id.is_empty() || !self.image_digest.starts_with("sha256:") {
            return Err("proof_missing_host_or_image_digest");
        }
        match self.path {
            CapabilityPath::ProcessReady => Ok(()),
            CapabilityPath::PersonalExecution => {
                // Remote VM alone NEVER proves local personal volume mount!
                if self.provider != "docker" || !self.local_runsc_mount_verified {
                    return Err("personal_exec_requires_local_runsc_and_fixed_mount_proof");
                }
                if !self.network_off_verified {
                    return Err("personal_exec_requires_off_egress_proof");
                }
                if !self.storage_hard_quota_enforced {
                    return Err("personal_exec_requires_write_time_storage_quota_proof");
                }
                Ok(())
            }
            CapabilityPath::WorkspaceExecution => {
                if !self.storage_hard_quota_enforced || !self.network_off_verified {
                    return Err("workspace_exec_requires_storage_quota_proof");
                }
                Ok(())
            }
            CapabilityPath::MemberDesktop => {
                if !self.provider_freeze_and_receipt_verified {
                    return Err("provider_freeze_unverified");
                }
                if !self.network_off_verified {
                    return Err("member_desktop_requires_off_egress_proof");
                }
                Ok(())
            }
            CapabilityPath::Assistance => {
                if !self.per_recipient_stream_revoke_verified {
                    return Err("assistance_requires_per_recipient_stream_revoke_proof");
                }
                Ok(())
            }
        }
    }
}

/// Receipt from the privileged deployment probe. Its directory is a dedicated
/// read-only mount outside every member-accessible tree. Never accept these
/// fields from a spawn request or turn runtime enumeration into a receipt.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProbeReceipt {
    path: CapabilityPath,
    host_id: String,
    deployment_generation: u64,
    provider: String,
    image_digest: String,
    template_digest: String,
    policy_digest: String,
    kernel_version: String,
    proved_at_ms: u64,
    expires_at_ms: u64,
    storage_hard_quota_enforced: bool,
    local_runsc_mount_verified: bool,
    network_off_verified: bool,
    provider_freeze_and_receipt_verified: bool,
    per_recipient_stream_revoke_verified: bool,
}

impl ProbeReceipt {
    pub(crate) fn into_proof(self, path: CapabilityPath, kernel: &str, wall_ms: u64, now: Instant)
        -> Result<CapabilityProof, &'static str> {
        if self.path != path || self.provider.is_empty() || self.policy_digest.is_empty()
            || self.deployment_generation == 0 || self.kernel_version != kernel || kernel.is_empty()
            || !pinned_digest(&self.image_digest) || !pinned_digest(&self.template_digest) {
            return Err("capability_proof_context_mismatch");
        }
        if self.proved_at_ms > wall_ms || self.expires_at_ms <= wall_ms
            || self.expires_at_ms.saturating_sub(self.proved_at_ms) > 300_000 {
            return Err("capability_proof_expired");
        }
        let proof = CapabilityProof {
            path, host_id: self.host_id, deployment_generation: self.deployment_generation,
            provider: self.provider, image_digest: self.image_digest, template_digest: self.template_digest,
            policy_digest: self.policy_digest, kernel_version: self.kernel_version,
            storage_hard_quota_enforced: self.storage_hard_quota_enforced,
            local_runsc_mount_verified: self.local_runsc_mount_verified,
            network_off_verified: self.network_off_verified,
            provider_freeze_and_receipt_verified: self.provider_freeze_and_receipt_verified,
            per_recipient_stream_revoke_verified: self.per_recipient_stream_revoke_verified,
            proved_at: now.checked_sub(Duration::from_millis(wall_ms - self.proved_at_ms))
                .ok_or("capability_proof_expired")?,
            expires_at: now + Duration::from_millis(self.expires_at_ms - wall_ms),
        };
        proof.satisfies_minimum_evidence()?;
        Ok(proof)
    }
}

/// Live proof registry enforcing time-bounded attestation and instant drift shutdown.
#[derive(Default)]
pub struct CapabilityProofRegistry {
    proofs: HashMap<CapabilityPath, CapabilityProof>,
    drift_reasons: HashMap<CapabilityPath, String>,
}

impl CapabilityProofRegistry {
    pub fn record_proof(&mut self, proof: CapabilityProof) -> Result<(), &'static str> {
        proof.satisfies_minimum_evidence()?;
        let path = proof.path;
        self.drift_reasons.remove(&path);
        self.proofs.insert(path, proof);
        Ok(())
    }

    /// Close a path immediately when runtime/network/storage/config drifts (e.g. `runsc` lost).
    pub fn record_drift(&mut self, path: CapabilityPath, reason: impl Into<String>) {
        self.proofs.remove(&path);
        self.drift_reasons.insert(path, reason.into());
    }

    /// Check whether `path` is currently admitted for `(host_id, deployment_generation, policy_digest)`.
    pub fn verify_active(
        &self,
        path: CapabilityPath,
        expected_host_id: &str,
        expected_generation: u64,
        expected_policy_digest: &str,
        now: Instant,
    ) -> Result<&CapabilityProof, String> {
        if let Some(reason) = self.drift_reasons.get(&path) {
            return Err(format!("capability_drift_closed:{reason}"));
        }
        let Some(proof) = self.proofs.get(&path) else {
            return Err("sandbox_probe_required".into());
        };
        if now < proof.proved_at || now >= proof.expires_at {
            return Err("capability_proof_expired".into());
        }
        if proof.host_id != expected_host_id
            || proof.deployment_generation != expected_generation
            || proof.policy_digest != expected_policy_digest
        {
            return Err("capability_proof_context_mismatch".into());
        }
        proof.satisfies_minimum_evidence().map_err(str::to_string)?;
        Ok(proof)
    }

    pub fn ttl_remaining(&self, path: CapabilityPath, now: Instant) -> Option<Duration> {
        self.proofs
            .get(&path)
            .map(|p| p.expires_at.saturating_duration_since(now))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measured_receipts_are_bound_to_path_kernel_digest_and_a_short_interval() {
        let digest = format!("sha256:{}", "a".repeat(64));
        let receipt = |start, end| ProbeReceipt {
            path: CapabilityPath::PersonalExecution, host_id: "host".into(), deployment_generation: 1,
            provider: "docker".into(), image_digest: digest.clone(), template_digest: digest.clone(),
            policy_digest: "rev-3".into(), kernel_version: "linux".into(), proved_at_ms: start,
            expires_at_ms: end, storage_hard_quota_enforced: true, local_runsc_mount_verified: true,
            network_off_verified: true, provider_freeze_and_receipt_verified: false,
            per_recipient_stream_revoke_verified: false,
        };
        let path = CapabilityPath::PersonalExecution;
        let now = Instant::now();
        assert!(receipt(1, 100).into_proof(path, "linux", 10, now).is_ok());
        assert!(receipt(1, 100).into_proof(CapabilityPath::WorkspaceExecution, "linux", 10, now).is_err());
        assert!(receipt(1, 100).into_proof(path, "other", 10, now).is_err());
        for (start, end) in [(1, 10), (11, 100), (1, 300002)] {
            assert!(receipt(start, end).into_proof(path, "linux", 10, now).is_err());
        }
        assert!(!pinned_digest("sha256:abc"));
    }

    fn valid_spec() -> MultiTenantSandboxSpec {
        MultiTenantSandboxSpec {
            runtime: "runsc".into(),
            image_ref: "ghcr.io/cognia-labs/runner@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
            uid: Some(SANDBOX_NON_ROOT_UID),
            gid: Some(SANDBOX_NON_ROOT_GID),
            supplementary_groups: vec![],
            effective_capabilities: vec![],
            no_new_privileges: true,
            seccomp_enabled: true,
            read_only_rootfs: true,
            privileged: false,
            egress: EgressPolicy::Off,
            is_personal_run: true,
        }
    }

    #[test]
    fn f09_enforces_explicit_non_root_readonly_root_zero_caps_and_off_egress() {
        assert_eq!(enforce_non_root_sandbox_spec(&valid_spec()), Ok(()));

        let mut root_uid = valid_spec();
        root_uid.uid = Some(0);
        assert_eq!(
            enforce_non_root_sandbox_spec(&root_uid),
            Err("sandbox_explicit_non_root_uid_gid_required")
        );

        let mut empty_uid = valid_spec();
        empty_uid.uid = None;
        assert_eq!(
            enforce_non_root_sandbox_spec(&empty_uid),
            Err("sandbox_explicit_non_root_uid_gid_required")
        );

        let mut writable_root = valid_spec();
        writable_root.read_only_rootfs = false;
        assert_eq!(
            enforce_non_root_sandbox_spec(&writable_root),
            Err("sandbox_readonly_rootfs_required")
        );

        let mut host_proc = valid_spec();
        host_proc.runtime = "local-process".into();
        assert_eq!(
            enforce_non_root_sandbox_spec(&host_proc),
            Err("org_host_process_forbidden")
        );

        let mut unpinned = valid_spec();
        unpinned.image_ref = "ghcr.io/cognia-labs/runner:latest".into();
        assert_eq!(enforce_non_root_sandbox_spec(&unpinned), Err("bundle_unpinned"));

        let mut open_net = valid_spec();
        open_net.egress = EgressPolicy::Open;
        assert_eq!(
            enforce_non_root_sandbox_spec(&open_net),
            Err("personal_run_requires_off_egress")
        );
    }

    #[test]
    fn f14_proof_registry_separates_five_paths_and_closes_on_drift_or_expiry() {
        let t0 = Instant::now();
        let mut reg = CapabilityProofRegistry::default();

        // Remote VM alone without local runsc + fixed mount proof CANNOT prove PersonalExecution
        let remote_only = CapabilityProof {
            path: CapabilityPath::PersonalExecution,
            host_id: "host-bj-01".into(),
            deployment_generation: 3,
            provider: "e2b-remote-vm".into(),
            image_digest: "sha256:abc".into(),
            policy_digest: "pol_1".into(),
            kernel_version: "6.8.0".into(),
            storage_hard_quota_enforced: true,
            local_runsc_mount_verified: false,
            network_off_verified: true,
            provider_freeze_and_receipt_verified: true,
            per_recipient_stream_revoke_verified: false,
            template_digest: "sha256:tpl".into(),
            proved_at: t0,
            expires_at: t0 + Duration::from_secs(300),
        };
        assert_eq!(
            reg.record_proof(remote_only.clone()),
            Err("personal_exec_requires_local_runsc_and_fixed_mount_proof")
        );

        // Local runsc + fixed mount + Off + disk hard quota proves PersonalExecution
        assert!(reg.record_proof(CapabilityProof {
            local_runsc_mount_verified: true, ..remote_only.clone()
        }).is_err());
        let personal_ok = CapabilityProof {
            provider: "docker".into(),
            local_runsc_mount_verified: true,
            ..remote_only
        };
        reg.record_proof(personal_ok).unwrap();
        assert!(reg
            .verify_active(CapabilityPath::PersonalExecution, "host-bj-01", 3, "pol_1", t0 + Duration::from_secs(60))
            .is_ok());
        // Expired proof closes entry
        assert_eq!(
            reg.verify_active(CapabilityPath::PersonalExecution, "host-bj-01", 3, "pol_1", t0 + Duration::from_secs(300))
                .unwrap_err(),
            "capability_proof_expired"
        );
        // Drift immediately closes entry with explicit reason
        reg.record_drift(CapabilityPath::PersonalExecution, "runsc_binary_missing");
        assert!(reg
            .verify_active(CapabilityPath::PersonalExecution, "host-bj-01", 3, "pol_1", t0)
            .unwrap_err()
            .contains("runsc_binary_missing"));
        // Unrelated path (Assistance) is never implicitly proved
        assert_eq!(
            reg.verify_active(CapabilityPath::Assistance, "host-bj-01", 3, "pol_1", t0)
                .unwrap_err(),
            "sandbox_probe_required"
        );
    }
}
