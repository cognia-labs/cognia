//! Single-active guard and immutable physical volume ownership lock for one
//! tenant-owned Headless data volume (ADR-0272 F02).
//!
//! Two defenses work together:
//! 1. An advisory OS file descriptor lock (`headless-active.lock`) held while
//!    the server runs so two live processes cannot share a volume.
//! 2. An immutable ownership record (`volume-ownership.json`) bound to a random
//!    `volumeId`, `deploymentId`, `hostPublicKey`, `deploymentMode`, and
//!    monotonic `generation`. Copying a volume to a different deployment/instance,
//!    starting two Compose projects against the same named volume, or running an
//!    orphan sweep against an unowned volume is refused before any write.

use std::{
    fs::{File, OpenOptions},
    io::{Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

const LEASE_FILE_NAME: &str = "headless-active.lock";
const OWNERSHIP_FILE_NAME: &str = "volume-ownership.json";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LeaseMetadata<'a> {
    tenant_id: &'a str,
    pid: u32,
    acquired_at: String,
}

/// Immutable ownership record stamped on first claim of a physical pool volume.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumeOwnershipRecord {
    pub volume_id: String,
    pub deployment_id: String,
    pub host_public_key: String,
    pub deployment_mode: String,
    pub generation: u64,
    pub claimed_at: String,
}

/// Claim presented by a booting Host before mounting or sweeping a volume.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VolumeClaim<'a> {
    pub tenant_id: &'a str,
    pub deployment_id: &'a str,
    pub host_public_key: &'a str,
    pub deployment_mode: &'a str,
}

#[derive(Debug)]
pub struct HeadlessTenantLease {
    file: File,
    path: PathBuf,
    ownership: Option<VolumeOwnershipRecord>,
}

impl HeadlessTenantLease {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn ownership(&self) -> Option<&VolumeOwnershipRecord> {
        self.ownership.as_ref()
    }
}

impl Drop for HeadlessTenantLease {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

fn validate_non_empty(value: &str, label: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return Err(format!("{label} must contain 1 to 256 bytes"));
    }
    Ok(trimmed.to_string())
}

pub fn acquire(data_dir: &Path, tenant_id: &str) -> Result<HeadlessTenantLease, String> {
    let tenant_id = validate_non_empty(tenant_id, "headless tenant id")?;
    let lease_dir = data_dir.join(".cognia");
    std::fs::create_dir_all(&lease_dir)
        .map_err(|error| format!("create headless lease directory: {error}"))?;
    let path = lease_dir.join(LEASE_FILE_NAME);
    let mut file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        // Do not truncate before acquiring the exclusive lock: another live
        // process may own and rely on the existing lease metadata.
        .truncate(false)
        .open(&path)
        .map_err(|error| format!("open headless tenant lease {}: {error}", path.display()))?;
    file.try_lock().map_err(|error| {
        format!(
            "another cognia-server is already active for this tenant volume ({}): {error}",
            path.display()
        )
    })?;

    let metadata = serde_json::to_vec_pretty(&LeaseMetadata {
        tenant_id: &tenant_id,
        pid: std::process::id(),
        acquired_at: chrono::Utc::now().to_rfc3339(),
    })
    .map_err(|error| format!("serialize headless tenant lease: {error}"))?;
    file.set_len(0)
        .and_then(|_| file.seek(SeekFrom::Start(0)))
        .and_then(|_| file.write_all(&metadata))
        .and_then(|_| file.sync_data())
        .map_err(|error| format!("persist headless tenant lease {}: {error}", path.display()))?;

    Ok(HeadlessTenantLease {
        file,
        path,
        ownership: None,
    })
}

/// The key a volume is bound to. Without a configured one it is the deployment
/// id: whatever stands in has to be the same at the next start, or the Host
/// refuses its own volume.
pub fn volume_host_key(configured: Option<String>, deployment_id: &str) -> String {
    configured
        .map(|key| key.trim().to_owned())
        .filter(|key| !key.is_empty())
        .unwrap_or_else(|| deployment_id.to_owned())
}

/// Acquire both the live OS lock and verify/stamp immutable physical volume ownership
/// (ADR-0272 F02). Refuses startup and orphan sweep when deployment ID, Host public
/// key, or deployment mode disagree with the volume's existing ownership record.
pub fn acquire_exclusive_volume(
    data_dir: &Path,
    claim: &VolumeClaim<'_>,
) -> Result<HeadlessTenantLease, String> {
    let deployment_id = validate_non_empty(claim.deployment_id, "COGNIA_DEPLOYMENT_ID")?;
    let host_public_key = validate_non_empty(claim.host_public_key, "host public key")?;
    let deployment_mode = validate_non_empty(claim.deployment_mode, "COGNIA_DEPLOYMENT_MODE")?;

    let mut lease = acquire(data_dir, claim.tenant_id)?;
    let ownership_path = data_dir.join(".cognia").join(OWNERSHIP_FILE_NAME);
    let record = match std::fs::read_to_string(&ownership_path) {
        Ok(raw) => {
            let mut existing: VolumeOwnershipRecord = serde_json::from_str(&raw).map_err(|e| {
                format!(
                    "corrupted volume ownership record {}: {e}",
                    ownership_path.display()
                )
            })?;
            if existing.deployment_id != deployment_id {
                return Err(format!(
                    "volume_ownership_conflict: volume {} belongs to deployment {:?}, refusing claim by {:?}",
                    existing.volume_id, existing.deployment_id, deployment_id
                ));
            }
            if existing.host_public_key != host_public_key {
                return Err(format!(
                    "volume_host_key_mismatch: volume {} is bound to another Host public key (refusing boot and orphan sweep)",
                    existing.volume_id
                ));
            }
            if existing.deployment_mode != deployment_mode {
                return Err(format!(
                    "volume_mode_mismatch: volume {} is permanently bound to mode {:?}, refusing {:?}",
                    existing.volume_id, existing.deployment_mode, deployment_mode
                ));
            }
            existing.generation = existing.generation.saturating_add(1);
            let encoded = serde_json::to_vec_pretty(&existing)
                .map_err(|e| format!("serialize volume ownership: {e}"))?;
            std::fs::write(&ownership_path, encoded)
                .map_err(|e| format!("update volume ownership {}: {e}", ownership_path.display()))?;
            existing
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let fresh = VolumeOwnershipRecord {
                volume_id: format!("vol-{}", uuid::Uuid::new_v4()),
                deployment_id,
                host_public_key,
                deployment_mode,
                generation: 1,
                claimed_at: chrono::Utc::now().to_rfc3339(),
            };
            let encoded = serde_json::to_vec_pretty(&fresh)
                .map_err(|e| format!("serialize volume ownership: {e}"))?;
            std::fs::write(&ownership_path, encoded)
                .map_err(|e| format!("write volume ownership {}: {e}", ownership_path.display()))?;
            fresh
        }
        Err(err) => {
            return Err(format!(
                "read volume ownership {}: {err}",
                ownership_path.display()
            ))
        }
    };
    lease.ownership = Some(record);
    Ok(lease)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lease_is_single_active_and_recovers_after_owner_drop() {
        let dir = tempfile::tempdir().unwrap();
        let first = acquire(dir.path(), "tenant-a").unwrap();
        assert!(first.path().ends_with(LEASE_FILE_NAME));
        assert!(acquire(dir.path(), "tenant-a").is_err());
        assert!(acquire(dir.path(), "tenant-b").is_err());

        drop(first);
        let recovered = acquire(dir.path(), "tenant-a").unwrap();
        let metadata = std::fs::read_to_string(recovered.path()).unwrap();
        assert!(metadata.contains("tenant-a"));
        assert!(metadata.contains("acquiredAt"));
    }

    #[test]
    fn invalid_tenant_identity_fails_before_touching_the_volume() {
        let dir = tempfile::tempdir().unwrap();
        assert!(acquire(dir.path(), "   ").is_err());
        assert!(!dir.path().join(".cognia").exists());
    }

    #[test]
    fn a_host_without_a_configured_key_starts_on_its_own_volume_again() {
        let dir = tempfile::tempdir().unwrap();
        // Compose forwards an unset variable as an empty string.
        for (generation, configured) in [(1, None), (2, Some(String::new()))] {
            let host_public_key = volume_host_key(configured, "acme-bj-01");
            let claim = VolumeClaim {
                tenant_id: "org-acme",
                deployment_id: "acme-bj-01",
                host_public_key: &host_public_key,
                deployment_mode: "multi-tenant",
            };
            let lease = acquire_exclusive_volume(dir.path(), &claim).unwrap();
            assert_eq!(lease.ownership().unwrap().generation, generation);
        }
        assert_eq!(volume_host_key(Some(" ed25519:key ".into()), "acme-bj-01"), "ed25519:key");
    }

    #[test]
    fn f02_exclusive_volume_ownership_rejects_foreign_deployment_host_or_mode() {
        let dir = tempfile::tempdir().unwrap();
        let claim = VolumeClaim {
            tenant_id: "org-acme",
            deployment_id: "acme-bj-01",
            host_public_key: "ed25519:host-key-1",
            deployment_mode: "multi-tenant",
        };
        let first = acquire_exclusive_volume(dir.path(), &claim).unwrap();
        let rec1 = first.ownership().unwrap().clone();
        assert_eq!(rec1.generation, 1);
        assert!(rec1.volume_id.starts_with("vol-"));
        drop(first);

        // Same deployment/key/mode bumps generation cleanly
        let second = acquire_exclusive_volume(dir.path(), &claim).unwrap();
        assert_eq!(second.ownership().unwrap().volume_id, rec1.volume_id);
        assert_eq!(second.ownership().unwrap().generation, 2);
        drop(second);

        // Second Compose instance targeting the same physical volume is refused
        let conflict = VolumeClaim {
            deployment_id: "acme-sh-02",
            ..claim
        };
        assert!(acquire_exclusive_volume(dir.path(), &conflict)
            .unwrap_err()
            .contains("volume_ownership_conflict"));

        // Different Host public key (copied/restored volume) is refused
        let foreign_host = VolumeClaim {
            host_public_key: "ed25519:host-key-2",
            ..claim
        };
        assert!(acquire_exclusive_volume(dir.path(), &foreign_host)
            .unwrap_err()
            .contains("volume_host_key_mismatch"));

        // Downgrading multi-tenant volume to single-user is refused
        let downgraded = VolumeClaim {
            deployment_mode: "single-user",
            ..claim
        };
        assert!(acquire_exclusive_volume(dir.path(), &downgraded)
            .unwrap_err()
            .contains("volume_mode_mismatch"));
    }
}
