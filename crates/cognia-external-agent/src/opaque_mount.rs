//! Physical 4-class volume separation & short-lived opaque mount handles
//! (ADR-0272 F08 / §6).
//!
//! Replaces `workspaces_dir/persons/<id>` shared-tree assumptions with four
//! disjoint physical volume classes:
//! 1. `PrivateMember` — dedicated private-volumes root, keyed by
//!    `(org, partition, membership_epoch, data_generation)`
//! 2. `OrgShared` — read-only pinned snapshots from `COGNIA_WORKSPACE_ROOTS_DIR`
//! 3. `SystemImage` — immutable read-only baseline / bundle layers
//! 4. `EphemeralScratch` — per-run scratch volume destroyed at run exit
//!
//! Callers receive short-lived opaque handles (`vol_hnd_<hex>`) rather than raw
//! host filesystem paths, preventing cross-member path guessing, symlink escape,
//! whole-root mounts, and bidirectional ancestor/alias root collisions.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Dedicated root env var for private member volumes (outside `COGNIA_WORKSPACES_DIR`).
pub const PRIVATE_VOLUMES_DIR_ENV: &str = "COGNIA_PRIVATE_VOLUMES_DIR";

/// Maximum lifetime of an opaque mount handle before the Docker/runtime proxy refuses it.
pub const MAX_MOUNT_HANDLE_TTL: Duration = Duration::from_secs(60);

/// The four strictly separated physical volume classes (ADR-0272 §6).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VolumeClass {
    PrivateMember,
    OrgShared,
    SystemImage,
    EphemeralScratch,
}

/// Verified root configuration for the four volume classes on one Host.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PhysicalVolumeRoots {
    pub private_root: PathBuf,
    pub shared_root: PathBuf,
    pub system_root: PathBuf,
    pub scratch_root: PathBuf,
}

impl PhysicalVolumeRoots {
    /// Rejects any bidirectional ancestor/descendant or alias overlap across
    /// the four physical volume roots (ADR-0272 §6).
    pub fn validate_disjoint(&self) -> Result<(), String> {
        let roots = [
            ("private", &self.private_root),
            ("shared", &self.shared_root),
            ("system", &self.system_root),
            ("scratch", &self.scratch_root),
        ];
        let mut canonical = Vec::with_capacity(roots.len());
        for (label, path) in roots {
            if !path.is_absolute() {
                return Err(format!(
                    "volume_root_not_absolute: {label} root {} must be absolute",
                    path.display()
                ));
            }
            let resolved = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
            canonical.push((label, resolved));
        }
        for i in 0..canonical.len() {
            for j in (i + 1)..canonical.len() {
                let (la, pa) = &canonical[i];
                let (lb, pb) = &canonical[j];
                if pa == pb || pa.starts_with(pb) || pb.starts_with(pa) {
                    return Err(format!(
                        "volume_root_overlap: {la} root ({}) overlaps {lb} root ({})",
                        pa.display(),
                        pb.display()
                    ));
                }
            }
        }
        Ok(())
    }

    /// Compute the physical directory for a member's private partition generation.
    pub fn private_partition_dir(
        &self,
        org_id: &str,
        partition_id: &str,
        membership_epoch: u64,
        data_generation: u64,
    ) -> Result<PathBuf, String> {
        if membership_epoch == 0 || data_generation == 0 {
            return Err("membership_epoch and data_generation must be >= 1".into());
        }
        if !safe_segment(org_id) || !safe_segment(partition_id) {
            return Err("invalid org_id or partition_id segment".into());
        }
        Ok(self
            .private_root
            .join(org_id)
            .join(format!("{partition_id}_ep{membership_epoch}_gen{data_generation}")))
    }
}

fn safe_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// Pure lexical confinement check rejecting absolute paths and `..` traversal
/// for container / Kubernetes `subPath` mounts without requiring host disk access.
pub fn validate_confined_relative_subpath(relative: &Path) -> Result<PathBuf, String> {
    if relative.is_absolute() {
        return Err("subpath_must_be_relative".into());
    }
    let mut clean = PathBuf::new();
    for component in relative.components() {
        match component {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("path_traversal_forbidden".into());
            }
        }
    }
    Ok(clean)
}

/// Rejects `..`, root prefixes, or symlinks when resolving a relative path inside a volume.
pub fn resolve_confined_subpath(root: &Path, relative: &Path) -> Result<PathBuf, String> {
    let clean = validate_confined_relative_subpath(relative)?;
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("cannot canonicalize root: {e}"))?;
    let mut target = canonical_root;
    for component in clean.components() {
        target.push(component);
        match std::fs::symlink_metadata(&target) {
            Ok(meta) if meta.file_type().is_symlink() => return Err("symlink_escape_forbidden".into()),
            Ok(_) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(format!("stat mount component failed: {error}")),
        }
    }
    Ok(target)
}

/// Short-lived opaque handle issued by the trusted volume catalog (ADR-0272 §6).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpaqueVolumeHandle {
    pub handle_id: String,
    pub deployment_id: String,
    pub org_id: String,
    pub owner_id: String,
    pub partition_id: String,
    pub membership_epoch: u64,
    pub data_generation: u64,
    pub operation_id: String,
    pub volume_class: VolumeClass,
    pub read_only: bool,
}

#[derive(Clone, Debug)]
struct IssuedHandle {
    handle: OpaqueVolumeHandle,
    physical_root: PathBuf,
    expires_at: Instant,
    revoked: bool,
}

/// Trusted Host-side catalog that mints and verifies opaque mount handles.
pub struct VolumeHandleCatalog {
    deployment_id: String,
    roots: PhysicalVolumeRoots,
    issued: HashMap<String, IssuedHandle>,
}

impl VolumeHandleCatalog {
    pub fn new(
        deployment_id: impl Into<String>,
        roots: PhysicalVolumeRoots,
    ) -> Result<Self, String> {
        roots.validate_disjoint()?;
        Ok(Self {
            deployment_id: deployment_id.into(),
            roots,
            issued: HashMap::new(),
        })
    }

    /// Issue a short-lived opaque handle for a verified member/operation.
    /// System and OrgShared classes are strictly read-only on execution mounts.
    pub fn issue_handle(
        &mut self,
        org_id: &str,
        owner_id: &str,
        partition_id: &str,
        membership_epoch: u64,
        data_generation: u64,
        operation_id: &str,
        volume_class: VolumeClass,
        read_only: bool,
        ttl: Duration,
        now: Instant,
    ) -> Result<OpaqueVolumeHandle, String> {
        if matches!(volume_class, VolumeClass::SystemImage | VolumeClass::OrgShared) && !read_only {
            return Err("shared_or_system_volume_must_be_read_only_on_private_run".into());
        }
        let physical_root = match volume_class {
            VolumeClass::PrivateMember => self.roots.private_partition_dir(
                org_id,
                partition_id,
                membership_epoch,
                data_generation,
            )?,
            VolumeClass::OrgShared => {
                if !safe_segment(org_id) || !safe_segment(operation_id) {
                    return Err("invalid shared snapshot handle inputs".into());
                }
                self.roots.shared_root.join(org_id).join(operation_id)
            }
            VolumeClass::SystemImage => self.roots.system_root.join("baseline"),
            VolumeClass::EphemeralScratch => {
                if !safe_segment(operation_id) {
                    return Err("invalid scratch operation_id".into());
                }
                self.roots.scratch_root.join(operation_id)
            }
        };

        let bounded_ttl = ttl.min(MAX_MOUNT_HANDLE_TTL);
        if bounded_ttl.is_zero() {
            return Err("mount handle ttl must be positive".into());
        }

        let mut hasher = Sha256::new();
        hasher.update(self.deployment_id.as_bytes());
        hasher.update(b":");
        hasher.update(org_id.as_bytes());
        hasher.update(b":");
        hasher.update(owner_id.as_bytes());
        hasher.update(b":");
        hasher.update(partition_id.as_bytes());
        hasher.update(b":");
        hasher.update(membership_epoch.to_be_bytes());
        hasher.update(data_generation.to_be_bytes());
        hasher.update(operation_id.as_bytes());
        hasher.update(uuid::Uuid::new_v4().as_bytes());
        let handle_id = format!("vol_hnd_{}", &hex::encode(hasher.finalize())[..24]);

        let handle = OpaqueVolumeHandle {
            handle_id: handle_id.clone(),
            deployment_id: self.deployment_id.clone(),
            org_id: org_id.to_string(),
            owner_id: owner_id.to_string(),
            partition_id: partition_id.to_string(),
            membership_epoch,
            data_generation,
            operation_id: operation_id.to_string(),
            volume_class,
            read_only,
        };
        self.issued.insert(
            handle_id,
            IssuedHandle {
                handle: handle.clone(),
                physical_root,
                expires_at: now + bounded_ttl,
                revoked: false,
            },
        );
        Ok(handle)
    }

    /// Resolve a handle at mount time, enforcing audience, generation, deployment,
    /// and TTL checks. Never admits raw host paths or another member's handle.
    pub fn resolve_for_mount(
        &self,
        handle_id: &str,
        expected_org: &str,
        expected_owner: &str,
        expected_generation: u64,
        now: Instant,
    ) -> Result<(PathBuf, bool), &'static str> {
        let Some(entry) = self.issued.get(handle_id) else {
            return Err("unknown_volume_handle");
        };
        if entry.revoked {
            return Err("volume_handle_revoked");
        }
        if now >= entry.expires_at {
            return Err("volume_handle_expired");
        }
        if entry.handle.deployment_id != self.deployment_id
            || entry.handle.org_id != expected_org
            || entry.handle.owner_id != expected_owner
            || entry.handle.data_generation != expected_generation
        {
            return Err("volume_handle_audience_mismatch");
        }
        Ok((entry.physical_root.clone(), entry.handle.read_only))
    }

    /// Revoke all handles belonging to a member partition generation (on offboarding or revocation).
    pub fn revoke_member_handles(&mut self, org_id: &str, owner_id: &str) -> usize {
        let mut count = 0;
        for entry in self.issued.values_mut() {
            if entry.handle.org_id == org_id && entry.handle.owner_id == owner_id && !entry.revoked {
                entry.revoked = true;
                count += 1;
            }
        }
        count
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn disjoint_roots(base: &Path) -> PhysicalVolumeRoots {
        let roots = PhysicalVolumeRoots {
            private_root: base.join("private"),
            shared_root: base.join("shared"),
            system_root: base.join("system"),
            scratch_root: base.join("scratch"),
        };
        for p in [
            &roots.private_root,
            &roots.shared_root,
            &roots.system_root,
            &roots.scratch_root,
        ] {
            std::fs::create_dir_all(p).unwrap();
        }
        roots
    }

    #[test]
    fn f08_rejects_overlapping_or_ancestor_volume_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let shared = tmp.path().join("workspaces");
        let private_inside_shared = shared.join("persons");
        std::fs::create_dir_all(&private_inside_shared).unwrap();
        let bad = PhysicalVolumeRoots {
            private_root: private_inside_shared,
            shared_root: shared,
            system_root: tmp.path().join("system"),
            scratch_root: tmp.path().join("scratch"),
        };
        assert!(bad.validate_disjoint().unwrap_err().contains("volume_root_overlap"));
    }

    #[test]
    fn opaque_handles_enforce_audience_generation_ttl_and_revocation() {
        let tmp = tempfile::tempdir().unwrap();
        let roots = disjoint_roots(tmp.path());
        let mut catalog = VolumeHandleCatalog::new("acme-bj-01", roots).unwrap();
        let t0 = Instant::now();

        // OrgShared writable mount is refused on private runs
        assert!(catalog
            .issue_handle(
                "org_acme",
                "usr_a",
                "pb_alice",
                7,
                3,
                "op_1",
                VolumeClass::OrgShared,
                false,
                Duration::from_secs(30),
                t0,
            )
            .is_err());

        let handle = catalog
            .issue_handle(
                "org_acme",
                "usr_a",
                "pb_alice",
                7,
                3,
                "op_1",
                VolumeClass::PrivateMember,
                false,
                Duration::from_secs(30),
                t0,
            )
            .unwrap();
        assert!(handle.handle_id.starts_with("vol_hnd_"));

        // Owner with matching generation resolves cleanly
        let (path, ro) = catalog
            .resolve_for_mount(&handle.handle_id, "org_acme", "usr_a", 3, t0 + Duration::from_secs(5))
            .unwrap();
        assert!(!ro);
        assert!(path.to_string_lossy().contains("pb_alice_ep7_gen3"));

        // Member B or stale generation is refused
        assert_eq!(
            catalog.resolve_for_mount(&handle.handle_id, "org_acme", "usr_b", 3, t0),
            Err("volume_handle_audience_mismatch")
        );
        assert_eq!(
            catalog.resolve_for_mount(&handle.handle_id, "org_acme", "usr_a", 4, t0),
            Err("volume_handle_audience_mismatch")
        );
        // Expired handle is refused
        assert_eq!(
            catalog.resolve_for_mount(&handle.handle_id, "org_acme", "usr_a", 3, t0 + Duration::from_secs(60)),
            Err("volume_handle_expired")
        );
        // Revocation invalidates handle immediately
        assert_eq!(catalog.revoke_member_handles("org_acme", "usr_a"), 1);
        assert_eq!(
            catalog.resolve_for_mount(&handle.handle_id, "org_acme", "usr_a", 3, t0),
            Err("volume_handle_revoked")
        );
    }

    #[test]
    fn confined_subpath_blocks_traversal_and_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("priv");
        let outside = tmp.path().join("outside.txt");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&outside, b"secret").unwrap();
        assert!(resolve_confined_subpath(&root, Path::new("../outside.txt")).is_err());
        assert!(resolve_confined_subpath(&root, Path::new("/etc/passwd")).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
            std::os::unix::fs::symlink(tmp.path(), root.join("elsewhere")).unwrap();
            assert!(resolve_confined_subpath(&root, Path::new("elsewhere/missing")).is_err());
            assert_eq!(
                resolve_confined_subpath(&root, Path::new("link")).unwrap_err(),
                "symlink_escape_forbidden"
            );
        }
        let ok = resolve_confined_subpath(&root, Path::new("sub/file.txt")).unwrap();
        assert!(ok.starts_with(root.canonicalize().unwrap()));
    }
}
