//! [`EntryManager`]: create, replace, verify and remove managed entries, keep
//! their receipts, and recover half-done work after a crash.
//!
//! Every mutation follows the same journal discipline: write the receipt for
//! the next stage first, then touch the disk, so a crash at any point leaves
//! a receipt that says what to finish or undo.
//!
//! ```text
//! create / replace at generation G     remove at generation G
//!   receipt Prepare(target, staging)     receipt Removing
//!   build + sign in staging              delete the owned entry and leftovers
//!   receipt Staged                       receipt Removed (tombstone)
//!   publish: rename, or exchange with the previous build
//!   delete the previous build, register
//!   receipt Installed
//! ```
//!
//! Recovery rolls `Prepare` back (the request that would rebuild it is gone;
//! the caller retries at the same generation) and rolls `Staged` and
//! `Removing` forward. Whether a publish already happened is read from the
//! disk, not trusted from the receipt: the marker inside the entry at the
//! target names the generation that built it.
//!
//! Operations are serialized by one lock per manager. The desktop host is
//! single-instance, so one manager per process is the only writer of its
//! receipts and its root.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use parking_lot::Mutex;

use crate::error::{EntryError, Result};
use crate::fsops::{self, Node};
use crate::ids::{AccountId, BundleId, EntryId, OwnerToken};
use crate::naming;
use crate::receipt::{ListedReceipt, Pending, Receipt, ReceiptStore, Stage};
use crate::registrar::RegistrationOutcome;
use crate::root::{self, ManagedRoot};
use crate::signer::SigningOutcome;
use crate::writer::{self, EntrySpec, EntryWriter, HostPlatform, OwnerMarker};

/// Where a manager keeps entries and receipts.
#[derive(Clone, Debug)]
pub struct EntryManagerConfig {
    pub root: ManagedRoot,
    /// A folder the host owns in its app-data directory.
    pub receipts_dir: PathBuf,
}

/// Create or replace the entry `entry_id` at `generation`.
#[derive(Clone, Debug)]
pub struct InstallRequest {
    pub entry_id: EntryId,
    pub local_account_id: AccountId,
    pub display_name: String,
    pub bundle_id: BundleId,
    /// The icon as PNG.
    pub icon_png: Vec<u8>,
    /// The launcher executable copied into the entry.
    pub launcher: PathBuf,
    /// Extra Info.plist string keys (the install id and the localized
    /// no-host alert for the launcher).
    pub extra_info: BTreeMap<String, String>,
    pub generation: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstallReport {
    /// Absolute path of the published entry.
    pub path: PathBuf,
    /// Its name in the managed root.
    pub name: String,
    pub generation: u64,
    /// The request repeated the operation already completed at this
    /// generation, and the entry was left as it was.
    pub unchanged: bool,
    pub signing: Option<SigningOutcome>,
    pub registration: Option<RegistrationOutcome>,
}

#[derive(Clone, Debug)]
pub struct RemoveRequest {
    pub entry_id: EntryId,
    pub local_account_id: AccountId,
    pub generation: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RemoveReport {
    /// Paths deleted: the published entry and any working leftovers.
    pub removed: Vec<PathBuf>,
    /// Something sits at the recorded path but carries no marker of ours,
    /// so it was left alone.
    pub left_in_place: Option<PathBuf>,
    /// A tombstone already existed.
    pub already_removed: bool,
    /// The receipt could not be read, so nothing on disk could be proven
    /// ours; it was replaced by a tombstone and nothing was deleted.
    pub receipt_was_unreadable: bool,
}

/// What [`EntryManager::status`] found for one entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EntryState {
    /// No receipt.
    NotInstalled,
    /// A receipt with nothing installed (a first create that did not finish).
    Absent,
    /// Published where the receipt says, and the marker proves it is ours.
    Installed { path: PathBuf },
    /// The receipt says installed, but nothing is at the path: repair.
    Missing { path: PathBuf },
    /// Something that is not ours sits at the path: repair.
    Foreign { path: PathBuf },
    /// An operation is in flight, or a crash interrupted one that
    /// [`EntryManager::recover`] has not finished yet.
    Pending { stage: Stage },
    /// A removal is in flight or failed and will be retried.
    Removing,
    /// Tombstone.
    Removed,
    /// The receipt exists but this build cannot read it.
    Unreadable { detail: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntryStatus {
    pub entry_id: EntryId,
    pub state: EntryState,
    pub local_account_id: Option<AccountId>,
    pub generation: Option<u64>,
    /// The receipt allows a launch: a build is published (or still
    /// published while its replacement is staged) and no removal began.
    pub launchable: bool,
    pub signing: Option<SigningOutcome>,
    pub registration: Option<RegistrationOutcome>,
}

impl EntryStatus {
    /// A receipt exists for the entry.
    pub fn known(&self) -> bool {
        !matches!(self.state, EntryState::NotInstalled)
    }

    /// The entry is on disk where the receipt says, and is ours.
    pub fn present(&self) -> bool {
        matches!(self.state, EntryState::Installed { .. })
    }
}

/// What [`EntryManager::recover`] did.
#[derive(Debug, Default)]
pub struct RecoveryReport {
    /// Interrupted creates undone (`Prepare`, or a `Staged` build that was
    /// gone).
    pub rolled_back: Vec<EntryId>,
    /// Interrupted creates and removals finished.
    pub rolled_forward: Vec<EntryId>,
    /// Receipts this build cannot read, by file name.
    pub unreadable: Vec<(String, String)>,
    /// Working folders no receipt referenced any more.
    pub orphans_removed: Vec<PathBuf>,
    /// Receipt temporaries a crash left mid-write.
    pub temporaries_removed: Vec<PathBuf>,
    /// Entries whose recovery failed; they keep their stage and are retried
    /// on the next run or the next operation on them.
    pub failed: Vec<(EntryId, EntryError)>,
    /// The managed root could not be inspected for orphans.
    pub root_error: Option<EntryError>,
}

#[derive(Debug, Default)]
pub struct PurgeReport {
    pub removed: Vec<(EntryId, RemoveReport)>,
    pub failed: Vec<(EntryId, EntryError)>,
    /// Receipts that could not be read, so their account is unknown.
    pub unreadable: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Recovered {
    Nothing,
    RolledBack,
    RolledForward,
}

/// Where a test may simulate a crash, right after the named step: the
/// operation returns at once and leaves the disk and the receipt exactly as
/// they are.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Failpoint {
    /// The `Prepare` receipt is written; nothing is built.
    Prepare,
    /// The build is complete in staging; the receipt still says `Prepare`.
    Build,
    /// The `Staged` receipt is written.
    Staged,
    /// The build is published; the receipt still says `Staged`.
    Publish,
    /// The `Removing` receipt is written; nothing is deleted.
    Removing,
}

pub struct EntryManager {
    root: ManagedRoot,
    receipts: ReceiptStore,
    writer: Box<dyn EntryWriter>,
    lock: Mutex<()>,
    #[cfg(test)]
    failpoint: Mutex<Option<Failpoint>>,
    #[cfg(test)]
    exchange_unsupported: std::sync::atomic::AtomicBool,
}

impl EntryManager {
    pub fn new(config: EntryManagerConfig, writer: Box<dyn EntryWriter>) -> Self {
        let extension = writer.kind().extension();
        Self {
            root: config.root,
            receipts: ReceiptStore::new(config.receipts_dir, extension),
            writer,
            lock: Mutex::new(()),
            #[cfg(test)]
            failpoint: Mutex::new(None),
            #[cfg(test)]
            exchange_unsupported: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// The manager this build uses on the current platform, with the OS
    /// root, writer, signer and registrar. `Unsupported` off macOS.
    pub fn system(receipts_dir: impl Into<PathBuf>) -> Result<Self> {
        let platform = HostPlatform::current();
        let writer = writer::system_writer(platform)?;
        let root = writer::system_root(platform)?;
        Ok(Self::new(
            EntryManagerConfig {
                root,
                receipts_dir: receipts_dir.into(),
            },
            writer,
        ))
    }

    pub fn root(&self) -> &ManagedRoot {
        &self.root
    }

    fn extension(&self) -> &'static str {
        self.writer.kind().extension()
    }

    fn crash_point(&self, point: Failpoint) -> Result<()> {
        #[cfg(test)]
        if *self.failpoint.lock() == Some(point) {
            return Err(EntryError::io(
                "simulated crash",
                PathBuf::new(),
                io::Error::other(format!("{point:?}")),
            ));
        }
        #[cfg(not(test))]
        let _ = point;
        Ok(())
    }

    fn check_writer(&self, receipt: &Receipt) -> Result<()> {
        let expected = self.writer.kind().as_str();
        if receipt.writer == expected {
            Ok(())
        } else {
            Err(EntryError::WriterMismatch {
                expected: expected.to_owned(),
                found: receipt.writer.clone(),
            })
        }
    }

    /// The generation of the build at `path` when its marker proves it is
    /// this entry's. A link or a mangled bundle is simply not ours.
    fn owned_generation(&self, path: &Path, receipt: &Receipt) -> Result<Option<u64>> {
        if matches!(fsops::node(path)?, Node::Missing | Node::Symlink) {
            return Ok(None);
        }
        match self.writer.read_marker(path) {
            Ok(Some(marker)) if marker.is_owned_by(&receipt.entry_id, &receipt.owner_token) => {
                Ok(Some(marker.generation))
            }
            Ok(_) | Err(EntryError::UnsafePath { .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    // ----- create / replace ---------------------------------------------

    /// Create the entry, or replace it with a new build (rename, icon change,
    /// repair). A request at the generation of the last completed operation
    /// is a retry and leaves an intact entry untouched.
    pub fn install(&self, request: &InstallRequest) -> Result<InstallReport> {
        let display_name = naming::clean_display_name(&request.display_name)?;
        let stem = naming::safe_stem(&request.display_name)?;
        let spec = EntrySpec {
            display_name: &display_name,
            bundle_id: &request.bundle_id,
            icon_png: &request.icon_png,
            launcher: &request.launcher,
            extra_info: &request.extra_info,
            generation: request.generation,
        };
        self.writer.validate(&spec)?;
        let _guard = self.lock.lock();

        let mut existing = self.receipts.load(&request.entry_id)?;
        if let Some(receipt) = &existing {
            self.check_install_allowed(receipt, request)?;
            if matches!(
                receipt.stage,
                Stage::Prepare | Stage::Staged | Stage::Removing
            ) {
                // Finish or undo what a crash interrupted before starting anew.
                self.recover_entry(receipt.clone())?;
                existing = self.receipts.load(&request.entry_id)?;
                if let Some(receipt) = &existing {
                    self.check_install_allowed(receipt, request)?;
                }
            }
        }
        if let Some(report) = self.unchanged(existing.as_ref(), request.generation)? {
            return Ok(report);
        }
        self.check_bundle_id_free(&request.entry_id, &request.bundle_id)?;

        let root = self.root.ensure()?;
        let owner_token = existing
            .as_ref()
            .map(|receipt| receipt.owner_token.clone())
            .unwrap_or_else(OwnerToken::generate);
        let target = self.choose_name(&root, &stem, &request.entry_id, &owner_token)?;
        let staging = naming::staging_name(&request.entry_id, request.generation, self.extension());
        let staging_path = root::child(&root, &staging)?;
        // An earlier attempt at this generation may have left its staging
        // folder; the name is reserved for this entry, so it is never a
        // user's file.
        fsops::remove_node(&staging_path)?;

        let mut receipt = Receipt {
            entry_id: request.entry_id.clone(),
            local_account_id: request.local_account_id.clone(),
            writer: self.writer.kind().as_str().to_owned(),
            bundle_id: existing
                .as_ref()
                .and_then(|receipt| receipt.bundle_id.clone()),
            owner_token: owner_token.clone(),
            generation: request.generation,
            stage: Stage::Prepare,
            path: existing.as_ref().and_then(|receipt| receipt.path.clone()),
            pending: Some(Pending {
                staging,
                target,
                bundle_id: request.bundle_id.clone(),
            }),
            signing: existing
                .as_ref()
                .and_then(|receipt| receipt.signing.clone()),
            registration: existing
                .as_ref()
                .and_then(|receipt| receipt.registration.clone()),
            updated_at_ms: 0,
        };
        self.receipts.save(&receipt)?;
        self.crash_point(Failpoint::Prepare)?;

        let marker = OwnerMarker {
            entry_id: request.entry_id.clone(),
            owner_token,
            generation: request.generation,
        };
        let staged = match self.writer.stage(&spec, &marker, &staging_path) {
            Ok(staged) => staged,
            Err(error) => {
                self.roll_back_logged(&root, receipt);
                return Err(error);
            }
        };
        self.crash_point(Failpoint::Build)?;

        receipt.stage = Stage::Staged;
        if staged.signing.is_some() {
            receipt.signing = staged.signing;
        }
        self.receipts.save(&receipt)?;
        self.crash_point(Failpoint::Staged)?;

        if let Err(error) = self.publish(&root, &receipt) {
            self.roll_back_logged(&root, receipt);
            return Err(error);
        }
        self.crash_point(Failpoint::Publish)?;
        self.finish(&root, receipt)
    }

    fn check_install_allowed(&self, receipt: &Receipt, request: &InstallRequest) -> Result<()> {
        self.check_writer(receipt)?;
        if receipt.stage == Stage::Removed {
            return Err(EntryError::Tombstoned(receipt.entry_id.to_string()));
        }
        if receipt.local_account_id != request.local_account_id {
            return Err(EntryError::AccountMismatch(receipt.entry_id.to_string()));
        }
        if request.generation < receipt.generation {
            return Err(EntryError::StaleGeneration {
                requested: request.generation,
                high_water: receipt.generation,
            });
        }
        Ok(())
    }

    /// A retry of the operation already completed at this generation, with
    /// the entry intact, changes nothing.
    fn unchanged(
        &self,
        existing: Option<&Receipt>,
        generation: u64,
    ) -> Result<Option<InstallReport>> {
        let Some(receipt) = existing else {
            return Ok(None);
        };
        let (Stage::Installed, Some(name)) = (receipt.stage, receipt.path.as_ref()) else {
            return Ok(None);
        };
        if receipt.generation != generation {
            return Ok(None);
        }
        let Some(root) = self.root.existing()? else {
            return Ok(None);
        };
        let path = root::child(&root, name)?;
        if self.owned_generation(&path, receipt)? != Some(generation) {
            return Ok(None);
        }
        Ok(Some(InstallReport {
            path,
            name: name.clone(),
            generation,
            unchanged: true,
            signing: receipt.signing.clone(),
            registration: receipt.registration.clone(),
        }))
    }

    fn check_bundle_id_free(&self, entry: &EntryId, bundle_id: &BundleId) -> Result<()> {
        for listed in self.receipts.list()? {
            if let ListedReceipt::Readable(other) = listed {
                if &other.entry_id != entry && other.holds_bundle_id(bundle_id) {
                    return Err(EntryError::BundleIdInUse(other.entry_id.to_string()));
                }
            }
        }
        Ok(())
    }

    /// The first candidate name that is free or already this entry's (its
    /// current name, or a case variant of it on a case-insensitive volume).
    /// Anything else, a user's file or a symlink, makes the name taken; it is
    /// never replaced.
    fn choose_name(
        &self,
        root: &Path,
        stem: &str,
        entry: &EntryId,
        owner_token: &OwnerToken,
    ) -> Result<String> {
        for candidate in naming::candidate_names(stem, entry, self.extension()) {
            let path = root::child(root, &candidate)?;
            match fsops::node(&path)? {
                Node::Missing => return Ok(candidate),
                Node::Symlink => continue,
                _ => match self.writer.read_marker(&path) {
                    Ok(Some(marker)) if marker.is_owned_by(entry, owner_token) => {
                        return Ok(candidate)
                    }
                    Ok(_) | Err(EntryError::UnsafePath { .. }) => continue,
                    Err(error) => return Err(error),
                },
            }
        }
        Err(EntryError::NameUnavailable)
    }

    /// Move the staged build to the target. A free target takes a
    /// no-replace rename; this entry's previous build is exchanged with the
    /// staged one atomically, so the entry never disappears. Volumes without
    /// an atomic exchange fall back to two renames through a retired name.
    fn publish(&self, root: &Path, receipt: &Receipt) -> Result<()> {
        let pending = pending_of(receipt)?;
        let staging = root::child(root, &pending.staging)?;
        let target = root::child(root, &pending.target)?;
        let target_node = fsops::node(&target)?;
        let target_generation = self.owned_generation(&target, receipt)?;
        match (target_node, target_generation) {
            (Node::Missing, _) => fsops::rename_noreplace(&staging, &target).map_err(|error| {
                if error.kind() == io::ErrorKind::AlreadyExists {
                    EntryError::NameUnavailable
                } else {
                    EntryError::io("publish", &target, error)
                }
            })?,
            (_, Some(generation)) if generation == receipt.generation => {}
            (_, Some(generation)) if generation < receipt.generation => {
                self.replace_previous(root, receipt, &staging, &target)?
            }
            _ => return Err(EntryError::NameUnavailable),
        }
        if let Err(error) = fsops::sync_dir(root) {
            // The rename itself is atomic; only its durability is unconfirmed.
            log::warn!(
                "desktop entries: could not sync {}: {error}",
                root.display()
            );
        }
        Ok(())
    }

    fn exchange(&self, a: &Path, b: &Path) -> io::Result<()> {
        #[cfg(test)]
        if self
            .exchange_unsupported
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err(io::Error::from(io::ErrorKind::Unsupported));
        }
        fsops::exchange(a, b)
    }

    fn replace_previous(
        &self,
        root: &Path,
        receipt: &Receipt,
        staging: &Path,
        target: &Path,
    ) -> Result<()> {
        match self.exchange(staging, target) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::Unsupported => {}
            Err(error) => return Err(EntryError::io("exchange", target, error)),
        }
        let retired = root::child(
            root,
            &naming::retired_name(&receipt.entry_id, receipt.generation, self.extension()),
        )?;
        fsops::remove_node(&retired)?;
        fsops::rename_noreplace(target, &retired)
            .map_err(|error| EntryError::io("retire", target, error))?;
        if let Err(error) = fsops::rename_noreplace(staging, target) {
            // Put the previous build back so the entry keeps working.
            if let Err(restore) = fsops::rename_noreplace(&retired, target) {
                log::error!(
                    "desktop entries: could not restore {} after a failed publish: {restore}",
                    target.display()
                );
            }
            return Err(EntryError::io("publish", target, error));
        }
        Ok(())
    }

    /// After the publish: delete the replaced build and the working
    /// leftovers, register, record `Installed`. A failure leaves the receipt
    /// at `Staged`, so recovery retries the cleanup instead of forgetting a
    /// second copy of the entry.
    fn finish(&self, root: &Path, mut receipt: Receipt) -> Result<InstallReport> {
        let pending = pending_of(&receipt)?.clone();
        let target = root::child(root, &pending.target)?;
        let generation = receipt.generation;
        let mut superseded = vec![
            pending.staging.clone(),
            naming::retired_name(&receipt.entry_id, generation, self.extension()),
        ];
        if let Some(previous) = &receipt.path {
            if previous != &pending.target {
                superseded.push(previous.clone());
            }
        }
        for name in superseded {
            let path = root::child(root, &name)?;
            // Never delete the build just published: on a case-insensitive
            // volume the previous name can resolve to the new entry.
            match self.owned_generation(&path, &receipt)? {
                Some(built) if built < generation => fsops::remove_node(&path)?,
                Some(_) => {}
                None if name.starts_with('.') => fsops::remove_node(&path)?,
                None => {}
            }
        }
        receipt.registration = self.writer.register(&target, &pending.bundle_id);
        receipt.stage = Stage::Installed;
        receipt.path = Some(pending.target.clone());
        receipt.bundle_id = Some(pending.bundle_id);
        receipt.pending = None;
        self.receipts.save(&receipt)?;
        Ok(InstallReport {
            path: target,
            name: pending.target,
            generation,
            unchanged: false,
            signing: receipt.signing,
            registration: receipt.registration,
        })
    }

    /// Undo a create that did not publish: delete the staging folder, put a
    /// retired previous build back, and record the prior state at the new
    /// high-water mark.
    fn roll_back(&self, root: Option<&Path>, mut receipt: Receipt) -> Result<()> {
        let pending = pending_of(&receipt)?.clone();
        if let Some(root) = root {
            fsops::remove_node(&root::child(root, &pending.staging)?)?;
            let retired = root::child(
                root,
                &naming::retired_name(&receipt.entry_id, receipt.generation, self.extension()),
            )?;
            let target = root::child(root, &pending.target)?;
            if fsops::node(&retired)? != Node::Missing && fsops::node(&target)? == Node::Missing {
                fsops::rename_noreplace(&retired, &target)
                    .map_err(|error| EntryError::io("restore", &target, error))?;
            }
        }
        receipt.pending = None;
        receipt.stage = if receipt.path.is_some() {
            Stage::Installed
        } else {
            Stage::Absent
        };
        self.receipts.save(&receipt)
    }

    fn roll_back_logged(&self, root: &Path, receipt: Receipt) {
        let entry = receipt.entry_id.clone();
        if let Err(error) = self.roll_back(Some(root), receipt) {
            // The receipt still says Prepare or Staged; recovery retries.
            log::error!("desktop entries: rolling back {entry} failed: {error}");
        }
    }

    // ----- remove --------------------------------------------------------

    /// Remove the entry and leave a tombstone. Idempotent; a removal for an
    /// id with no receipt still writes the tombstone, so a create that
    /// arrives late is refused.
    pub fn remove(&self, request: &RemoveRequest) -> Result<RemoveReport> {
        let _guard = self.lock.lock();
        self.remove_locked(request)
    }

    fn remove_locked(&self, request: &RemoveRequest) -> Result<RemoveReport> {
        let existing = match self.receipts.load(&request.entry_id) {
            Ok(existing) => existing,
            Err(EntryError::ReceiptUnreadable { name, detail }) => {
                log::warn!("desktop entries: replacing unreadable receipt {name} ({detail}) with a tombstone");
                self.receipts.save(&self.tombstone_for(request))?;
                return Ok(RemoveReport {
                    receipt_was_unreadable: true,
                    ..RemoveReport::default()
                });
            }
            Err(error) => return Err(error),
        };
        let Some(mut receipt) = existing else {
            self.receipts.save(&self.tombstone_for(request))?;
            return Ok(RemoveReport::default());
        };
        self.check_writer(&receipt)?;
        if receipt.local_account_id != request.local_account_id {
            return Err(EntryError::AccountMismatch(receipt.entry_id.to_string()));
        }
        if request.generation < receipt.generation {
            return Err(EntryError::StaleGeneration {
                requested: request.generation,
                high_water: receipt.generation,
            });
        }
        if receipt.stage == Stage::Removed {
            if request.generation > receipt.generation {
                receipt.generation = request.generation;
                self.receipts.save(&receipt)?;
            }
            return Ok(RemoveReport {
                already_removed: true,
                ..RemoveReport::default()
            });
        }
        // Unlaunchable first, on disk, before anything is deleted.
        receipt.stage = Stage::Removing;
        receipt.generation = request.generation;
        self.receipts.save(&receipt)?;
        self.crash_point(Failpoint::Removing)?;
        let report = self.remove_from_disk(&receipt)?;
        self.save_tombstone(receipt)?;
        Ok(report)
    }

    fn tombstone_for(&self, request: &RemoveRequest) -> Receipt {
        Receipt {
            entry_id: request.entry_id.clone(),
            local_account_id: request.local_account_id.clone(),
            writer: self.writer.kind().as_str().to_owned(),
            bundle_id: None,
            owner_token: OwnerToken::generate(),
            generation: request.generation,
            stage: Stage::Removed,
            path: None,
            pending: None,
            signing: None,
            registration: None,
            updated_at_ms: 0,
        }
    }

    fn save_tombstone(&self, mut receipt: Receipt) -> Result<()> {
        receipt.stage = Stage::Removed;
        receipt.path = None;
        receipt.pending = None;
        self.receipts.save(&receipt)
    }

    /// Delete what is provably this entry's: the build at the recorded path
    /// and at a pending target when its marker matches, and every working
    /// folder named for this entry.
    fn remove_from_disk(&self, receipt: &Receipt) -> Result<RemoveReport> {
        let mut report = RemoveReport::default();
        let Some(root) = self.root.existing()? else {
            return Ok(report);
        };
        let mut names: Vec<String> = receipt.path.iter().cloned().collect();
        if let Some(pending) = &receipt.pending {
            if !names.contains(&pending.target) {
                names.push(pending.target.clone());
            }
        }
        for name in names {
            let path = root::child(&root, &name)?;
            if fsops::node(&path)? == Node::Missing {
                continue;
            }
            if self.owned_generation(&path, receipt)?.is_some() {
                fsops::remove_node(&path)?;
                report.removed.push(path);
            } else if receipt.path.as_deref() == Some(name.as_str()) {
                report.left_in_place = Some(path);
            }
        }
        for name in self.working_names(&root, &receipt.entry_id)? {
            let path = root::child(&root, &name)?;
            fsops::remove_node(&path)?;
            report.removed.push(path);
        }
        if let Err(error) = fsops::sync_dir(&root) {
            log::warn!(
                "desktop entries: could not sync {}: {error}",
                root.display()
            );
        }
        Ok(report)
    }

    /// Staging and retired folders in the root that belong to `entry`.
    fn working_names(&self, root: &Path, entry: &EntryId) -> Result<Vec<String>> {
        Ok(self
            .all_working_names(root)?
            .into_iter()
            .filter(|(_, id, _)| id == entry)
            .map(|(name, _, _)| name)
            .collect())
    }

    fn all_working_names(&self, root: &Path) -> Result<Vec<(String, EntryId, u64)>> {
        let mut names = Vec::new();
        let entries = fs::read_dir(root).map_err(|error| EntryError::io("list", root, error))?;
        for entry in entries {
            let entry = entry.map_err(|error| EntryError::io("list", root, error))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some((id, generation)) = naming::parse_working_name(&name, self.extension()) {
                names.push((name, id, generation));
            }
        }
        names.sort();
        Ok(names)
    }

    /// Remove every entry whose receipt names `account`, for a deleted or
    /// reset account. Each removal uses the next generation of its entry.
    pub fn purge_account(&self, account: &AccountId) -> Result<PurgeReport> {
        let _guard = self.lock.lock();
        let mut report = PurgeReport::default();
        for listed in self.receipts.list()? {
            match listed {
                ListedReceipt::Readable(receipt) => {
                    if &receipt.local_account_id != account || receipt.stage == Stage::Removed {
                        continue;
                    }
                    let request = RemoveRequest {
                        entry_id: receipt.entry_id.clone(),
                        local_account_id: account.clone(),
                        generation: receipt.generation.saturating_add(1),
                    };
                    match self.remove_locked(&request) {
                        Ok(removed) => report.removed.push((receipt.entry_id, removed)),
                        Err(error) => report.failed.push((receipt.entry_id, error)),
                    }
                }
                ListedReceipt::Unreadable { name, .. } => report.unreadable.push(name),
            }
        }
        Ok(report)
    }

    // ----- status and recovery -------------------------------------------

    pub fn status(&self, entry: &EntryId) -> Result<EntryStatus> {
        let _guard = self.lock.lock();
        let receipt = match self.receipts.load(entry) {
            Ok(Some(receipt)) => receipt,
            Ok(None) => return Ok(blank_status(entry, EntryState::NotInstalled)),
            Err(EntryError::ReceiptUnreadable { detail, .. }) => {
                return Ok(blank_status(entry, EntryState::Unreadable { detail }))
            }
            Err(error) => return Err(error),
        };
        let state = match receipt.stage {
            Stage::Absent => EntryState::Absent,
            Stage::Removed => EntryState::Removed,
            Stage::Removing => EntryState::Removing,
            stage @ (Stage::Prepare | Stage::Staged) => EntryState::Pending { stage },
            Stage::Installed => self.installed_state(&receipt)?,
        };
        Ok(EntryStatus {
            entry_id: entry.clone(),
            state,
            launchable: receipt.launchable() && receipt.path.is_some(),
            local_account_id: Some(receipt.local_account_id),
            generation: Some(receipt.generation),
            signing: receipt.signing,
            registration: receipt.registration,
        })
    }

    fn installed_state(&self, receipt: &Receipt) -> Result<EntryState> {
        let name = receipt.path.as_deref().unwrap_or_default();
        let root = match self.root.existing() {
            Ok(Some(root)) => root,
            Ok(None) => {
                return Ok(EntryState::Missing {
                    path: self.root.path().join(name),
                })
            }
            // Someone replaced the managed folder: whatever is there is not
            // ours any more.
            Err(EntryError::RootNotOwned(path)) => {
                return Ok(EntryState::Foreign {
                    path: path.join(name),
                })
            }
            Err(error) => return Err(error),
        };
        let path = root::child(&root, name)?;
        Ok(if self.owned_generation(&path, receipt)?.is_some() {
            EntryState::Installed { path }
        } else if fsops::node(&path)? == Node::Missing {
            EntryState::Missing { path }
        } else {
            EntryState::Foreign { path }
        })
    }

    /// Every receipt, readable or not, for diagnostics and reconciliation.
    pub fn receipts(&self) -> Result<Vec<ListedReceipt>> {
        let _guard = self.lock.lock();
        self.receipts.list()
    }

    /// Run at startup, before the first operation: finish or undo every
    /// operation a crash interrupted, then sweep working folders and receipt
    /// temporaries nothing references.
    pub fn recover(&self) -> Result<RecoveryReport> {
        let _guard = self.lock.lock();
        let mut report = RecoveryReport {
            temporaries_removed: self.receipts.clean_temporaries()?,
            ..RecoveryReport::default()
        };
        for listed in self.receipts.list()? {
            match listed {
                ListedReceipt::Unreadable { name, detail } => {
                    report.unreadable.push((name, detail))
                }
                ListedReceipt::Readable(receipt) => {
                    let entry = receipt.entry_id.clone();
                    match self
                        .check_writer(&receipt)
                        .and_then(|()| self.recover_entry(*receipt))
                    {
                        Ok(Recovered::Nothing) => {}
                        Ok(Recovered::RolledBack) => report.rolled_back.push(entry),
                        Ok(Recovered::RolledForward) => report.rolled_forward.push(entry),
                        Err(error) => report.failed.push((entry, error)),
                    }
                }
            }
        }
        match self.root.existing() {
            Ok(Some(root)) => match self.sweep_orphans(&root) {
                Ok(removed) => report.orphans_removed = removed,
                Err(error) => report.root_error = Some(error),
            },
            Ok(None) => {}
            Err(error) => report.root_error = Some(error),
        }
        Ok(report)
    }

    fn recover_entry(&self, receipt: Receipt) -> Result<Recovered> {
        match receipt.stage {
            Stage::Prepare | Stage::Staged => self.recover_create(receipt),
            Stage::Removing => {
                self.remove_from_disk(&receipt)?;
                self.save_tombstone(receipt)?;
                Ok(Recovered::RolledForward)
            }
            Stage::Installed | Stage::Absent | Stage::Removed => Ok(Recovered::Nothing),
        }
    }

    fn recover_create(&self, receipt: Receipt) -> Result<Recovered> {
        let Some(root) = self.root.existing()? else {
            // No root means nothing was ever written for this operation.
            self.roll_back(None, receipt)?;
            return Ok(Recovered::RolledBack);
        };
        let pending = pending_of(&receipt)?.clone();
        let target = root::child(&root, &pending.target)?;
        if self.owned_generation(&target, &receipt)? == Some(receipt.generation) {
            // Published before the crash; only the bookkeeping is left.
            self.finish(&root, receipt)?;
            return Ok(Recovered::RolledForward);
        }
        let staging = root::child(&root, &pending.staging)?;
        if receipt.stage == Stage::Staged
            && self.owned_generation(&staging, &receipt)? == Some(receipt.generation)
        {
            match self.publish(&root, &receipt) {
                Ok(()) => {
                    self.finish(&root, receipt)?;
                    return Ok(Recovered::RolledForward);
                }
                Err(error) => {
                    log::warn!(
                        "desktop entries: could not publish {} during recovery, rolling back: {error}",
                        receipt.entry_id
                    );
                }
            }
        }
        self.roll_back(Some(&root), receipt)?;
        Ok(Recovered::RolledBack)
    }

    /// Delete working folders no pending receipt still needs.
    fn sweep_orphans(&self, root: &Path) -> Result<Vec<PathBuf>> {
        let mut removed = Vec::new();
        for (name, entry, generation) in self.all_working_names(root)? {
            let needed = match self.receipts.load(&entry) {
                Ok(Some(receipt)) => {
                    matches!(receipt.stage, Stage::Prepare | Stage::Staged)
                        && receipt.generation == generation
                }
                Ok(None) => false,
                // Keep what an unreadable receipt might still describe.
                Err(EntryError::ReceiptUnreadable { .. }) => true,
                Err(error) => return Err(error),
            };
            if !needed {
                let path = root::child(root, &name)?;
                fsops::remove_node(&path)?;
                removed.push(path);
            }
        }
        Ok(removed)
    }
}

fn pending_of(receipt: &Receipt) -> Result<&Pending> {
    receipt
        .pending
        .as_ref()
        .ok_or_else(|| EntryError::ReceiptUnreadable {
            name: receipt.entry_id.to_string(),
            detail: "an operation stage without pending work".into(),
        })
}

fn blank_status(entry: &EntryId, state: EntryState) -> EntryStatus {
    EntryStatus {
        entry_id: entry.clone(),
        state,
        local_account_id: None,
        generation: None,
        launchable: false,
        signing: None,
        registration: None,
    }
}

// The manager's scenarios (crash at every stage, collisions, purge) need
// more fixture code than the manager itself; they live beside it.
#[cfg(test)]
#[path = "manager_tests.rs"]
mod tests;
