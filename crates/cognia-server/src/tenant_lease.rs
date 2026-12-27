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
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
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
    pub tenant_id: String,
    /// A record without the full set of roots needs operator verification.
    pub member_volumes: BTreeMap<String, String>,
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
    // Directory locks live as long as the data volume lease.
    member_locks: Vec<File>,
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
        member_locks: Vec::new(),
    })
}

/// Acquire both the live OS lock and verify/stamp immutable physical volume ownership
/// (ADR-0272 F02). Refuses startup and orphan sweep when deployment ID, Host public
/// key, or deployment mode disagree with the volume's existing ownership record.
pub fn acquire_exclusive_volume(
    data_dir: &Path,
    claim: &VolumeClaim<'_>,
) -> Result<HeadlessTenantLease, String> {
    let profile = std::env::var("COGNIA_ORG_DEPLOYMENT_PROFILE")
        .is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes"));
    let mut roots = Vec::new();
    let execution_disabled =
        std::env::var("COGNIA_EXECUTION").is_ok_and(|value| value == "disabled");
    if profile || !execution_disabled || std::env::var_os("COGNIA_WORKSPACES_VOLUME").is_some() {
        // Also check the service itself, since an updater may use --no-deps.
        if let Ok(instance) = std::env::var("COGNIA_INSTANCE") {
            if instance != claim.deployment_id {
                return Err("compose_project_mismatch: COGNIA_INSTANCE must match the effective Compose project".into());
            }
        }
        for key in [
            "COGNIA_WORKSPACES_DIR",
            "COGNIA_WORKSPACE_ROOTS_DIR",
            "COGNIA_PRIVATE_VOLUMES_DIR",
        ] {
            let value = std::env::var_os(key).ok_or_else(|| format!("missing_volume: {key}"))?;
            roots.push((key, PathBuf::from(value)));
        }
    }
    acquire_volume_set(data_dir, claim, &roots)
}

const MEMBER_MARKER: &str = ".cognia-volume.json";

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct MemberVolume {
    data_volume_id: String,
    volume_id: String,
    role: String,
    // The mount root survives reboot. A file-level clone at a different
    // inode cannot take over even if it copied the marker.
    inode: u64,
}

fn persist(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let temporary = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    let write = || -> std::io::Result<()> {
        let mut output = File::create_new(&temporary)?;
        serde_json::to_writer_pretty(&mut output, value)?;
        output.sync_all()?;
        fs::rename(&temporary, path)?;
        #[cfg(unix)]
        File::open(path.parent().expect("volume record has a parent"))?.sync_all()?;
        Ok(())
    };
    write().map_err(|error| format!("persist ownership {}: {error}", path.display()))
}

/// A fresh server image seeds only empty working directories. The marker
/// and bootstrap locks may already exist when startup reaches this point.
/// Any other state requires an offline ownership decision before first use.
fn verify_unclaimed_data(data_dir: &Path) -> Result<(), String> {
    let mut pending = vec![data_dir.to_owned()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            let relative = path.strip_prefix(data_dir).map_err(|e| e.to_string())?;
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            if kind.is_dir() {
                if relative == Path::new("lost+found") {
                    continue;
                }
                if [
                    ".cognia",
                    "workspaces",
                    "pi-home",
                    "pi-home/.pi",
                    "pi-home/.pi/agent",
                ]
                .iter()
                .any(|seed| relative == Path::new(seed))
                {
                    pending.push(path);
                    continue;
                }
            }
            if kind.is_file()
                && [
                    "headless-bootstrap.lock",
                    ".cognia/headless-active.lock",
                    ".cognia/deployment-mode.marker",
                ]
                .iter()
                .any(|seed| relative == Path::new(seed))
            {
                continue;
            }
            return Err(
                "volume_ownership_conflict: unowned Host data requires offline verification".into(),
            );
        }
    }
    Ok(())
}

fn acquire_volume_set(
    data_dir: &Path,
    claim: &VolumeClaim<'_>,
    roots: &[(&str, PathBuf)],
) -> Result<HeadlessTenantLease, String> {
    let tenant_id = validate_non_empty(claim.tenant_id, "headless tenant id")?;
    let deployment_id = validate_non_empty(claim.deployment_id, "COGNIA_DEPLOYMENT_ID")?;
    let host_public_key = validate_non_empty(claim.host_public_key, "host public key")?;
    let deployment_mode = validate_non_empty(claim.deployment_mode, "COGNIA_DEPLOYMENT_MODE")?;
    let mut lease = acquire(data_dir, &tenant_id)?;
    let ownership_path = data_dir.join(".cognia").join(OWNERSHIP_FILE_NAME);
    let mut owner = match fs::read(&ownership_path) {
        Ok(raw) => {
            let existing: VolumeOwnershipRecord = serde_json::from_slice(&raw).map_err(|e| {
                format!(
                    "unverified or corrupt volume ownership record {}: {e}",
                    ownership_path.display()
                )
            })?;
            if existing.tenant_id != tenant_id || existing.deployment_id != deployment_id {
                return Err("volume_ownership_conflict: different tenant or deployment".into());
            }
            if existing.host_public_key != host_public_key {
                return Err("volume_host_key_mismatch: refusing boot and orphan sweep".into());
            }
            if existing.deployment_mode != deployment_mode {
                return Err("volume_mode_mismatch: refusing boot and orphan sweep".into());
            }
            if existing.generation == 0 || existing.member_volumes.len() != roots.len() {
                return Err("volume_set_changed: verify all mounts before recovery".into());
            }
            existing
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            verify_unclaimed_data(data_dir)?;
            VolumeOwnershipRecord {
                volume_id: format!("vol-{}", uuid::Uuid::new_v4()),
                tenant_id,
                member_volumes: BTreeMap::new(),
                deployment_id,
                host_public_key,
                deployment_mode,
                generation: 0,
                claimed_at: chrono::Utc::now().to_rfc3339(),
            }
        }
        Err(err) => return Err(format!("read volume ownership: {err}")),
    };

    let mut paths = vec![data_dir.canonicalize().map_err(|e| e.to_string())?];
    let mut pending = Vec::new();
    for (role, root) in roots {
        if !root.is_absolute() || root.is_symlink() || !root.is_dir() {
            return Err(format!("invalid_volume_root: {role}"));
        }
        let path = root.canonicalize().map_err(|e| e.to_string())?;
        if paths
            .iter()
            .any(|p| p.starts_with(&path) || path.starts_with(p))
        {
            return Err(format!("volume_root_overlap: {role}"));
        }
        paths.push(path.clone());
        // Lock the actual mount, not a path under the Host data directory.
        // A second bind of the same inode conflicts even under another name.
        let directory = File::open(&path).map_err(|e| format!("open {role}: {e}"))?;
        directory
            .try_lock()
            .map_err(|e| format!("volume_busy: {role}: {e}"))?;
        #[cfg(unix)]
        let inode = {
            use std::os::unix::fs::MetadataExt;
            directory.metadata().map_err(|e| e.to_string())?.ino()
        };
        #[cfg(not(unix))]
        let inode = 0;
        lease.member_locks.push(directory);

        let marker = path.join(MEMBER_MARKER);
        let member = MemberVolume {
            data_volume_id: owner.volume_id.clone(),
            volume_id: owner
                .member_volumes
                .get(*role)
                .cloned()
                .unwrap_or_else(|| format!("vol-{}", uuid::Uuid::new_v4())),
            role: (*role).to_string(),
            inode,
        };
        if owner.generation == 0 {
            // Never adopt a pre-existing tree. Docker seeds just one empty
            // default workspace. A fresh ext filesystem can have lost+found.
            let entries = fs::read_dir(&path).map_err(|e| e.to_string())?;
            for entry in entries {
                let entry = entry.map_err(|e| e.to_string())?;
                let name = entry.file_name();
                let seed =
                    name == "lost+found" || (*role == "COGNIA_WORKSPACES_DIR" && name == "default");
                if !seed
                    || !entry.file_type().map_err(|e| e.to_string())?.is_dir()
                    || (name != "lost+found"
                        && fs::read_dir(entry.path())
                            .map_err(|e| e.to_string())?
                            .next()
                            .is_some())
                {
                    return Err(format!(
                        "volume_ownership_conflict: {role} is not empty; verify its owner offline"
                    ));
                }
            }
            owner
                .member_volumes
                .insert((*role).to_string(), member.volume_id.clone());
            pending.push((marker, member));
        } else {
            let valid = !marker.is_symlink()
                && fs::read(&marker)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<MemberVolume>(&bytes).ok())
                    .is_some_and(|existing| existing == member);
            if !valid {
                return Err(format!(
                    "volume_ownership_conflict: {role} was replaced or has no matching record"
                ));
            }
        }
    }
    // Verify all roots first. Interrupted enrollment leaves markers that
    // require verification and can never be adopted by a different Host.
    for (path, member) in pending {
        persist(&path, &member)?;
    }
    owner.generation = owner
        .generation
        .checked_add(1)
        .ok_or("volume_generation_exhausted")?;
    persist(&ownership_path, &owner)?;
    lease.ownership = Some(owner);
    Ok(lease)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn f02_unowned_data_cannot_be_adopted_by_a_first_boot() {
        let dir = tempfile::tempdir().unwrap();
        let claim = VolumeClaim {
            tenant_id: "org",
            deployment_id: "host",
            host_public_key: "key",
            deployment_mode: "multi-tenant",
        };
        let root = dir.path();
        fs::create_dir_all(root.join("pi-home/.pi/agent")).unwrap();
        fs::create_dir(root.join("workspaces")).unwrap();
        fs::create_dir(root.join(".cognia")).unwrap();
        fs::write(
            root.join(".cognia/deployment-mode.marker"),
            "multi-tenant\n",
        )
        .unwrap();
        fs::write(root.join("headless-bootstrap.lock"), "").unwrap();
        for path in [
            "cognia-server.sqlite",
            ".cognia/gateway-config.json",
            "pi-home/.pi/agent/config.json",
        ] {
            fs::write(root.join(path), "old").unwrap();
            let error = acquire_volume_set(root, &claim, &[]).unwrap_err();
            assert!(error.contains("volume_ownership_conflict"));
            assert!(!root.join(".cognia/volume-ownership.json").exists());
            fs::remove_file(root.join(path)).unwrap();
        }
        acquire_volume_set(root, &claim, &[]).unwrap();
    }

    #[test]
    fn f02_enabled_without_profile_or_volume_name_still_requires_all_mounts() {
        const CHILD: &str = "COGNIA_TEST_LEASE_ENABLED";
        if std::env::var_os(CHILD).is_some() {
            let dir = tempfile::tempdir().unwrap();
            let claim = VolumeClaim {
                tenant_id: "org",
                deployment_id: "host",
                host_public_key: "key",
                deployment_mode: "multi-tenant",
            };
            let error = acquire_exclusive_volume(dir.path(), &claim).unwrap_err();
            assert!(error.contains("missing_volume: COGNIA_WORKSPACES_DIR"));
            assert!(!dir.path().join(".cognia/volume-ownership.json").exists());
            return;
        }
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap()])
            .env_remove("COGNIA_ORG_DEPLOYMENT_PROFILE")
            .env_remove("COGNIA_INSTANCE")
            .env_remove("COGNIA_WORKSPACES_DIR")
            .env_remove("COGNIA_WORKSPACES_VOLUME")
            .env("COGNIA_EXECUTION", "enabled")
            .env(CHILD, "yes")
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn f02_a_distinct_tenant_cannot_reuse_the_same_host_key_and_deployment() {
        let data = tempfile::tempdir().unwrap();
        let owner = VolumeClaim {
            tenant_id: "org-a",
            deployment_id: "host",
            host_public_key: "key",
            deployment_mode: "multi-tenant",
        };
        drop(acquire_volume_set(data.path(), &owner, &[]).unwrap());
        let foreign = VolumeClaim {
            tenant_id: "org-b",
            ..owner
        };
        assert!(acquire_volume_set(data.path(), &foreign, &[]).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn f02_locks_live_mounts_and_rejects_legacy_swapped_or_cloned_roots() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let private = tempfile::tempdir().unwrap();
        let roots = [
            ("COGNIA_WORKSPACES_DIR", work.path().to_path_buf()),
            ("COGNIA_PRIVATE_VOLUMES_DIR", private.path().to_path_buf()),
        ];
        let claim = VolumeClaim {
            tenant_id: "org",
            deployment_id: "host",
            host_public_key: "key",
            deployment_mode: "multi-tenant",
        };
        fs::create_dir(work.path().join("default")).unwrap();
        let old = private.path().join("existing");
        fs::write(&old, b"old").unwrap();
        assert!(acquire_volume_set(a.path(), &claim, &roots).is_err());
        assert_eq!(fs::read(&old).unwrap(), b"old");
        assert!(!work.path().join(MEMBER_MARKER).exists());
        fs::remove_file(old).unwrap();
        let first = acquire_volume_set(a.path(), &claim, &roots).unwrap();
        assert!(acquire_volume_set(b.path(), &claim, &roots)
            .unwrap_err()
            .contains("volume_busy"));
        drop(first);
        assert!(acquire_volume_set(b.path(), &claim, &roots)
            .unwrap_err()
            .contains("volume_ownership_conflict"));
        assert!(acquire_volume_set(a.path(), &claim, &[]).is_err());
        let replacement = tempfile::tempdir().unwrap();
        fs::copy(
            work.path().join(MEMBER_MARKER),
            replacement.path().join(MEMBER_MARKER),
        )
        .unwrap();
        let mut cloned = roots.clone();
        cloned[0].1 = replacement.path().to_path_buf();
        assert!(acquire_volume_set(a.path(), &claim, &cloned).is_err());
        let second = acquire_volume_set(a.path(), &claim, &roots).unwrap();
        assert_eq!(second.ownership().unwrap().generation, 2);
    }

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
    fn f02_exclusive_volume_ownership_rejects_foreign_deployment_host_or_mode() {
        let dir = tempfile::tempdir().unwrap();
        let claim = VolumeClaim {
            tenant_id: "org-acme",
            deployment_id: "acme-bj-01",
            host_public_key: "ed25519:host-key-1",
            deployment_mode: "multi-tenant",
        };
        let first = acquire_volume_set(dir.path(), &claim, &[]).unwrap();
        let rec1 = first.ownership().unwrap().clone();
        assert_eq!(rec1.generation, 1);
        assert!(rec1.volume_id.starts_with("vol-"));
        drop(first);

        // Same deployment/key/mode bumps generation cleanly
        let second = acquire_volume_set(dir.path(), &claim, &[]).unwrap();
        assert_eq!(second.ownership().unwrap().volume_id, rec1.volume_id);
        assert_eq!(second.ownership().unwrap().generation, 2);
        drop(second);

        // Second Compose instance targeting the same physical volume is refused
        let conflict = VolumeClaim {
            deployment_id: "acme-sh-02",
            ..claim
        };
        assert!(acquire_volume_set(dir.path(), &conflict, &[])
            .unwrap_err()
            .contains("volume_ownership_conflict"));

        // Different Host public key (copied/restored volume) is refused
        let foreign_host = VolumeClaim {
            host_public_key: "ed25519:host-key-2",
            ..claim
        };
        assert!(acquire_volume_set(dir.path(), &foreign_host, &[])
            .unwrap_err()
            .contains("volume_host_key_mismatch"));

        // Downgrading multi-tenant volume to single-user is refused
        let downgraded = VolumeClaim {
            deployment_mode: "single-user",
            ..claim
        };
        assert!(acquire_volume_set(dir.path(), &downgraded, &[])
            .unwrap_err()
            .contains("volume_mode_mismatch"));
    }
}
