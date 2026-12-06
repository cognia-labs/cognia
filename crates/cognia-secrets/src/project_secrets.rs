//! Project-environment secrets with explicit per-workspace authorization (F3, F4, F21).
//!
//! Physically isolated from connector credentials (`com.cognia.platforms`) and
//! model/git host secrets. Values live under [`PROJECT_SECRET_SERVICE`] and
//! never leave the Host. Value-free metadata (including a random 32-byte hex
//! `revision` rotated on every write, plus explicit `authorized_workspaces`)
//! lives under [`PROJECT_SECRET_INDEX_SERVICE`] so setup reuse (F21) and UI
//! preflight (F3) can verify binding and detect rotation without reading any
//! secret value.

use std::collections::BTreeSet;
use std::path::Path;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::host_secrets::SecretWriter;
use crate::secret_store::{self, SecretMutation};

/// Encrypted secret-store service holding project-environment secret values.
pub const PROJECT_SECRET_SERVICE: &str = "com.cognia.project-secrets/v1";
/// Encrypted secret-store service holding value-free project secret metadata.
const PROJECT_SECRET_INDEX_SERVICE: &str = "com.cognia.project-secrets-index/v1";

const MAX_NAME_LEN: usize = 128;
const MAX_VALUE_LEN: usize = 64 * 1024;

static PROJECT_SECRETS_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProjectSecretError {
    InvalidRef(String),
    InvalidValue(String),
    Missing(String),
    Unauthorized { name: String },
    StoreUnavailable(String),
}

impl ProjectSecretError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidRef(_) => "invalid_ref",
            Self::InvalidValue(_) => "invalid_value",
            Self::Missing(_) => "missing",
            Self::Unauthorized { .. } => "unauthorized",
            Self::StoreUnavailable(_) => "store_locked",
        }
    }
}

impl std::fmt::Display for ProjectSecretError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidRef(msg) => write!(f, "invalid project secret reference: {msg}"),
            Self::InvalidValue(msg) => write!(f, "invalid project secret value: {msg}"),
            Self::Missing(name) => write!(f, "missing project secret: {name}"),
            Self::Unauthorized { name } => {
                write!(f, "project secret is not authorized for this workspace: {name}")
            }
            Self::StoreUnavailable(msg) => write!(f, "project secret store unavailable: {msg}"),
        }
    }
}

impl std::error::Error for ProjectSecretError {}

/// Value-free metadata for one project secret stored on this Host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSecretEntry {
    pub name: String,
    pub revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set_by: Option<SecretWriter>,
    #[serde(default)]
    pub authorized_workspaces: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexRecord {
    revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    set_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    set_by: Option<SecretWriter>,
    #[serde(default)]
    authorized_workspaces: Vec<String>,
}

/// Value-free preflight status for one secret reference on a target workspace (F3, F21).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectSecretStatus {
    Bound,
    Missing,
    Unauthorized,
    InvalidRef,
    StoreLocked,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSecretPreflightItem {
    pub keyring_ref: String,
    pub status: ProjectSecretStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

/// Validate a project secret name. Rejects `:` (preventing cross-namespace
/// connector-keyring escape, F4), `..`, whitespace, and control characters.
pub fn validate_name(raw: &str) -> Result<String, ProjectSecretError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_NAME_LEN {
        return Err(ProjectSecretError::InvalidRef(
            "secret name must be 1..=128 characters".into(),
        ));
    }
    if trimmed.contains(':') {
        return Err(ProjectSecretError::InvalidRef(
            "secret name must not contain ':' (cross-namespace references are refused)".into(),
        ));
    }
    if trimmed.contains("..") || trimmed.starts_with('/') || trimmed.ends_with('/') {
        return Err(ProjectSecretError::InvalidRef(
            "secret name must not contain path traversal segments".into(),
        ));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'/'))
    {
        return Err(ProjectSecretError::InvalidRef(
            "secret name may contain only ASCII letters, digits, '_', '-', '.', '/'".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Canonical workspace identity used to bind project secret grants (ADR-0245, F4).
pub fn canonical_workspace_key(workspace_root: &Path) -> String {
    let resolved = std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let raw = resolved.to_string_lossy().replace('\\', "/");
    let trimmed = raw.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_string()
    } else {
        trimmed.to_string()
    }
}

fn new_revision() -> String {
    let mut bytes = [0_u8; 32];
    rand::fill(&mut bytes);
    hex::encode(bytes)
}

fn read_index_record(name: &str) -> Result<Option<IndexRecord>, ProjectSecretError> {
    let raw = secret_store::get(PROJECT_SECRET_INDEX_SERVICE, name)
        .map_err(ProjectSecretError::StoreUnavailable)?;
    let Some(raw) = raw else {
        return Ok(None);
    };
    let parsed: IndexRecord = serde_json::from_str(&raw)
        .map_err(|error| ProjectSecretError::StoreUnavailable(format!("corrupt project secret index: {error}")))?;
    Ok(Some(parsed))
}

fn to_entry(name: String, record: IndexRecord) -> ProjectSecretEntry {
    ProjectSecretEntry {
        name,
        revision: record.revision,
        set_at: record.set_at,
        set_by: record.set_by,
        authorized_workspaces: record.authorized_workspaces,
    }
}

/// Create or rotate a project secret on this Host, optionally granting access
/// to `workspace_root` in the same atomic write (F3, F4).
pub fn set(
    name: &str,
    value: &str,
    workspace_root: Option<&Path>,
    set_by: Option<SecretWriter>,
    now_ms: i64,
) -> Result<ProjectSecretEntry, ProjectSecretError> {
    let name = validate_name(name)?;
    if value.is_empty() || value.len() > MAX_VALUE_LEN {
        return Err(ProjectSecretError::InvalidValue(
            "secret value must be non-empty and at most 64 KiB".into(),
        ));
    }
    let _guard = PROJECT_SECRETS_LOCK.lock();
    let existing = read_index_record(&name)?;
    let mut grants: BTreeSet<String> = existing
        .map(|rec| rec.authorized_workspaces.into_iter().collect())
        .unwrap_or_default();
    if let Some(root) = workspace_root {
        grants.insert(canonical_workspace_key(root));
    }
    let record = IndexRecord {
        revision: new_revision(),
        set_at: Some(now_ms),
        set_by,
        authorized_workspaces: grants.into_iter().collect(),
    };
    let index_json = serde_json::to_string(&record)
        .map_err(|error| ProjectSecretError::StoreUnavailable(error.to_string()))?;
    secret_store::apply_batch(&[
        SecretMutation::Set {
            service: PROJECT_SECRET_SERVICE,
            account: &name,
            value,
        },
        SecretMutation::Set {
            service: PROJECT_SECRET_INDEX_SERVICE,
            account: &name,
            value: &index_json,
        },
    ])
    .map_err(ProjectSecretError::StoreUnavailable)?;
    Ok(to_entry(name, record))
}

/// Authorize `workspace_root` to read an existing project secret (F3, F4).
pub fn grant_workspace(
    name: &str,
    workspace_root: &Path,
) -> Result<ProjectSecretEntry, ProjectSecretError> {
    let name = validate_name(name)?;
    let _guard = PROJECT_SECRETS_LOCK.lock();
    let Some(mut record) = read_index_record(&name)? else {
        return Err(ProjectSecretError::Missing(name));
    };
    let value_present = secret_store::get(PROJECT_SECRET_SERVICE, &name)
        .map_err(ProjectSecretError::StoreUnavailable)?
        .is_some();
    if !value_present {
        return Err(ProjectSecretError::Missing(name));
    }
    let mut grants: BTreeSet<String> = record.authorized_workspaces.into_iter().collect();
    grants.insert(canonical_workspace_key(workspace_root));
    record.authorized_workspaces = grants.into_iter().collect();
    let index_json = serde_json::to_string(&record)
        .map_err(|error| ProjectSecretError::StoreUnavailable(error.to_string()))?;
    secret_store::set(PROJECT_SECRET_INDEX_SERVICE, &name, &index_json)
        .map_err(ProjectSecretError::StoreUnavailable)?;
    Ok(to_entry(name, record))
}

/// Revoke `workspace_root`'s authorization to read `name` (F4).
pub fn revoke_workspace(
    name: &str,
    workspace_root: &Path,
) -> Result<ProjectSecretEntry, ProjectSecretError> {
    let name = validate_name(name)?;
    let _guard = PROJECT_SECRETS_LOCK.lock();
    let Some(mut record) = read_index_record(&name)? else {
        return Err(ProjectSecretError::Missing(name));
    };
    let key = canonical_workspace_key(workspace_root);
    record.authorized_workspaces.retain(|w| w != &key);
    let index_json = serde_json::to_string(&record)
        .map_err(|error| ProjectSecretError::StoreUnavailable(error.to_string()))?;
    secret_store::set(PROJECT_SECRET_INDEX_SERVICE, &name, &index_json)
        .map_err(ProjectSecretError::StoreUnavailable)?;
    Ok(to_entry(name, record))
}

/// Atomically remove a project secret and its metadata index.
pub fn delete(name: &str) -> Result<bool, ProjectSecretError> {
    let name = validate_name(name)?;
    let _guard = PROJECT_SECRETS_LOCK.lock();
    let existed = read_index_record(&name)?.is_some()
        || secret_store::get(PROJECT_SECRET_SERVICE, &name)
            .map_err(ProjectSecretError::StoreUnavailable)?
            .is_some();
    if !existed {
        return Ok(false);
    }
    secret_store::apply_batch(&[
        SecretMutation::Delete {
            service: PROJECT_SECRET_SERVICE,
            account: &name,
        },
        SecretMutation::Delete {
            service: PROJECT_SECRET_INDEX_SERVICE,
            account: &name,
        },
    ])
    .map_err(ProjectSecretError::StoreUnavailable)?;
    Ok(true)
}

/// List all project secrets on this Host as value-free metadata entries (F3).
pub fn list() -> Result<Vec<ProjectSecretEntry>, ProjectSecretError> {
    let _guard = PROJECT_SECRETS_LOCK.lock();
    let mut names = secret_store::list_accounts(PROJECT_SECRET_INDEX_SERVICE)
        .map_err(ProjectSecretError::StoreUnavailable)?;
    names.sort();
    let mut out = Vec::with_capacity(names.len());
    for name in names {
        if let Some(record) = read_index_record(&name)? {
            out.push(to_entry(name, record));
        }
    }
    Ok(out)
}

/// Value-free preflight check for a workspace's declared secret references (F3, F21).
/// Never reads or returns secret values.
pub fn preflight_check(
    workspace_root: &Path,
    refs: &[String],
) -> Vec<ProjectSecretPreflightItem> {
    let _guard = PROJECT_SECRETS_LOCK.lock();
    let workspace_key = canonical_workspace_key(workspace_root);
    refs.iter()
        .map(|raw_ref| {
            let Ok(name) = validate_name(raw_ref) else {
                return ProjectSecretPreflightItem {
                    keyring_ref: raw_ref.clone(),
                    status: ProjectSecretStatus::InvalidRef,
                    revision: None,
                };
            };
            let record = match read_index_record(&name) {
                Ok(Some(rec)) => rec,
                Ok(None) => {
                    return ProjectSecretPreflightItem {
                        keyring_ref: raw_ref.clone(),
                        status: ProjectSecretStatus::Missing,
                        revision: None,
                    };
                }
                Err(_) => {
                    return ProjectSecretPreflightItem {
                        keyring_ref: raw_ref.clone(),
                        status: ProjectSecretStatus::StoreLocked,
                        revision: None,
                    };
                }
            };
            match secret_store::get(PROJECT_SECRET_SERVICE, &name) {
                Ok(Some(_)) => {}
                Ok(None) => {
                    return ProjectSecretPreflightItem {
                        keyring_ref: raw_ref.clone(),
                        status: ProjectSecretStatus::Missing,
                        revision: None,
                    };
                }
                Err(_) => {
                    return ProjectSecretPreflightItem {
                        keyring_ref: raw_ref.clone(),
                        status: ProjectSecretStatus::StoreLocked,
                        revision: None,
                    };
                }
            }
            if !record.authorized_workspaces.iter().any(|w| w == &workspace_key) {
                return ProjectSecretPreflightItem {
                    keyring_ref: raw_ref.clone(),
                    status: ProjectSecretStatus::Unauthorized,
                    revision: None,
                };
            }
            ProjectSecretPreflightItem {
                keyring_ref: raw_ref.clone(),
                status: ProjectSecretStatus::Bound,
                revision: Some(record.revision),
            }
        })
        .collect()
}

/// Resolve a project secret value strictly for an explicitly authorized
/// workspace root (F4). Refuses cross-namespace `:` references and refuses any
/// workspace that has not been granted this secret.
pub fn resolve_for_workspace(
    workspace_root: &Path,
    raw_ref: &str,
) -> Result<(String, String), ProjectSecretError> {
    let name = validate_name(raw_ref)?;
    let _guard = PROJECT_SECRETS_LOCK.lock();
    let Some(record) = read_index_record(&name)? else {
        return Err(ProjectSecretError::Missing(name));
    };
    let workspace_key = canonical_workspace_key(workspace_root);
    if !record.authorized_workspaces.iter().any(|w| w == &workspace_key) {
        return Err(ProjectSecretError::Unauthorized { name });
    }
    let value = secret_store::get(PROJECT_SECRET_SERVICE, &name)
        .map_err(ProjectSecretError::StoreUnavailable)?
        .ok_or_else(|| ProjectSecretError::Missing(name))?;
    Ok((value, record.revision))
}

/// Remove every project secret written by a revoked paired device (F4/F29).
pub fn forget_device(device_id: &str) -> Result<Vec<String>, ProjectSecretError> {
    let _guard = PROJECT_SECRETS_LOCK.lock();
    let names = secret_store::list_accounts(PROJECT_SECRET_INDEX_SERVICE)
        .map_err(ProjectSecretError::StoreUnavailable)?;
    let mut removed = Vec::new();
    for name in names {
        if let Some(record) = read_index_record(&name)? {
            if record
                .set_by
                .as_ref()
                .is_some_and(|writer| writer.device_id == device_id)
            {
                secret_store::apply_batch(&[
                    SecretMutation::Delete {
                        service: PROJECT_SECRET_SERVICE,
                        account: &name,
                    },
                    SecretMutation::Delete {
                        service: PROJECT_SECRET_INDEX_SERVICE,
                        account: &name,
                    },
                ])
                .map_err(ProjectSecretError::StoreUnavailable)?;
                removed.push(name);
            }
        }
    }
    Ok(removed)
}

/// Every paired device id that currently owns at least one project secret on
/// this Host, so offline revocation sweeps can purge project secrets alongside
/// host secrets (F4/F29).
pub fn writer_device_ids() -> Result<BTreeSet<String>, ProjectSecretError> {
    let _guard = PROJECT_SECRETS_LOCK.lock();
    let names = secret_store::list_accounts(PROJECT_SECRET_INDEX_SERVICE)
        .map_err(ProjectSecretError::StoreUnavailable)?;
    let mut writers = BTreeSet::new();
    for name in names {
        if let Some(writer) = read_index_record(&name)?.and_then(|record| record.set_by) {
            writers.insert(writer.device_id);
        }
    }
    Ok(writers)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDir(std::path::PathBuf);
    impl TestDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "cognia-proj-sec-{tag}-{}-{}",
                std::process::id(),
                new_revision()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn enforces_per_workspace_authorization_and_rejects_connector_namespace_escape() {
        let dir_a = TestDir::new("a");
        let dir_b = TestDir::new("b");

        // Cross-namespace connector reference syntax (`adapter:token`) is rejected outright (F4).
        let bad = resolve_for_workspace(dir_a.path(), "tg-personal:botToken").unwrap_err();
        assert_eq!(bad.code(), "invalid_ref");

        // Secret created for workspace A is readable in A, refused in B.
        let entry = set(
            "npm_token_f4_test",
            "npm-secret-v1",
            Some(dir_a.path()),
            None,
            100,
        )
        .unwrap();
        assert_eq!(entry.authorized_workspaces.len(), 1);
        let (val_a, rev_a) = resolve_for_workspace(dir_a.path(), "npm_token_f4_test").unwrap();
        assert_eq!(val_a, "npm-secret-v1");
        assert_eq!(rev_a, entry.revision);

        let err_b = resolve_for_workspace(dir_b.path(), "npm_token_f4_test").unwrap_err();
        assert_eq!(err_b.code(), "unauthorized");

        // Preflight reports bound for A, unauthorized for B, missing for unknown, invalid_ref for ':'.
        let preflight_a = preflight_check(
            dir_a.path(),
            &[
                "npm_token_f4_test".into(),
                "absent_f4_test".into(),
                "lark:appSecret".into(),
            ],
        );
        assert_eq!(preflight_a[0].status, ProjectSecretStatus::Bound);
        assert_eq!(preflight_a[0].revision.as_deref(), Some(entry.revision.as_str()));
        assert_eq!(preflight_a[1].status, ProjectSecretStatus::Missing);
        assert_eq!(preflight_a[2].status, ProjectSecretStatus::InvalidRef);

        let preflight_b = preflight_check(dir_b.path(), &["npm_token_f4_test".into()]);
        assert_eq!(preflight_b[0].status, ProjectSecretStatus::Unauthorized);
        assert!(preflight_b[0].revision.is_none());

        // Rotating the secret changes its value-free revision (F21) while preserving grants.
        let rotated = set(
            "npm_token_f4_test",
            "npm-secret-v2",
            None,
            None,
            200,
        )
        .unwrap();
        assert_ne!(rotated.revision, entry.revision);
        let (val_a2, rev_a2) = resolve_for_workspace(dir_a.path(), "npm_token_f4_test").unwrap();
        assert_eq!(val_a2, "npm-secret-v2");
        assert_eq!(rev_a2, rotated.revision);

        // Granting workspace B allows B to read it; revoking denies again.
        grant_workspace("npm_token_f4_test", dir_b.path()).unwrap();
        assert_eq!(
            resolve_for_workspace(dir_b.path(), "npm_token_f4_test").unwrap().0,
            "npm-secret-v2"
        );
        revoke_workspace("npm_token_f4_test", dir_b.path()).unwrap();
        assert_eq!(
            resolve_for_workspace(dir_b.path(), "npm_token_f4_test")
                .unwrap_err()
                .code(),
            "unauthorized"
        );

        assert!(delete("npm_token_f4_test").unwrap());
    }

    #[test]
    fn forget_device_removes_only_project_secrets_written_by_that_device() {
        let dir = TestDir::new("dev");
        set(
            "dev_secret_f4_rev",
            "val-1",
            Some(dir.path()),
            Some(SecretWriter {
                device_id: "phone-revoked-f4".into(),
                label: Some("Phone".into()),
            }),
            100,
        )
        .unwrap();
        set("host_secret_f4_keep", "val-2", Some(dir.path()), None, 100).unwrap();

        assert!(writer_device_ids().unwrap().contains("phone-revoked-f4"));
        let removed = forget_device("phone-revoked-f4").unwrap();
        assert_eq!(removed, vec!["dev_secret_f4_rev".to_string()]);
        assert!(!writer_device_ids().unwrap().contains("phone-revoked-f4"));
        assert_eq!(
            resolve_for_workspace(dir.path(), "dev_secret_f4_rev")
                .unwrap_err()
                .code(),
            "missing"
        );
        assert_eq!(
            resolve_for_workspace(dir.path(), "host_secret_f4_keep")
                .unwrap()
                .0,
            "val-2"
        );
        let _ = delete("host_secret_f4_keep");
    }
}
