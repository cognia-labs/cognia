//! Two-step extension installation and Web Store updates. The desktop owns
//! file dialogs and renderer events. This module owns verification, staging,
//! preview expiration and comparing the confirmed manifest to the install.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::{
    extract_zip, parse_crx3, parse_manifest, BrowserExtension, ExtensionError, ExtensionErrorCode,
    ExtensionSource, ExtensionStore, ParsedManifest, Result, MAX_CRX_BYTES,
};

/// How long a previewed install waits for the user's confirmation.
const PENDING_TTL: Duration = Duration::from_secs(10 * 60);
/// At most this many previews are kept (oldest dropped first).
const PENDING_LIMIT: usize = 8;

/// What the user is asked to confirm before an install.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingExtensionInstall {
    pub pending_id: String,
    /// The extension id when the package fixes it (CRX / Web Store).
    pub id: Option<String>,
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    pub permissions: Vec<String>,
    pub host_permissions: Vec<String>,
    pub source: ExtensionSource,
}

/// The verified package a preview holds until it is confirmed.
enum PendingPackage {
    /// CRX staged on disk rather than pinned in heap RAM (prevents up to
    /// `PENDING_LIMIT × 256 MiB` heap retention while waiting for confirmation).
    Crx {
        staged_path: PathBuf,
        expected_id: Option<String>,
    },
    /// An unpacked directory, copied at confirm time.
    Unpacked { dir: PathBuf },
}

impl Drop for PendingPackage {
    fn drop(&mut self) {
        if let PendingPackage::Crx { staged_path, .. } = self {
            let _ = std::fs::remove_file(staged_path);
        }
    }
}

fn stage_crx_to_temp(bytes: &[u8]) -> Result<PathBuf> {
    let path = std::env::temp_dir().join(format!("cognia-ext-pending-{}.crx", new_pending_id()));
    std::fs::write(&path, bytes).map_err(|error| ExtensionError::io(path.display(), error))?;
    Ok(path)
}

/// Whether `updated` requests any permission or host permission not already
/// granted to `current`.
fn permissions_expanded(current: &BrowserExtension, updated: &ParsedManifest) -> bool {
    let has_new = |next: &[String], prev: &[String]| {
        let prev_set: std::collections::HashSet<&str> = prev.iter().map(String::as_str).collect();
        next.iter().any(|perm| !prev_set.contains(perm.as_str()))
    };
    has_new(&updated.permissions, &current.permissions)
        || has_new(&updated.host_permissions, &current.host_permissions)
}

/// A verified package removed from the pending queue for one-time confirmation.
/// Dropping it also discards any staged CRX file.
pub struct PendingInstall {
    preview: PendingExtensionInstall,
    package: PendingPackage,
    created: Instant,
}

static PENDING: LazyLock<Mutex<HashMap<String, PendingInstall>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn pending_map() -> std::sync::MutexGuard<'static, HashMap<String, PendingInstall>> {
    PENDING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn prune_pending(pending: &mut HashMap<String, PendingInstall>, now: Instant) {
    pending.retain(|_, entry| now.duration_since(entry.created) < PENDING_TTL);
    while pending.len() >= PENDING_LIMIT {
        let Some(oldest) = pending
            .iter()
            .min_by_key(|(_, entry)| entry.created)
            .map(|(id, _)| id.clone())
        else {
            break;
        };
        pending.remove(&oldest);
    }
}

fn new_pending_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Keep a verified package until the user confirms it; returns its preview.
fn stash_pending(
    manifest: ParsedManifest,
    id: Option<String>,
    source: ExtensionSource,
    package: PendingPackage,
) -> PendingExtensionInstall {
    let preview = PendingExtensionInstall {
        pending_id: new_pending_id(),
        id,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        permissions: manifest.permissions,
        host_permissions: manifest.host_permissions,
        source,
    };
    let mut pending = pending_map();
    prune_pending(&mut pending, Instant::now());
    pending.insert(
        preview.pending_id.clone(),
        PendingInstall {
            preview: preview.clone(),
            package,
            created: Instant::now(),
        },
    );
    preview
}

pub fn take_pending(pending_id: &str) -> Option<PendingInstall> {
    let mut pending = pending_map();
    prune_pending(&mut pending, Instant::now());
    pending.remove(pending_id)
}

/// Verify a CRX (and its pinned id) and read its manifest without installing
/// it: the archive is extracted to a scratch directory that is removed again.
fn preview_crx(
    bytes: &[u8],
    expected_id: Option<&str>,
    scratch_root: &Path,
) -> Result<(String, ParsedManifest)> {
    let crx = parse_crx3(bytes)?;
    if let Some(expected) = expected_id {
        if expected != crx.id {
            return Err(ExtensionError::new(
                ExtensionErrorCode::CrxIdMismatch,
                format!("expected {expected}, the package is {}", crx.id),
            ));
        }
    }
    let scratch = scratch_root.join(format!("cognia-extension-preview-{}", new_pending_id()));
    let result = (|| {
        std::fs::create_dir_all(&scratch)
            .map_err(|error| ExtensionError::io(scratch.display(), error))?;
        extract_zip(crx.archive, &scratch)?;
        parse_manifest(&scratch)
    })();
    let _ = std::fs::remove_dir_all(&scratch);
    Ok((crx.id.clone(), result?))
}

/// Read an unpacked directory's manifest without copying it.
fn preview_unpacked(dir: &Path) -> Result<ParsedManifest> {
    if !dir.join("manifest.json").is_file() {
        return Err(ExtensionError::new(
            ExtensionErrorCode::ManifestInvalid,
            format!("{} has no manifest.json", dir.display()),
        ));
    }
    parse_manifest(dir)
}

/// Whether what was installed asks for exactly what the user confirmed.
fn same_permissions(installed: &BrowserExtension, preview: &PendingExtensionInstall) -> bool {
    let sorted = |values: &[String]| {
        let mut values = values.to_vec();
        values.sort();
        values
    };
    sorted(&installed.permissions) == sorted(&preview.permissions)
        && sorted(&installed.host_permissions) == sorted(&preview.host_permissions)
}

fn stash_crx(
    bytes: &[u8],
    id: String,
    manifest: ParsedManifest,
    expected_id: Option<String>,
) -> Result<PendingExtensionInstall> {
    let source = if expected_id.is_some() {
        ExtensionSource::Webstore
    } else {
        ExtensionSource::Crx
    };
    Ok(stash_pending(
        manifest,
        Some(id),
        source,
        PendingPackage::Crx {
            staged_path: stage_crx_to_temp(bytes)?,
            expected_id,
        },
    ))
}

/// Stage the verified Web Store download for the id the user selected.
pub fn prepare_webstore(bytes: &[u8], id: String) -> Result<PendingExtensionInstall> {
    let (crx_id, manifest) = preview_crx(bytes, Some(&id), &std::env::temp_dir())?;
    stash_crx(bytes, crx_id, manifest, Some(id))
}

/// Read the package selected in the native file dialog and stage a copy.
pub fn prepare_crx(path: &Path) -> Result<PendingExtensionInstall> {
    let io = |error| ExtensionError::io(path.display(), error);
    let metadata = std::fs::metadata(path).map_err(io)?;
    if !metadata.is_file() || metadata.len() > MAX_CRX_BYTES {
        return Err(ExtensionError::new(
            ExtensionErrorCode::CrxInvalid,
            "the package is not a file or exceeds the size limit",
        ));
    }
    let bytes = std::fs::read(path).map_err(io)?;
    let (crx_id, manifest) = preview_crx(&bytes, None, &std::env::temp_dir())?;
    stash_crx(&bytes, crx_id, manifest, None)
}

/// Keep an unpacked directory in place until confirmation.
pub fn prepare_unpacked(dir: PathBuf) -> Result<PendingExtensionInstall> {
    let manifest = preview_unpacked(&dir)?;
    Ok(stash_pending(
        manifest,
        None,
        ExtensionSource::Unpacked,
        PendingPackage::Unpacked { dir },
    ))
}

impl PendingInstall {
    /// Consume a preview once. Unpacked directories may change while the
    /// confirmation dialog is open, so compare the installed copy as well.
    pub fn confirm(self, store: &ExtensionStore) -> Result<BrowserExtension> {
        match &self.package {
            PendingPackage::Crx {
                staged_path,
                expected_id,
            } => {
                let bytes = std::fs::read(staged_path)
                    .map_err(|error| ExtensionError::io(staged_path.display(), error))?;
                store.install_crx_bytes(&bytes, self.preview.source, expected_id.as_deref())
            }
            PendingPackage::Unpacked { dir } => {
                let installed = store.install_unpacked(dir)?;
                if !same_permissions(&installed, &self.preview) {
                    let _ = store.remove(&installed.id);
                    return Err(ExtensionError::new(
                        ExtensionErrorCode::ManifestInvalid,
                        "the extension's permissions changed after they were confirmed; install it again",
                    ));
                }
                Ok(installed)
            }
        }
    }
}

pub enum UpdateOutcome {
    Installed(BrowserExtension),
    NeedsConfirmation(PendingExtensionInstall),
}

/// Apply a Web Store update unless it needs the user's explicit confirmation.
pub fn apply_webstore_update(
    store: &ExtensionStore,
    current: &BrowserExtension,
    bytes: &[u8],
) -> Result<UpdateOutcome> {
    let (crx_id, manifest) = preview_crx(bytes, Some(&current.id), &std::env::temp_dir())?;
    if permissions_expanded(current, &manifest) {
        let preview = stash_crx(bytes, crx_id, manifest, Some(current.id.clone()))?;
        return Ok(UpdateOutcome::NeedsConfirmation(preview));
    }
    let installed = store.install_crx_bytes(bytes, ExtensionSource::Webstore, Some(&current.id))?;
    Ok(UpdateOutcome::Installed(installed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unpacked_confirmation_installs_once_and_rolls_back_permission_changes() {
        let source = tempfile::tempdir().unwrap();
        let registry = tempfile::tempdir().unwrap();
        let store = ExtensionStore::new(registry.path().to_owned());
        let write_manifest = |permissions: &[&str]| {
            let value = json!({
                "manifest_version": 3,
                "name": "Demo",
                "version": "1.0",
                "permissions": permissions,
            });
            std::fs::write(source.path().join("manifest.json"), value.to_string()).unwrap();
        };
        write_manifest(&["storage"]);
        let preview = prepare_unpacked(source.path().to_owned()).unwrap();
        let installed = take_pending(&preview.pending_id)
            .unwrap()
            .confirm(&store)
            .unwrap();
        assert!(take_pending(&preview.pending_id).is_none());
        assert_eq!(installed.permissions, ["storage"]);
        assert_eq!(store.list().unwrap().len(), 1);
        store.remove(&installed.id).unwrap();

        let preview = prepare_unpacked(source.path().to_owned()).unwrap();
        write_manifest(&["storage", "tabs"]);
        let error = take_pending(&preview.pending_id)
            .unwrap()
            .confirm(&store)
            .unwrap_err();
        assert_eq!(error.code, ExtensionErrorCode::ManifestInvalid);
        assert!(store.list().unwrap().is_empty());
        assert!(take_pending(&preview.pending_id).is_none());
    }

    fn manifest(name: &str, permissions: &[&str], hosts: &[&str]) -> ParsedManifest {
        ParsedManifest {
            manifest_version: 3,
            name: name.into(),
            version: "1.0".into(),
            permissions: permissions.iter().map(|p| p.to_string()).collect(),
            host_permissions: hosts.iter().map(|p| p.to_string()).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn pending_installs_are_taken_once_and_expire() {
        let preview = stash_pending(
            manifest("Pending test", &["storage"], &["https://*.example.com/*"]),
            None,
            ExtensionSource::Unpacked,
            PendingPackage::Unpacked {
                dir: PathBuf::from("/nowhere"),
            },
        );
        assert_eq!(preview.permissions, vec!["storage"]);
        assert_eq!(preview.host_permissions, vec!["https://*.example.com/*"]);
        let taken = take_pending(&preview.pending_id).expect("pending");
        assert_eq!(taken.preview, preview);
        assert!(take_pending(&preview.pending_id).is_none(), "taken once");

        let mut map = HashMap::new();
        let old = Instant::now()
            .checked_sub(PENDING_TTL + Duration::from_secs(1))
            .unwrap_or_else(Instant::now);
        map.insert(
            "old".to_string(),
            PendingInstall {
                preview: preview.clone(),
                package: PendingPackage::Unpacked {
                    dir: PathBuf::from("/x"),
                },
                created: old,
            },
        );
        prune_pending(&mut map, Instant::now());
        if Instant::now()
            .checked_sub(PENDING_TTL)
            .is_some_and(|limit| old < limit)
        {
            assert!(map.is_empty());
        }
        for index in 0..(PENDING_LIMIT + 3) {
            map.insert(
                format!("p{index}"),
                PendingInstall {
                    preview: preview.clone(),
                    package: PendingPackage::Unpacked {
                        dir: PathBuf::from("/x"),
                    },
                    created: Instant::now(),
                },
            );
            prune_pending(&mut map, Instant::now());
        }
        assert!(map.len() <= PENDING_LIMIT);
    }

    #[test]
    fn previews_serialize_the_ipc_shape() {
        let preview = PendingExtensionInstall {
            pending_id: "p".into(),
            id: Some("a".repeat(32)),
            name: "N".into(),
            version: "1".into(),
            description: None,
            permissions: vec!["tabs".into()],
            host_permissions: vec!["<all_urls>".into()],
            source: ExtensionSource::Webstore,
        };
        assert_eq!(
            serde_json::to_value(&preview).unwrap(),
            json!({
                "pendingId": "p",
                "id": "a".repeat(32),
                "name": "N",
                "version": "1",
                "description": null,
                "permissions": ["tabs"],
                "hostPermissions": ["<all_urls>"],
                "source": "webstore",
            })
        );
    }

    #[test]
    fn unpacked_previews_read_the_manifest_in_place() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("manifest.json"),
            r#"{"manifest_version":3,"name":"Demo","version":"1.2","permissions":["storage","tabs"],"host_permissions":["https://example.com/*"]}"#,
        )
        .unwrap();
        let parsed = preview_unpacked(dir.path()).unwrap();
        assert_eq!(parsed.name, "Demo");
        assert_eq!(parsed.permissions, vec!["storage", "tabs"]);
        assert_eq!(parsed.host_permissions, vec!["https://example.com/*"]);
        let empty = tempfile::tempdir().unwrap();
        assert!(preview_unpacked(empty.path())
            .unwrap_err()
            .to_string()
            .starts_with("manifest_invalid"));
    }

    #[test]
    fn crx_previews_refuse_garbage_and_leave_no_scratch() {
        let scratch = tempfile::tempdir().unwrap();
        let error = preview_crx(b"not a crx", None, scratch.path()).unwrap_err();
        assert_eq!(error.code, ExtensionErrorCode::CrxInvalid);
        assert_eq!(std::fs::read_dir(scratch.path()).unwrap().count(), 0);
    }

    #[test]
    fn a_permission_change_is_detected() {
        let preview = PendingExtensionInstall {
            pending_id: "p".into(),
            id: None,
            name: "N".into(),
            version: "1".into(),
            description: None,
            permissions: vec!["tabs".into(), "storage".into()],
            host_permissions: vec![],
            source: ExtensionSource::Unpacked,
        };
        let mut installed = BrowserExtension {
            id: "x".into(),
            name: "N".into(),
            version: "1".into(),
            enabled: true,
            source: ExtensionSource::Unpacked,
            installed_at: 0,
            permissions: vec!["storage".into(), "tabs".into()],
            host_permissions: vec![],
            icon_path: None,
            popup_path: None,
            options_path: None,
            description: None,
            update_available: None,
        };
        assert!(same_permissions(&installed, &preview));
        installed.host_permissions.push("<all_urls>".into());
        assert!(!same_permissions(&installed, &preview));
    }

    #[test]
    fn permissions_expanded_detects_new_permissions_and_hosts() {
        let installed = BrowserExtension {
            id: "x".into(),
            name: "N".into(),
            version: "1.0".into(),
            enabled: true,
            source: ExtensionSource::Webstore,
            installed_at: 0,
            permissions: vec!["storage".into()],
            host_permissions: vec!["https://example.com/*".into()],
            icon_path: None,
            popup_path: None,
            options_path: None,
            description: None,
            update_available: None,
        };
        assert!(!permissions_expanded(
            &installed,
            &manifest("N", &["storage"], &["https://example.com/*"])
        ));
        assert!(!permissions_expanded(&installed, &manifest("N", &[], &[])));
        assert!(permissions_expanded(
            &installed,
            &manifest("N", &["storage", "tabs"], &["https://example.com/*"])
        ));
        assert!(permissions_expanded(
            &installed,
            &manifest("N", &["storage"], &["<all_urls>"])
        ));
    }

    #[test]
    fn staged_crx_temp_file_is_removed_when_pending_package_drops() {
        let staged = stage_crx_to_temp(b"dummy-crx").unwrap();
        assert!(staged.exists());
        {
            let _pkg = PendingPackage::Crx {
                staged_path: staged.clone(),
                expected_id: None,
            };
        }
        assert!(!staged.exists());
    }
}
