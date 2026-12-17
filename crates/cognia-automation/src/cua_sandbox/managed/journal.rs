//! Crash-safe Host state. Secrets are deliberately absent from both files.
use super::contracts::*;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MAX_STATE_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedDesktopJournal {
    #[serde(default)]
    pub acceptance_runs: BTreeMap<String, super::service::acceptance::AcceptanceRunRecord>,
    #[serde(default)]
    pub qualification_runs: BTreeMap<String, super::service::qualification_runs::QualificationRunRecord>,
    #[serde(default)]
    pub delegations: BTreeMap<String, super::service::delegation::ManagedDesktopDelegation>,
    /// Reserved transfer volume, retained even after desktop destruction.
    #[serde(default)]
    pub operation_bytes: BTreeMap<String, u64>,
    /// Guest work has no GUI key-up cleanup barrier. Only confirmed operation
    /// teardown clears this marker; GUI cleanup must never clear it.
    #[serde(default)]
    pub operation_quarantines: std::collections::BTreeSet<String>,
    /// Last 1024 content-free operation outcomes, durable with the Host journal.
    #[serde(default)]
    pub operation_audit: std::collections::VecDeque<super::operations::OperationAudit>,
    pub version: u32,
    pub host_id: String,
    pub revision: u64,
    pub last_observed_at: i64,
    pub quotes: BTreeMap<String, ManagedDesktopQuote>,
    pub authorizations: BTreeMap<String, DesktopAuthorization>,
    pub templates: BTreeMap<String, TemplateRecord>,
    pub qualifications: BTreeMap<String, QualificationReceipt>,
    /// Partial v2 lifecycle evidence is retained without enabling production.
    #[serde(default)]
    pub lifecycle_diagnostics: BTreeMap<String, QualificationReceipt>,
    #[serde(default)]
    pub workload_boundaries: BTreeMap<String, HostBoundaryBinding>,
    /// Old journals remain readable but cannot invent missing qualification.
    #[serde(default)]
    pub handoff_diagnostics: BTreeMap<String, NativeHandoffDiagnostic>,
    #[serde(default)]
    pub workload_diagnostics: BTreeMap<String, NativeWorkloadDiagnostic>,
    #[serde(default)]
    pub authority_diagnostics: BTreeMap<String, NativeAuthorityDiagnostic>,
    pub desktops: BTreeMap<String, DesktopRecord>,
    #[serde(default)]
    pub control_quarantines: std::collections::BTreeSet<String>,
    /// Acknowledged agent-held input. A restarted Host cannot reconstruct the
    /// resident key/button list, so recovery treats it as uncertain cleanup.
    #[serde(default)]
    pub agent_held_inputs: BTreeMap<String, u64>,
    #[serde(default)]
    pub control_qualifications:
        BTreeMap<String, super::service::control::ControlQualificationReceipt>,
    /// Rotated provider key generations awaiting removal (ADR-0233 A1).
    #[serde(default)]
    pub retired_credentials: std::collections::BTreeSet<RetiredCredential>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManagedDesktopRegistry {
    pub version: u32,
    pub providers: Vec<ManagedDesktopConfig>,
}
impl Default for ManagedDesktopRegistry {
    fn default() -> Self {
        Self {
            version: 1,
            providers: Vec::new(),
        }
    }
}

pub struct JournalStore {
    #[cfg(test)]
    pub(crate) saves: std::sync::atomic::AtomicU64,
    directory: PathBuf,
    // A process-level file lock also excludes a second service in the same
    // process. An OS-released lock, unlike a sentinel, survives crash recovery.
    lock: File,
}

impl Drop for JournalStore {
    fn drop(&mut self) {
        // A child forked by another thread may retain a duplicate until exec.
        // The store is the sole lock owner, as in the Lume journal.
        let _ = fs2::FileExt::unlock(&self.lock);
    }
}
impl JournalStore {
    pub fn open(directory: &Path) -> Result<Self> {
        use fs2::FileExt;
        private_directory(directory)?;
        let lock = private_open(&directory.join("managed-desktops.lock"))?;
        lock.try_lock_exclusive()
            .map_err(|_| refused("managed_desktop_journal_in_use"))?;
        Ok(Self {
            #[cfg(test)]
            saves: Default::default(),
            directory: directory.to_owned(),
            lock,
        })
    }
    pub fn load_checkpoint(&self, host: &str) -> Result<ManagedDesktopJournal> {
        self.load_inner(host, false)
    }
    pub fn load(&self, host: &str) -> Result<ManagedDesktopJournal> {
        self.load_inner(host, true)
    }
    fn load_inner(&self, host: &str, recover: bool) -> Result<ManagedDesktopJournal> {
        let file = self.directory.join("managed-desktops-journal.json");
        let mut journal: ManagedDesktopJournal = match read_json(&file)? {
            Some(value) => value,
            None => ManagedDesktopJournal {
                version: 1,
                host_id: host.into(),
                ..Default::default()
            },
        };
        if journal.version != 1 || journal.host_id != host {
            return Err(refused("managed_desktop_journal_identity_mismatch"));
        }
        for (key, row) in &journal.desktops {
            if row.desktop.id != *key || row.config.host_id != host {
                return Err(refused("managed_desktop_journal_invalid"));
            }
        }
        // Creating/registering is an unknown outcome after process death,
        // never permission to repeat a billable operation.
        for row in journal.templates.values_mut() {
            if recover && row.state == TemplateState::Registering {
                row.state = TemplateState::Unknown;
            }
        }
        if !recover {
            return Ok(journal);
        }
        for (id, generation) in &journal.agent_held_inputs {
            if journal.desktops.get(id).is_some_and(|row| {
                row.desktop.generation == *generation
                    && row.desktop.state != ManagedDesktopState::Destroyed
            }) {
                journal.control_quarantines.insert(id.clone());
            }
        }
        let now = chrono::Utc::now().timestamp_millis().max(journal.last_observed_at);
        super::service::acceptance::recover(&mut journal, now);
        for record in journal.qualification_runs.values_mut() {
            if record.run.state.active() {
                use super::service::qualification_runs::*;
                record.run.state = QualificationRunState::Interrupted;
                record.run.awaiting_approval = None;
                record.run.error_code = Some("managed_desktop_qualification_interrupted".into());
                record.run.updated_at = now;
                record.run.finished_at = Some(now);
                for category in &mut record.run.categories {
                    if category.state == QualificationCategoryState::Running {
                        category.state = QualificationCategoryState::Failed;
                        category.error_code = record.run.error_code.clone();
                    } else if category.state == QualificationCategoryState::Pending {
                        category.state = QualificationCategoryState::Skipped;
                    }
                }
            }
            if !record.run.state.active() {
                for id in &record.desktop_ids {
                    if let Some(row) = journal.desktops.get_mut(id) {
                        if row.desktop.state != ManagedDesktopState::Destroyed {
                            row.delete_requested = true;
                            row.desktop.state = ManagedDesktopState::Deleting;
                            row.cleanup_requested_at.get_or_insert(now);
                            row.next_retry_at = now;
                        }
                    }
                }
            }
        }
        Ok(journal)
    }
    pub fn registry(&self) -> Result<ManagedDesktopRegistry> {
        let registry: ManagedDesktopRegistry =
            read_json(&self.directory.join("managed-desktops.json"))?.unwrap_or_default();
        if registry.version != 1 {
            return Err(refused("managed_desktop_config_version"));
        }
        let mut ids = std::collections::BTreeSet::new();
        if registry
            .providers
            .iter()
            .any(|c| !ids.insert((&c.owner_principal_id, &c.id)))
        {
            return Err(refused("managed_desktop_config_duplicate"));
        }
        Ok(registry)
    }
    pub fn save_registry(&self, registry: &ManagedDesktopRegistry) -> Result<()> {
        write_json(&self.directory.join("managed-desktops.json"), registry)
    }
    pub fn save(&self, journal: &ManagedDesktopJournal) -> Result<()> {
        #[cfg(test)]
        self.saves.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        write_json(
            &self.directory.join("managed-desktops-journal.json"),
            journal,
        )
    }
}

pub(crate) fn private_directory(path: &Path) -> Result<()> {
    if fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(refused("managed_desktop_storage_invalid"));
    }
    fs::create_dir_all(path).map_err(|_| retryable("managed_desktop_storage_unavailable"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|_| retryable("managed_desktop_storage_unavailable"))?;
    }
    Ok(())
}
fn private_open(path: &Path) -> Result<File> {
    if fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(refused("managed_desktop_storage_invalid"));
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(path)
        .map_err(|_| retryable("managed_desktop_storage_unavailable"))
}
pub(crate) fn read_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    if fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(refused("managed_desktop_storage_invalid"));
    }
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(retryable("managed_desktop_storage_unavailable")),
    };
    if file
        .metadata()
        .map_err(|_| retryable("managed_desktop_storage_unavailable"))?
        .len()
        > MAX_STATE_BYTES
    {
        return Err(refused("managed_desktop_storage_limit"));
    }
    let mut bytes = Vec::new();
    Read::by_ref(&mut file)
        .take(MAX_STATE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| retryable("managed_desktop_storage_unavailable"))?;
    if bytes.len() as u64 > MAX_STATE_BYTES {
        return Err(refused("managed_desktop_storage_limit"));
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| refused("managed_desktop_storage_corrupt"))
}
pub(crate) fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| refused("managed_desktop_storage_invalid"))?;
    let bytes =
        serde_json::to_vec(value).map_err(|_| refused("managed_desktop_storage_invalid"))?;
    if bytes.len() as u64 > MAX_STATE_BYTES {
        return Err(refused("managed_desktop_storage_limit"));
    }
    let mut temp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| retryable("managed_desktop_storage_unavailable"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|_| retryable("managed_desktop_storage_unavailable"))?;
    }
    temp.write_all(&bytes)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|_| retryable("managed_desktop_storage_unavailable"))?;
    temp.persist(path)
        .map_err(|_| retryable("managed_desktop_storage_unavailable"))?;
    File::open(parent)
        .and_then(|dir| dir.sync_all())
        .map_err(|_| retryable("managed_desktop_storage_unavailable"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn owner_drop_releases_the_lock_even_with_an_inherited_descriptor() {
        let tmp = tempfile::tempdir().unwrap();
        let owner = JournalStore::open(tmp.path()).unwrap();
        // A concurrent process launch may briefly retain the same file description.
        let inherited = owner.lock.try_clone().unwrap();
        assert!(JournalStore::open(tmp.path()).is_err());
        drop(owner);
        let next = JournalStore::open(tmp.path()).unwrap();
        drop(inherited);
        assert!(JournalStore::open(tmp.path()).is_err());
        drop(next);
        assert!(JournalStore::open(tmp.path()).is_ok());
    }

    #[test]
    fn journal_round_trip_lock_and_corruption_fail_closed() {
        let tmp = tempfile::tempdir().unwrap();
        let store = JournalStore::open(tmp.path()).unwrap();
        assert!(JournalStore::open(tmp.path()).is_err());
        let mut state = store.load("host").unwrap();
        state.revision = 5;
        store.save(&state).unwrap();
        assert_eq!(store.load("host").unwrap().revision, 5);
        let mut legacy = serde_json::to_value(&state).unwrap();
        legacy.as_object_mut().unwrap().remove("workloadBoundaries");
        legacy.as_object_mut().unwrap().remove("lifecycleDiagnostics");
        for key in ["handoffDiagnostics", "workloadDiagnostics", "authorityDiagnostics"] {
            legacy.as_object_mut().unwrap().remove(key);
        }
        write_json(&tmp.path().join("managed-desktops-journal.json"), &legacy).unwrap();
        let restored = store.load("host").unwrap();
        assert!(restored.workload_boundaries.is_empty());
        assert!(restored.lifecycle_diagnostics.is_empty());
        assert!(restored.handoff_diagnostics.is_empty());
        assert!(restored.workload_diagnostics.is_empty());
        assert!(restored.authority_diagnostics.is_empty());
        assert!(store.load("other").is_err());
        fs::write(tmp.path().join("managed-desktops-journal.json"), b"partial").unwrap();
        assert!(store.load("host").is_err());
        drop(store);
        assert!(JournalStore::open(tmp.path()).is_ok());
    }
    #[cfg(unix)]
    #[test]
    fn storage_refuses_symlink_and_keeps_private_permissions() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("root");
        let store = JournalStore::open(&root).unwrap();
        store.save(&store.load("h").unwrap()).unwrap();
        assert_eq!(
            fs::metadata(root.join("managed-desktops-journal.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        symlink(&root, tmp.path().join("link")).unwrap();
        assert!(JournalStore::open(&tmp.path().join("link")).is_err());
    }
}
