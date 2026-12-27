//! Local Docker CUA A12 8-attribute integrity verification and `client.local`
//! personal-only enforcement (ADR-0272 F12 / §7.1 / A12).
//!
//! Every `create`, `adopt`, `start`, `resume`, `reconnect`, and `exec` path on
//! a local personal Docker CUA sandbox must verify all 8 immutable attributes
//! before accepting an existing container — refusing adoption by connection ID,
//! name, or image tag alone and isolating any tampered instance.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

/// Hardened defaults for local personal Docker CUA sandboxes (ADR-0272 §7.1).
pub const DEFAULT_CUA_DISK_MB: u64 = 8192;
pub const DEFAULT_CUA_MAX_DURATION_SECS: u64 = 3600;

const APPROVED_SUPERVISOR_CAPS: [&str; 5] = [
    "SETUID",
    "SETGID",
    "CHOWN",
    "DAC_OVERRIDE",
    "FOWNER",
];

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CuaMountSpec {
    pub source: String,
    pub target: String,
    pub read_only: bool,
}

/// Expected immutable ownership & configuration bound when the container was created.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A12ExpectedContainer {
    pub account_id: String,
    pub host_id: String,
    pub container_id: String,
    pub generation: u64,
    pub image_digest: String,
    pub entrypoint_cmd: Vec<String>,
    pub exec_user: String,
    pub max_nano_cpus: i64,
    pub max_memory_bytes: i64,
    pub max_pids_limit: i64,
    pub expected_mounts: Vec<CuaMountSpec>,
    pub expected_network_mode: String,
    pub expected_publish_addr: String,
}

/// Live attributes inspected from Docker before `adopt` / `start` / `resume` / `reconnect` / `exec`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A12ObservedContainer {
    pub account_id: Option<String>,
    pub host_id: Option<String>,
    pub container_id: String,
    pub generation: Option<u64>,
    pub image_digest: String,
    pub entrypoint_cmd: Vec<String>,
    pub exec_user: Option<String>,
    pub nano_cpus: i64,
    pub memory_bytes: i64,
    pub pids_limit: i64,
    pub mounts: Vec<CuaMountSpec>,
    pub cap_drop: Vec<String>,
    pub cap_add: Vec<String>,
    pub privileged: bool,
    pub devices: Vec<String>,
    pub network_mode: String,
    pub publish_addr: String,
    pub read_only_rootfs: bool,
    pub security_opts: Vec<String>,
}

/// Verify all 8 A12 attributes; returns every violated attribute so tampered
/// containers are immediately refused and quarantined instead of adopted.
pub fn verify_a12_container_integrity(
    expected: &A12ExpectedContainer,
    observed: &A12ObservedContainer,
) -> Result<(), Vec<String>> {
    let mut violations = Vec::new();

    // 1. Ownership & immutable container identity (never adopt by name/connectionId alone)
    if expected.account_id.is_empty()
        || expected.host_id.is_empty()
        || expected.generation == 0
        || observed.account_id.as_deref() != Some(expected.account_id.as_str())
        || observed.host_id.as_deref() != Some(expected.host_id.as_str())
        || observed.container_id != expected.container_id
        || observed.generation != Some(expected.generation)
    {
        violations.push("a12_identity_or_generation_mismatch".into());
    }

    // 2. Immutable image digest
    if !observed
        .image_digest
        .strip_prefix("sha256:")
        .is_some_and(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        || observed.image_digest != expected.image_digest
    {
        violations.push("a12_image_digest_mismatch".into());
    }

    // 3. Startup command & non-root exec user
    if observed.entrypoint_cmd != expected.entrypoint_cmd {
        violations.push("a12_entrypoint_cmd_tampered".into());
    }
    match observed.exec_user.as_deref() {
        Some(u)
            if u == expected.exec_user
                && !u.is_empty()
                && u != "0"
                && !u.eq_ignore_ascii_case("root") => {}
        _ => violations.push("a12_exec_user_tampered_or_root".into()),
    }

    // 4. Hard non-zero resource ceilings (CPU, Memory, PIDs)
    if observed.nano_cpus <= 0 || observed.nano_cpus > expected.max_nano_cpus {
        violations.push("a12_cpu_limit_missing_or_widened".into());
    }
    if observed.memory_bytes <= 0 || observed.memory_bytes > expected.max_memory_bytes {
        violations.push("a12_memory_limit_missing_or_widened".into());
    }
    if observed.pids_limit <= 0 || observed.pids_limit > expected.max_pids_limit {
        violations.push("a12_pids_limit_missing_or_widened".into());
    }

    // 5. Exact mounts (source, target, rw) — no extra binds or rw escalation
    if observed.mounts != expected.expected_mounts {
        violations.push("a12_mounts_tampered".into());
    }

    // 6. Capabilities, privileged flag & bare devices
    let drops_all = observed
        .cap_drop
        .iter()
        .any(|c| c.eq_ignore_ascii_case("ALL"));
    let allowed_caps: BTreeSet<&str> = APPROVED_SUPERVISOR_CAPS.into_iter().collect();
    let bad_cap = observed.cap_add.iter().any(|c| {
        let normalized = c.trim().to_ascii_uppercase();
        let stripped = normalized.strip_prefix("CAP_").unwrap_or(&normalized);
        !allowed_caps.contains(stripped)
    });
    if !drops_all || bad_cap || observed.privileged || !observed.devices.is_empty() {
        violations.push("a12_capabilities_privilege_or_devices_tampered".into());
    }

    // 7. Loopback publish address & expected network mode (never 0.0.0.0 or host network)
    if observed.publish_addr != "127.0.0.1"
        || observed.publish_addr != expected.expected_publish_addr
        || observed.network_mode != expected.expected_network_mode
        || observed.network_mode.eq_ignore_ascii_case("host")
    {
        violations.push("a12_network_or_publish_addr_tampered".into());
    }

    // 8. Read-only rootfs & security options (no unconfined profiles, no-new-privileges required)
    let has_nnp = observed.security_opts.iter().any(|opt| {
        matches!(
            opt.as_str(),
            "no-new-privileges" | "no-new-privileges:true" | "no-new-privileges=true"
        )
    });
    let has_unconfined = observed.security_opts.iter().any(|opt| {
        let lower = opt.to_ascii_lowercase();
        lower.contains("unconfined") || lower.contains("label=disable")
    });
    if !observed.read_only_rootfs || !has_nnp || has_unconfined {
        violations.push("a12_security_opts_or_readonly_rootfs_tampered".into());
    }

    if violations.is_empty() {
        Ok(())
    } else {
        Err(violations)
    }
}

/// Hard-lock all 20 `cua_sandbox_*` commands to personal `client.local` devices
/// (ADR-0272 §3.3 / §7.1 / A12).
pub fn enforce_cua_client_local_only(
    is_org_remote_context: bool,
    attempts_managed_desktop_claim: bool,
) -> Result<(), &'static str> {
    if is_org_remote_context {
        return Err("cua_sandbox_forbidden_in_org_remote_context");
    }
    if attempts_managed_desktop_claim {
        return Err("local_cua_cannot_claim_managed_desktop_allocation");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn baseline() -> (A12ExpectedContainer, A12ObservedContainer) {
        let digest = format!("sha256:{}", "a".repeat(64));
        let mount = CuaMountSpec {
            source: "/Users/alice/work".into(),
            target: "/workspace".into(),
            read_only: false,
        };
        let exp = A12ExpectedContainer {
            account_id: "acc_local_1".into(),
            host_id: "mac-local-1".into(),
            container_id: "cid_immutable_9f2a".into(),
            generation: 2,
            image_digest: digest.clone(),
            entrypoint_cmd: vec!["/usr/bin/supervisord".into()],
            exec_user: "cua".into(),
            max_nano_cpus: 2_000_000_000,
            max_memory_bytes: 4096 * 1024 * 1024,
            max_pids_limit: 512,
            expected_mounts: vec![mount.clone()],
            expected_network_mode: "none".into(),
            expected_publish_addr: "127.0.0.1".into(),
        };
        let obs = A12ObservedContainer {
            account_id: Some("acc_local_1".into()),
            host_id: Some("mac-local-1".into()),
            container_id: "cid_immutable_9f2a".into(),
            generation: Some(2),
            image_digest: digest,
            entrypoint_cmd: vec!["/usr/bin/supervisord".into()],
            exec_user: Some("cua".into()),
            nano_cpus: 2_000_000_000,
            memory_bytes: 4096 * 1024 * 1024,
            pids_limit: 512,
            mounts: vec![mount],
            cap_drop: vec!["ALL".into()],
            cap_add: vec!["SETUID".into(), "SETGID".into()],
            privileged: false,
            devices: vec![],
            network_mode: "none".into(),
            publish_addr: "127.0.0.1".into(),
            read_only_rootfs: true,
            security_opts: vec!["no-new-privileges:true".into()],
        };
        (exp, obs)
    }

    #[test]
    fn a12_refuses_disabled_no_new_privileges_and_short_image_ids() {
        let (mut exp, mut obs) = baseline();
        obs.security_opts = vec!["no-new-privileges=false".into()];
        assert!(verify_a12_container_integrity(&exp, &obs).is_err());
        obs.security_opts = vec!["no-new-privileges".into()];
        exp.image_digest = "sha256:123".into();
        obs.image_digest = exp.image_digest.clone();
        assert!(verify_a12_container_integrity(&exp, &obs).is_err());
    }

    #[test]
    fn a12_verifies_all_eight_attributes_and_rejects_every_tampered_field() {
        let (exp, obs) = baseline();
        assert_eq!(verify_a12_container_integrity(&exp, &obs), Ok(()));

        // 1. Forged generation / foreign account
        let mut t1 = obs.clone();
        t1.generation = Some(1);
        assert!(verify_a12_container_integrity(&exp, &t1)
            .unwrap_err()
            .contains(&"a12_identity_or_generation_mismatch".to_string()));

        // 2. Unpinned / drifted image digest
        let mut t2 = obs.clone();
        t2.image_digest = "ghcr.io/trycua/cua-xfce:latest".into();
        assert!(verify_a12_container_integrity(&exp, &t2)
            .unwrap_err()
            .contains(&"a12_image_digest_mismatch".to_string()));

        // 3. UID 0 / root exec user tamper
        let mut t3 = obs.clone();
        t3.exec_user = Some("0".into());
        assert!(verify_a12_container_integrity(&exp, &t3)
            .unwrap_err()
            .contains(&"a12_exec_user_tampered_or_root".to_string()));

        // 4. Uncapped memory
        let mut t4 = obs.clone();
        t4.memory_bytes = 0;
        assert!(verify_a12_container_integrity(&exp, &t4)
            .unwrap_err()
            .contains(&"a12_memory_limit_missing_or_widened".to_string()));

        // 5. Extra bind mount
        let mut t5 = obs.clone();
        t5.mounts.push(CuaMountSpec {
            source: "/".into(),
            target: "/host".into(),
            read_only: false,
        });
        assert!(verify_a12_container_integrity(&exp, &t5)
            .unwrap_err()
            .contains(&"a12_mounts_tampered".to_string()));

        // 6. SYS_ADMIN / privileged / bare device
        let mut t6 = obs.clone();
        t6.cap_add.push("SYS_ADMIN".into());
        assert!(verify_a12_container_integrity(&exp, &t6)
            .unwrap_err()
            .contains(&"a12_capabilities_privilege_or_devices_tampered".to_string()));

        // 7. 0.0.0.0 publish address
        let mut t7 = obs.clone();
        t7.publish_addr = "0.0.0.0".into();
        assert!(verify_a12_container_integrity(&exp, &t7)
            .unwrap_err()
            .contains(&"a12_network_or_publish_addr_tampered".to_string()));

        // 8. seccomp=unconfined
        let mut t8 = obs;
        t8.security_opts.push("seccomp=unconfined".into());
        assert!(verify_a12_container_integrity(&exp, &t8)
            .unwrap_err()
            .contains(&"a12_security_opts_or_readonly_rootfs_tampered".to_string()));
    }

    #[test]
    fn cua_sandbox_commands_stay_locked_to_client_local_only() {
        assert_eq!(enforce_cua_client_local_only(true, false), Err("cua_sandbox_forbidden_in_org_remote_context"));
        assert_eq!(enforce_cua_client_local_only(false, true), Err("local_cua_cannot_claim_managed_desktop_allocation"));
        assert_eq!(enforce_cua_client_local_only(false, false), Ok(()));
    }
}
