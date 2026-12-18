//! Ownership receipts: one JSON file per entry, `<receipts dir>/<entry id>.json`.
//!
//! A receipt is the crate's recovery journal for that entry. It records who
//! the entry belongs to, where it lives in the managed root, the highest
//! operation generation seen for it, and the stage of the operation in
//! flight, so `EntryManager::recover` can finish or undo it after a crash.
//! Receipts live in the host's app-data folder, not in the managed root: the
//! user can delete `~/Applications/Cognia Apps` without erasing the
//! tombstones that keep a removed entry from coming back.
//!
//! Like every Artifact App record (ADR-0261 §1), a receipt carries no format
//! version: only the current shape exists, and a receipt this build cannot
//! read is reported as unreadable rather than guessed at.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::error::{EntryError, Result};
use crate::fsops::{self, Node};
use crate::ids::{AccountId, BundleId, EntryId, OwnerToken};
use crate::naming;
use crate::registrar::RegistrationOutcome;
use crate::signer::SigningOutcome;

/// The stage of an entry. `Prepare` → `Staged` → `Installed` for a create or
/// replace, `Removing` → `Removed` for a removal.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    /// The receipt names the staging folder and the target; the build may be
    /// partial. Recovery rolls back.
    Prepare,
    /// The build is complete and signed in the staging folder. Recovery rolls
    /// forward.
    Staged,
    /// The entry is published at `path`.
    Installed,
    /// Nothing is installed, but the generation high-water mark is kept: a
    /// first create that failed or was rolled back.
    Absent,
    /// A removal is in flight; the entry must not launch. Recovery rolls
    /// forward.
    Removing,
    /// Tombstone: the entry was removed, and no create for this id is ever
    /// accepted again.
    Removed,
}

/// The working names of the operation in flight.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pending {
    /// Hidden staging folder in the managed root.
    pub staging: String,
    /// The name the new build is published under.
    pub target: String,
    /// The bundle id of the new build; `Receipt::bundle_id` keeps the
    /// previous one until the build is published, so a rollback restores it.
    pub bundle_id: BundleId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Receipt {
    pub entry_id: EntryId,
    /// The local profile that created the entry. Stored as `accountId` in
    /// receipts already on disk.
    #[serde(rename = "accountId")]
    pub local_account_id: AccountId,
    /// Which writer made the entry (`macos-app-bundle`).
    pub writer: String,
    /// The bundle id of the published entry; `None` before the first publish
    /// and for a tombstone written without an install.
    pub bundle_id: Option<BundleId>,
    /// Must match the marker inside the entry before the crate deletes it.
    pub owner_token: OwnerToken,
    /// The operation generation high-water mark. Requests below it are
    /// stale and refused.
    pub generation: u64,
    pub stage: Stage,
    /// The published entry's name in the managed root, while one exists.
    pub path: Option<String>,
    pub pending: Option<Pending>,
    pub signing: Option<SigningOutcome>,
    pub registration: Option<RegistrationOutcome>,
    /// Wall-clock time of the last write, for diagnostics only.
    pub updated_at_ms: u64,
}

impl Receipt {
    /// Whether the entry may launch: a removal has not started.
    pub fn launchable(&self) -> bool {
        !matches!(self.stage, Stage::Removing | Stage::Removed)
    }

    /// Whether the entry holds its bundle id: anything but a tombstone or a
    /// rolled-back first create.
    pub(crate) fn holds_bundle_id(&self, bundle_id: &BundleId) -> bool {
        !matches!(self.stage, Stage::Removed | Stage::Absent)
            && (self.bundle_id.as_ref() == Some(bundle_id)
                || self.pending.as_ref().map(|pending| &pending.bundle_id) == Some(bundle_id))
    }

    /// The shape rules a receipt from disk must satisfy before the crate
    /// acts on it. Names are re-checked so a corrupted receipt cannot point
    /// outside the managed root.
    pub(crate) fn validate(&self, extension: &str) -> std::result::Result<(), &'static str> {
        let pending_allowed =
            matches!(self.stage, Stage::Prepare | Stage::Staged | Stage::Removing);
        let pending_required = matches!(self.stage, Stage::Prepare | Stage::Staged);
        if self.pending.is_some() && !pending_allowed {
            return Err("pending work outside an operation stage");
        }
        if self.pending.is_none() && pending_required {
            return Err("operation stage without pending work");
        }
        match self.stage {
            Stage::Installed if self.path.is_none() => return Err("installed without a path"),
            Stage::Absent | Stage::Removed if self.path.is_some() => {
                return Err("a path on an entry with nothing installed")
            }
            _ => {}
        }
        if let Some(path) = &self.path {
            if !naming::is_safe_entry_name(path, extension) {
                return Err("unsafe entry path");
            }
        }
        if let Some(pending) = &self.pending {
            // A removal that interrupts a create keeps the create's pending
            // names at a higher generation, so the staging generation may be
            // below the receipt's, never above it.
            let staging_ok = pending.staging.starts_with(naming::STAGING_PREFIX)
                && matches!(
                    naming::parse_working_name(&pending.staging, extension),
                    Some((entry, generation)) if entry == self.entry_id && generation <= self.generation
                );
            if !staging_ok {
                return Err("staging name does not match the entry and generation");
            }
            if !naming::is_safe_entry_name(&pending.target, extension) {
                return Err("unsafe target path");
            }
        }
        Ok(())
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

/// A receipt as listed: readable, or the name and why not.
#[derive(Debug)]
pub enum ListedReceipt {
    Readable(Box<Receipt>),
    Unreadable { name: String, detail: String },
}

const RECEIPT_EXTENSION: &str = "json";
const TEMP_SUFFIX: &str = "receipt-tmp";
const MAX_RECEIPT_BYTES: u64 = 64 * 1024;

#[derive(Clone, Debug)]
pub struct ReceiptStore {
    dir: PathBuf,
    extension: &'static str,
}

impl ReceiptStore {
    /// `extension` is the writer's entry extension, used to re-check names.
    pub(crate) fn new(dir: impl Into<PathBuf>, extension: &'static str) -> Self {
        Self {
            dir: dir.into(),
            extension,
        }
    }

    fn path_for(&self, entry: &EntryId) -> PathBuf {
        self.dir.join(format!("{entry}.{RECEIPT_EXTENSION}"))
    }

    /// The receipts folder must be a real folder: a symlink there could make
    /// the atomic rename publish receipts somewhere else.
    fn check_dir(&self) -> Result<bool> {
        match fsops::node(&self.dir)? {
            Node::Missing => Ok(false),
            Node::Dir => Ok(true),
            Node::Symlink => Err(EntryError::UnsafePath {
                path: self.dir.clone(),
                reason: "the receipts folder is a symbolic link",
            }),
            Node::File | Node::Other => Err(EntryError::UnsafePath {
                path: self.dir.clone(),
                reason: "the receipts folder is not a folder",
            }),
        }
    }

    fn parse(&self, name: &str, bytes: &[u8]) -> Result<Receipt> {
        let unreadable = |detail: String| EntryError::ReceiptUnreadable {
            name: name.to_owned(),
            detail,
        };
        let receipt: Receipt =
            serde_json::from_slice(bytes).map_err(|error| unreadable(error.to_string()))?;
        receipt
            .validate(self.extension)
            .map_err(|detail| unreadable(detail.to_owned()))?;
        if format!("{}.{RECEIPT_EXTENSION}", receipt.entry_id) != name {
            return Err(unreadable("file name does not match the entry id".into()));
        }
        Ok(receipt)
    }

    pub fn load(&self, entry: &EntryId) -> Result<Option<Receipt>> {
        if !self.check_dir()? {
            return Ok(None);
        }
        let path = self.path_for(entry);
        let name = format!("{entry}.{RECEIPT_EXTENSION}");
        match fsops::node(&path)? {
            Node::Missing => return Ok(None),
            Node::File => {}
            _ => {
                return Err(EntryError::ReceiptUnreadable {
                    name,
                    detail: "not a regular file".into(),
                })
            }
        }
        let bytes = fsops::read_bounded(&path, MAX_RECEIPT_BYTES)?.ok_or_else(|| {
            EntryError::ReceiptUnreadable {
                name: name.clone(),
                detail: "missing, oversized or not a regular file".into(),
            }
        })?;
        self.parse(&name, &bytes).map(Some)
    }

    pub fn save(&self, receipt: &Receipt) -> Result<()> {
        if let Err(detail) = receipt.validate(self.extension) {
            // A bug in the state machine, caught before it reaches disk.
            return Err(EntryError::ReceiptUnreadable {
                name: receipt.entry_id.to_string(),
                detail: detail.to_owned(),
            });
        }
        if !self.check_dir()? {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder
                .create(&self.dir)
                .map_err(|error| EntryError::io("create directory", &self.dir, error))?;
        }
        let mut stamped = receipt.clone();
        stamped.updated_at_ms = now_ms();
        let bytes = serde_json::to_vec_pretty(&stamped).map_err(|error| {
            EntryError::io(
                "encode receipt",
                self.path_for(&receipt.entry_id),
                error.into(),
            )
        })?;
        let path = self.path_for(&receipt.entry_id);
        cognia_core::fs_atomic::atomic_write_private_without_backup(&path, &bytes, TEMP_SUFFIX)
            .map_err(|error| EntryError::io("write receipt", path, error))
    }

    /// Every receipt in the folder, readable or not. Files that are not
    /// receipts (temporaries, strays) are skipped.
    pub fn list(&self) -> Result<Vec<ListedReceipt>> {
        if !self.check_dir()? {
            return Ok(Vec::new());
        }
        let mut listed = Vec::new();
        let entries =
            fs::read_dir(&self.dir).map_err(|error| EntryError::io("list", &self.dir, error))?;
        for entry in entries {
            let entry = entry.map_err(|error| EntryError::io("list", &self.dir, error))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(stem) = name.strip_suffix(&format!(".{RECEIPT_EXTENSION}")) else {
                continue;
            };
            let Ok(entry_id) = EntryId::parse(stem) else {
                continue;
            };
            match self.load(&entry_id) {
                Ok(Some(receipt)) => listed.push(ListedReceipt::Readable(Box::new(receipt))),
                Ok(None) => {}
                Err(EntryError::ReceiptUnreadable { name, detail }) => {
                    listed.push(ListedReceipt::Unreadable { name, detail })
                }
                Err(error) => return Err(error),
            }
        }
        listed.sort_by_key(listed_name);
        Ok(listed)
    }

    /// Remove temporaries a crash left behind mid-write
    /// (`<id>.json.receipt-tmp.<pid>.<n>.<nanos>`).
    pub(crate) fn clean_temporaries(&self) -> Result<Vec<PathBuf>> {
        if !self.check_dir()? {
            return Ok(Vec::new());
        }
        let mut removed = Vec::new();
        let entries =
            fs::read_dir(&self.dir).map_err(|error| EntryError::io("list", &self.dir, error))?;
        for entry in entries {
            let entry = entry.map_err(|error| EntryError::io("list", &self.dir, error))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_temporary = name
                .split_once(&format!(".{RECEIPT_EXTENSION}.{TEMP_SUFFIX}."))
                .is_some_and(|(stem, _)| EntryId::parse(stem).is_ok());
            if is_temporary {
                let path = entry.path();
                fsops::remove_node(&path)?;
                removed.push(path);
            }
        }
        Ok(removed)
    }
}

fn listed_name(listed: &ListedReceipt) -> String {
    match listed {
        ListedReceipt::Readable(receipt) => receipt.entry_id.to_string(),
        ListedReceipt::Unreadable { name, .. } => name.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

    fn sample(stage: Stage) -> Receipt {
        let entry_id = EntryId::parse(ID).unwrap();
        let pending = matches!(stage, Stage::Prepare | Stage::Staged).then(|| Pending {
            staging: naming::staging_name(&entry_id, 3, "app"),
            target: "Todo.app".into(),
            bundle_id: BundleId::parse("com.example.todo").unwrap(),
        });
        Receipt {
            entry_id,
            local_account_id: AccountId::parse("acct_one").unwrap(),
            writer: "macos-app-bundle".into(),
            bundle_id: Some(BundleId::parse("com.example.todo").unwrap()),
            owner_token: OwnerToken::generate(),
            generation: 3,
            stage,
            path: matches!(stage, Stage::Installed | Stage::Removing).then(|| "Todo.app".into()),
            pending,
            signing: Some(SigningOutcome::Signed),
            registration: None,
            updated_at_ms: 0,
        }
    }

    #[test]
    fn receipts_round_trip_atomically_without_backups() {
        let dir = tempfile::tempdir().unwrap();
        let store = ReceiptStore::new(dir.path().join("receipts"), "app");
        let receipt = sample(Stage::Installed);
        assert_eq!(store.load(&receipt.entry_id).unwrap(), None);
        store.save(&receipt).unwrap();
        store.save(&receipt).unwrap();
        let loaded = store.load(&receipt.entry_id).unwrap().unwrap();
        assert_eq!(loaded.stage, Stage::Installed);
        assert_eq!(loaded.owner_token, receipt.owner_token);
        assert_eq!(loaded.local_account_id, receipt.local_account_id);
        assert!(loaded.updated_at_ms > 0);
        // Receipts already on disk name the profile `accountId`.
        let stored: serde_json::Value =
            serde_json::from_slice(&fs::read(store.dir.join(format!("{ID}.json"))).unwrap())
                .unwrap();
        assert_eq!(stored["accountId"], "acct_one");
        let names: Vec<_> = fs::read_dir(&store.dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec![format!("{ID}.json")]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&store.dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);
        }
    }

    #[test]
    fn the_shape_rules_reject_inconsistent_receipts() {
        let mut installed_without_path = sample(Stage::Installed);
        installed_without_path.path = None;
        assert!(installed_without_path.validate("app").is_err());

        let mut prepare_without_pending = sample(Stage::Prepare);
        prepare_without_pending.pending = None;
        assert!(prepare_without_pending.validate("app").is_err());

        let mut traversal = sample(Stage::Installed);
        traversal.path = Some("../../Library/LaunchAgents/x.app".into());
        assert!(traversal.validate("app").is_err());

        let mut wrong_staging = sample(Stage::Staged);
        wrong_staging.pending.as_mut().unwrap().staging = "elsewhere.app".into();
        assert!(wrong_staging.validate("app").is_err());

        // A removal that interrupted a create keeps the create's staging
        // name at a higher generation; a staging generation above the
        // receipt's never happens.
        let mut removing_a_create = sample(Stage::Staged);
        removing_a_create.stage = Stage::Removing;
        removing_a_create.generation = 4;
        assert!(removing_a_create.validate("app").is_ok());
        let mut future_staging = sample(Stage::Staged);
        future_staging.pending.as_mut().unwrap().staging =
            naming::staging_name(&future_staging.entry_id, 9, "app");
        assert!(future_staging.validate("app").is_err());

        let mut tombstone_with_path = sample(Stage::Removed);
        tombstone_with_path.path = Some("Todo.app".into());
        assert!(tombstone_with_path.validate("app").is_err());

        for stage in [
            Stage::Prepare,
            Stage::Staged,
            Stage::Installed,
            Stage::Removing,
            Stage::Removed,
        ] {
            assert!(sample(stage).validate("app").is_ok(), "{stage:?}");
        }
        assert!(!sample(Stage::Removing).launchable());
        assert!(!sample(Stage::Removed).launchable());
        assert!(sample(Stage::Installed).launchable());
    }

    #[test]
    fn unreadable_receipts_are_listed_not_guessed() {
        let dir = tempfile::tempdir().unwrap();
        let store = ReceiptStore::new(dir.path(), "app");
        store.save(&sample(Stage::Installed)).unwrap();
        let other = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
        fs::write(dir.path().join(format!("{other}.json")), b"{\"entryId\":1}").unwrap();
        // An unknown field is a shape this build does not know.
        let mut extra: serde_json::Value = serde_json::to_value(sample(Stage::Installed)).unwrap();
        extra["formatVersion"] = 2.into();
        let third = "2c5f39cb-3fb2-42e3-994f-1127e4ddb538";
        extra["entryId"] = third.into();
        fs::write(dir.path().join(format!("{third}.json")), extra.to_string()).unwrap();
        fs::write(dir.path().join("notes.txt"), b"stray").unwrap();
        let listed = store.list().unwrap();
        assert_eq!(listed.len(), 3);
        assert!(matches!(&listed[0], ListedReceipt::Readable(_)));
        assert!(
            matches!(&listed[1], ListedReceipt::Unreadable { name, .. } if name.starts_with(other))
        );
        assert!(
            matches!(&listed[2], ListedReceipt::Unreadable { name, .. } if name.starts_with(third))
        );
        let error = store.load(&EntryId::parse(other).unwrap()).unwrap_err();
        assert_eq!(error.code(), "desktop_entries_receipt_unreadable");
    }

    #[test]
    fn a_receipt_under_another_entrys_name_is_unreadable() {
        let dir = tempfile::tempdir().unwrap();
        let store = ReceiptStore::new(dir.path(), "app");
        let receipt = sample(Stage::Installed);
        let other = EntryId::parse("1b4e28ba-2fa1-41d2-883f-0016d3cca427").unwrap();
        fs::write(
            dir.path().join(format!("{other}.json")),
            serde_json::to_vec(&receipt).unwrap(),
        )
        .unwrap();
        assert!(store.load(&other).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_receipts_and_folders_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let link = dir.path().join("receipts");
        std::os::unix::fs::symlink(elsewhere.path(), &link).unwrap();
        let store = ReceiptStore::new(&link, "app");
        assert_eq!(
            store.save(&sample(Stage::Installed)).unwrap_err().code(),
            "desktop_entries_unsafe_path"
        );
        assert_eq!(fs::read_dir(elsewhere.path()).unwrap().count(), 0);

        let real = ReceiptStore::new(dir.path().join("real"), "app");
        real.save(&sample(Stage::Installed)).unwrap();
        let path = real.path_for(&EntryId::parse(ID).unwrap());
        let target = elsewhere.path().join("target.json");
        fs::rename(&path, &target).unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();
        assert_eq!(
            real.load(&EntryId::parse(ID).unwrap()).unwrap_err().code(),
            "desktop_entries_receipt_unreadable"
        );
    }

    #[test]
    fn crash_temporaries_are_cleaned_and_strays_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let store = ReceiptStore::new(dir.path(), "app");
        let temporary = dir.path().join(format!("{ID}.json.receipt-tmp.1.2.3"));
        fs::write(&temporary, b"partial").unwrap();
        fs::write(dir.path().join("keep.json.receipt-tmp.1"), b"not ours").unwrap();
        assert_eq!(store.clean_temporaries().unwrap(), vec![temporary.clone()]);
        assert!(!temporary.exists());
        assert!(dir.path().join("keep.json.receipt-tmp.1").exists());
    }

    #[test]
    fn bundle_ids_are_held_until_the_tombstone() {
        let bundle = BundleId::parse("com.example.todo").unwrap();
        assert!(sample(Stage::Installed).holds_bundle_id(&bundle));
        assert!(sample(Stage::Removing).holds_bundle_id(&bundle));
        assert!(!sample(Stage::Removed).holds_bundle_id(&bundle));
        let mut pending = sample(Stage::Prepare);
        pending.bundle_id = None;
        assert!(pending.holds_bundle_id(&bundle));
    }
}
