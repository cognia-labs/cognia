//! Scenarios for `EntryManager`, against a temp managed root, a temp receipts
//! folder, a fake signer and a fake registrar. Crashes are simulated two
//! ways: a failpoint makes the real operation return at a stage boundary
//! without cleanup, and some tests write the intermediate state by hand.

use std::sync::atomic::Ordering;

use super::*;
use crate::icns::tests::tile_png;
use crate::macos_bundle::tests::{fake_launcher, FakeRegistrar, FakeSigner};
use crate::macos_bundle::{MacAppBundleWriter, MARKER_FILE_NAME};
use crate::root::ROOT_MARKER_NAME;

const A: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const B: &str = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
const C: &str = "2c5f39cb-3fb2-42e3-994f-1127e4ddb538";

struct Fixture {
    dir: tempfile::TempDir,
    signer: FakeSigner,
    registrar: FakeRegistrar,
    launcher: PathBuf,
    png: Vec<u8>,
    manager: EntryManager,
}

impl Fixture {
    fn new() -> Self {
        Self::with_failing_signer(false)
    }

    fn with_failing_signer(fail: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let launcher = fake_launcher(dir.path());
        let signer = FakeSigner {
            fail,
            calls: Default::default(),
        };
        let registrar = FakeRegistrar::default();
        let manager = manager_in(dir.path(), &signer, &registrar);
        Self {
            png: tile_png(64, 64),
            dir,
            signer,
            registrar,
            launcher,
            manager,
        }
    }

    /// A new manager over the same folders: what the next launch sees.
    fn restart(&mut self) {
        self.manager = manager_in(self.dir.path(), &self.signer, &self.registrar);
    }

    fn root(&self) -> PathBuf {
        fs::canonicalize(self.dir.path())
            .unwrap()
            .join("home/Applications/Cognia Apps")
    }

    fn receipts_dir(&self) -> PathBuf {
        self.dir.path().join("app-data/desktop-entries")
    }

    fn request_for(&self, id: &str, account: &str, name: &str, generation: u64) -> InstallRequest {
        InstallRequest {
            entry_id: EntryId::parse(id).unwrap(),
            local_account_id: AccountId::parse(account).unwrap(),
            display_name: name.into(),
            bundle_id: BundleId::parse(&format!("com.example.app{}", &id[..8])).unwrap(),
            icon_png: self.png.clone(),
            launcher: self.launcher.clone(),
            extra_info: BTreeMap::from([(
                "CogniaArtifactAppInstallId".to_string(),
                id.to_string(),
            )]),
            generation,
        }
    }

    fn request(&self, id: &str, name: &str, generation: u64) -> InstallRequest {
        self.request_for(id, "acct_one", name, generation)
    }

    fn install(&self, id: &str, name: &str, generation: u64) -> Result<InstallReport> {
        self.manager.install(&self.request(id, name, generation))
    }

    fn remove(&self, id: &str, generation: u64) -> Result<RemoveReport> {
        self.remove_for(id, "acct_one", generation)
    }

    fn remove_for(&self, id: &str, account: &str, generation: u64) -> Result<RemoveReport> {
        self.manager.remove(&RemoveRequest {
            entry_id: EntryId::parse(id).unwrap(),
            local_account_id: AccountId::parse(account).unwrap(),
            generation,
        })
    }

    fn receipt(&self, id: &str) -> Receipt {
        self.manager
            .receipts
            .load(&EntryId::parse(id).unwrap())
            .unwrap()
            .unwrap()
    }

    fn status(&self, id: &str) -> EntryStatus {
        self.manager.status(&EntryId::parse(id).unwrap()).unwrap()
    }

    fn root_names(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.root())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    /// The generation in the marker of the bundle at `name`, if it has one.
    fn marker_generation(&self, name: &str) -> Option<u64> {
        let path = self
            .root()
            .join(name)
            .join("Contents/Resources")
            .join(MARKER_FILE_NAME);
        let marker: OwnerMarker = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
        Some(marker.generation)
    }

    fn arm(&self, point: Failpoint) {
        *self.manager.failpoint.lock() = Some(point);
    }

    fn disarm(&self) {
        *self.manager.failpoint.lock() = None;
    }
}

fn manager_in(dir: &Path, signer: &FakeSigner, registrar: &FakeRegistrar) -> EntryManager {
    EntryManager::new(
        EntryManagerConfig {
            root: ManagedRoot::new(dir.join("home/Applications/Cognia Apps")).unwrap(),
            receipts_dir: dir.join("app-data/desktop-entries"),
        },
        Box::new(MacAppBundleWriter::new(
            Box::new(signer.clone()),
            Box::new(registrar.clone()),
        )),
    )
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|name| name.to_string()).collect()
}

fn entry(id: &str) -> EntryId {
    EntryId::parse(id).unwrap()
}

/// A bundle-shaped folder that claims entry `A` with a token of its own.
fn plant_foreign_bundle(path: &Path) {
    fs::create_dir_all(path.join("Contents/Resources")).unwrap();
    let marker = OwnerMarker {
        entry_id: entry(A),
        owner_token: OwnerToken::generate(),
        generation: 99,
    };
    fs::write(
        path.join("Contents/Resources").join(MARKER_FILE_NAME),
        serde_json::to_vec(&marker).unwrap(),
    )
    .unwrap();
}

#[test]
fn the_manager_can_live_in_shared_host_state() {
    // P4 keeps one manager in Tauri state and calls it from command threads.
    fn shared<T: Send + Sync>() {}
    shared::<EntryManager>();
}

#[test]
fn install_publishes_a_signed_registered_entry() {
    let fixture = Fixture::new();
    let report = fixture.install(A, "Todo", 1).unwrap();
    assert_eq!(report.name, "Todo.app");
    assert_eq!(report.path, fixture.root().join("Todo.app"));
    assert!(!report.unchanged);
    assert_eq!(report.signing, Some(SigningOutcome::Signed));
    assert_eq!(report.registration, Some(RegistrationOutcome::Confirmed));
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME, "Todo.app"]));

    let receipt = fixture.receipt(A);
    assert_eq!(receipt.stage, Stage::Installed);
    assert_eq!(receipt.path.as_deref(), Some("Todo.app"));
    assert_eq!(receipt.generation, 1);
    assert_eq!(receipt.pending, None);
    assert_eq!(
        receipt.bundle_id.as_ref().unwrap().as_str(),
        "com.example.app0f8fad5b"
    );
    assert_eq!(fixture.marker_generation("Todo.app"), Some(1));

    let status = fixture.status(A);
    assert_eq!(
        status.state,
        EntryState::Installed {
            path: report.path.clone()
        }
    );
    assert!(status.known() && status.present() && status.launchable);
    assert_eq!(fixture.signer.calls.load(Ordering::SeqCst), 1);
    assert_eq!(fixture.registrar.calls.load(Ordering::SeqCst), 1);

    let plist = plist::Value::from_file(report.path.join("Contents/Info.plist")).unwrap();
    assert_eq!(
        plist
            .as_dictionary()
            .unwrap()
            .get("CogniaArtifactAppInstallId")
            .and_then(plist::Value::as_string),
        Some(A)
    );
}

#[test]
fn a_retry_at_the_same_generation_changes_nothing_unless_the_entry_is_gone() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    let again = fixture.install(A, "Todo", 1).unwrap();
    assert!(again.unchanged);
    assert_eq!(fixture.signer.calls.load(Ordering::SeqCst), 1);

    // The user deleted the bundle: the same request repairs it.
    fs::remove_dir_all(fixture.root().join("Todo.app")).unwrap();
    assert!(matches!(
        fixture.status(A).state,
        EntryState::Missing { .. }
    ));
    let repaired = fixture.install(A, "Todo", 1).unwrap();
    assert!(!repaired.unchanged);
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME, "Todo.app"]));
}

#[test]
fn a_rename_rebuilds_under_the_new_name_and_removes_the_old_one() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    let token = fixture.receipt(A).owner_token;
    let report = fixture.install(A, "Tasks", 2).unwrap();
    assert_eq!(report.name, "Tasks.app");
    assert_eq!(
        fixture.root_names(),
        names(&[ROOT_MARKER_NAME, "Tasks.app"])
    );
    let receipt = fixture.receipt(A);
    assert_eq!(receipt.path.as_deref(), Some("Tasks.app"));
    assert_eq!(receipt.generation, 2);
    assert_eq!(receipt.owner_token, token);
    assert_eq!(fixture.marker_generation("Tasks.app"), Some(2));
}

#[test]
fn an_icon_change_swaps_the_bundle_in_place() {
    for exchange_supported in [true, false] {
        let mut fixture = Fixture::new();
        fixture
            .manager
            .exchange_unsupported
            .store(!exchange_supported, Ordering::SeqCst);
        fixture.install(A, "Todo", 1).unwrap();
        let icon_path = fixture
            .root()
            .join("Todo.app/Contents/Resources/AppIcon.icns");
        let before = fs::read(&icon_path).unwrap();
        fixture.png = tile_png(128, 128);
        fixture.install(A, "Todo", 2).unwrap();
        assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME, "Todo.app"]));
        assert_eq!(fixture.marker_generation("Todo.app"), Some(2));
        assert_ne!(fs::read(&icon_path).unwrap(), before);
        assert_eq!(fixture.signer.calls.load(Ordering::SeqCst), 2);
    }
}

#[test]
fn a_case_only_rename_on_a_case_insensitive_volume_keeps_one_entry() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    let probe = fixture.root().join("todo.app");
    if fsops::node(&probe).unwrap() == Node::Missing {
        // Case-sensitive volume: the two names are different entries anyway.
        return;
    }
    let report = fixture.install(A, "todo", 2).unwrap();
    assert_eq!(report.name, "todo.app");
    // The previous name resolves to the new build; it must not be deleted.
    assert_eq!(fixture.root_names().len(), 2);
    assert_eq!(fixture.marker_generation("todo.app"), Some(2));
    assert!(fixture.status(A).present());
}

#[test]
fn stale_generations_are_refused() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 5).unwrap();
    let error = fixture.install(A, "Todo", 4).unwrap_err();
    assert!(matches!(
        error,
        EntryError::StaleGeneration {
            requested: 4,
            high_water: 5
        }
    ));
    assert_eq!(
        fixture.remove(A, 4).unwrap_err().code(),
        "desktop_entries_stale_generation"
    );
    assert!(fixture.status(A).present());
}

#[test]
fn removal_leaves_a_tombstone_that_refuses_late_creates() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    let report = fixture.remove(A, 2).unwrap();
    assert_eq!(report.removed, vec![fixture.root().join("Todo.app")]);
    assert!(!report.already_removed);
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME]));
    let tombstone = fixture.receipt(A);
    assert_eq!((tombstone.stage, tombstone.generation), (Stage::Removed, 2));
    let status = fixture.status(A);
    assert_eq!(status.state, EntryState::Removed);
    assert!(!status.launchable && status.known());

    for generation in [1, 2, 3] {
        assert_eq!(
            fixture.install(A, "Todo", generation).unwrap_err().code(),
            "desktop_entries_tombstoned"
        );
    }
    assert!(fixture.remove(A, 2).unwrap().already_removed);
    assert!(fixture.remove(A, 5).unwrap().already_removed);
    assert_eq!(fixture.receipt(A).generation, 5);
    assert_eq!(
        fixture.remove(A, 4).unwrap_err().code(),
        "desktop_entries_stale_generation"
    );

    // A removal that overtakes the create still tombstones the id.
    assert_eq!(fixture.remove(B, 1).unwrap(), RemoveReport::default());
    assert_eq!(
        fixture.install(B, "Late", 1).unwrap_err().code(),
        "desktop_entries_tombstoned"
    );
}

#[test]
fn another_account_cannot_touch_an_entry() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    let theirs = fixture.request_for(A, "acct_two", "Todo", 2);
    assert_eq!(
        fixture.manager.install(&theirs).unwrap_err().code(),
        "desktop_entries_account_mismatch"
    );
    assert_eq!(
        fixture.remove_for(A, "acct_two", 2).unwrap_err().code(),
        "desktop_entries_account_mismatch"
    );
    assert!(fixture.status(A).present());
}

#[test]
fn a_bundle_id_belongs_to_one_live_entry() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    let mut clash = fixture.request(B, "Other", 1);
    clash.bundle_id = fixture.request(A, "Todo", 1).bundle_id;
    assert!(matches!(
        fixture.manager.install(&clash),
        Err(EntryError::BundleIdInUse(owner)) if owner == A
    ));
    fixture.remove(A, 2).unwrap();
    fixture.manager.install(&clash).unwrap();
}

#[test]
fn name_collisions_get_deterministic_suffixes_and_user_files_stay() {
    let fixture = Fixture::new();
    let root = fixture.manager.root.ensure().unwrap();
    fs::create_dir(root.join("Todo.app")).unwrap();
    fs::write(root.join("Todo.app/user.txt"), "mine").unwrap();

    assert_eq!(
        fixture.install(A, "Todo", 1).unwrap().name,
        "Todo (0f8fad5b).app"
    );
    fs::write(root.join("Todo (1b4e28ba).app"), "also mine").unwrap();
    assert_eq!(
        fixture.install(B, "Todo", 1).unwrap().name,
        "Todo (1b4e28ba2fa141d2883f0016d3cca427).app"
    );

    for candidate in naming::candidate_names("Todo", &entry(C), "app") {
        if fsops::node(&root.join(&candidate)).unwrap() == Node::Missing {
            fs::create_dir(root.join(candidate)).unwrap();
        }
    }
    assert_eq!(
        fixture.install(C, "Todo", 1).unwrap_err().code(),
        "desktop_entries_name_unavailable"
    );
    assert_eq!(fixture.manager.receipts.load(&entry(C)).unwrap(), None);
    assert_eq!(
        fs::read_to_string(root.join("Todo.app/user.txt")).unwrap(),
        "mine"
    );
    assert_eq!(
        fs::read_to_string(root.join("Todo (1b4e28ba).app")).unwrap(),
        "also mine"
    );
}

#[cfg(unix)]
#[test]
fn symlinks_in_the_root_are_never_followed_or_replaced() {
    let fixture = Fixture::new();
    let outside = tempfile::tempdir().unwrap();
    let root = fixture.manager.root.ensure().unwrap();
    std::os::unix::fs::symlink(outside.path(), root.join("Todo.app")).unwrap();
    assert_eq!(
        fixture.install(A, "Todo", 1).unwrap().name,
        "Todo (0f8fad5b).app"
    );
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);

    // A link planted at the next staging name is removed, not written through.
    let bait = outside.path().join("bait");
    fs::write(&bait, "keep").unwrap();
    std::os::unix::fs::symlink(&bait, root.join(naming::staging_name(&entry(A), 2, "app")))
        .unwrap();
    fixture.install(A, "Todo", 2).unwrap();
    assert_eq!(fs::read_to_string(&bait).unwrap(), "keep");
    assert!(fs::symlink_metadata(root.join("Todo.app"))
        .unwrap()
        .file_type()
        .is_symlink());

    // Removal leaves the user's link alone too.
    fixture.remove(A, 3).unwrap();
    assert!(fs::symlink_metadata(root.join("Todo.app")).is_ok());
    assert_eq!(fs::read_to_string(&bait).unwrap(), "keep");
}

#[test]
fn removal_only_deletes_a_bundle_whose_marker_matches_the_receipt() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    let path = fixture.root().join("Todo.app");
    fs::remove_dir_all(&path).unwrap();
    plant_foreign_bundle(&path);
    assert_eq!(
        fixture.status(A).state,
        EntryState::Foreign { path: path.clone() }
    );

    let report = fixture.remove(A, 2).unwrap();
    assert_eq!(report.left_in_place, Some(path.clone()));
    assert!(report.removed.is_empty());
    assert!(path
        .join("Contents/Resources")
        .join(MARKER_FILE_NAME)
        .is_file());
    assert_eq!(fixture.receipt(A).stage, Stage::Removed);
}

#[test]
fn purge_removes_every_entry_of_one_account() {
    let fixture = Fixture::new();
    fixture
        .manager
        .install(&fixture.request_for(A, "acct_one", "One", 1))
        .unwrap();
    fixture
        .manager
        .install(&fixture.request_for(B, "acct_one", "Two", 4))
        .unwrap();
    fixture
        .manager
        .install(&fixture.request_for(C, "acct_two", "Three", 1))
        .unwrap();

    let report = fixture
        .manager
        .purge_account(&AccountId::parse("acct_one").unwrap())
        .unwrap();
    let removed: Vec<_> = report
        .removed
        .iter()
        .map(|(id, _)| id.to_string())
        .collect();
    assert_eq!(removed, vec![A.to_string(), B.to_string()]);
    assert!(report.failed.is_empty() && report.unreadable.is_empty());
    assert_eq!(
        fixture.root_names(),
        names(&[ROOT_MARKER_NAME, "Three.app"])
    );
    assert_eq!(
        (fixture.receipt(A).stage, fixture.receipt(A).generation),
        (Stage::Removed, 2)
    );
    assert_eq!(
        (fixture.receipt(B).stage, fixture.receipt(B).generation),
        (Stage::Removed, 5)
    );
    assert_eq!(fixture.receipt(C).stage, Stage::Installed);

    let again = fixture
        .manager
        .purge_account(&AccountId::parse("acct_one").unwrap())
        .unwrap();
    assert!(again.removed.is_empty());
}

#[test]
fn a_failed_signature_is_recorded_and_the_entry_still_installs() {
    let fixture = Fixture::with_failing_signer(true);
    let report = fixture.install(A, "Todo", 1).unwrap();
    assert!(matches!(
        report.signing,
        Some(SigningOutcome::Failed { .. })
    ));
    assert!(matches!(
        fixture.receipt(A).signing,
        Some(SigningOutcome::Failed { .. })
    ));
    assert!(matches!(
        fixture.status(A).signing,
        Some(SigningOutcome::Failed { .. })
    ));
    assert!(fixture.status(A).present());
}

#[test]
fn a_crash_after_prepare_rolls_back_to_nothing() {
    let mut fixture = Fixture::new();
    fixture.arm(Failpoint::Prepare);
    assert!(fixture.install(A, "Todo", 1).is_err());
    assert_eq!(fixture.receipt(A).stage, Stage::Prepare);
    assert_eq!(
        fixture.status(A).state,
        EntryState::Pending {
            stage: Stage::Prepare
        }
    );
    assert!(!fixture.status(A).launchable);

    fixture.restart();
    let report = fixture.manager.recover().unwrap();
    assert_eq!(report.rolled_back, vec![entry(A)]);
    assert!(report.failed.is_empty());
    let receipt = fixture.receipt(A);
    assert_eq!((receipt.stage, receipt.generation), (Stage::Absent, 1));
    assert_eq!(fixture.status(A).state, EntryState::Absent);
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME]));
    // The caller retries at the same generation.
    fixture.install(A, "Todo", 1).unwrap();
    assert!(fixture.status(A).present());
}

#[test]
fn a_crash_with_a_complete_but_unrecorded_build_rolls_back() {
    let mut fixture = Fixture::new();
    fixture.arm(Failpoint::Build);
    assert!(fixture.install(A, "Todo", 1).is_err());
    let staging = naming::staging_name(&entry(A), 1, "app");
    assert_eq!(
        fixture.root_names(),
        names(&[ROOT_MARKER_NAME, staging.as_str()])
    );
    fixture.restart();
    assert_eq!(
        fixture.manager.recover().unwrap().rolled_back,
        vec![entry(A)]
    );
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME]));
    assert_eq!(fixture.receipt(A).stage, Stage::Absent);
}

#[test]
fn a_crash_after_staging_rolls_forward() {
    let mut fixture = Fixture::new();
    fixture.arm(Failpoint::Staged);
    assert!(fixture.install(A, "Todo", 1).is_err());
    assert_eq!(fixture.receipt(A).stage, Stage::Staged);
    fixture.restart();
    let report = fixture.manager.recover().unwrap();
    assert_eq!(report.rolled_forward, vec![entry(A)]);
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME, "Todo.app"]));
    assert_eq!(fixture.receipt(A).stage, Stage::Installed);
    assert_eq!(fixture.marker_generation("Todo.app"), Some(1));
    assert_eq!(fixture.registrar.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn a_crash_after_publishing_a_rename_finishes_and_removes_the_old_build() {
    let mut fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    fixture.arm(Failpoint::Publish);
    assert!(fixture.install(A, "Tasks", 2).is_err());
    assert_eq!(
        fixture.root_names(),
        names(&[ROOT_MARKER_NAME, "Tasks.app", "Todo.app"])
    );
    fixture.restart();
    assert_eq!(
        fixture.manager.recover().unwrap().rolled_forward,
        vec![entry(A)]
    );
    assert_eq!(
        fixture.root_names(),
        names(&[ROOT_MARKER_NAME, "Tasks.app"])
    );
    assert_eq!(fixture.receipt(A).path.as_deref(), Some("Tasks.app"));
}

#[test]
fn a_crash_after_an_exchange_removes_the_previous_build_on_recovery() {
    let mut fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    fixture.arm(Failpoint::Publish);
    assert!(fixture.install(A, "Todo", 2).is_err());
    // The previous build now sits at the staging name after an exchange, or
    // at the retired name where the volume cannot exchange.
    let staging = naming::staging_name(&entry(A), 2, "app");
    let retired = naming::retired_name(&entry(A), 2, "app");
    let previous = fixture
        .marker_generation(&staging)
        .or(fixture.marker_generation(&retired));
    assert_eq!(previous, Some(1));
    assert_eq!(fixture.marker_generation("Todo.app"), Some(2));
    fixture.restart();
    assert_eq!(
        fixture.manager.recover().unwrap().rolled_forward,
        vec![entry(A)]
    );
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME, "Todo.app"]));
    assert_eq!(fixture.receipt(A).stage, Stage::Installed);
}

#[test]
fn a_crash_mid_removal_finishes_the_removal() {
    let mut fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    fixture.arm(Failpoint::Removing);
    assert!(fixture.remove(A, 2).is_err());
    let status = fixture.status(A);
    assert_eq!(status.state, EntryState::Removing);
    assert!(!status.launchable);
    fixture.restart();
    assert_eq!(
        fixture.manager.recover().unwrap().rolled_forward,
        vec![entry(A)]
    );
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME]));
    assert_eq!(fixture.receipt(A).stage, Stage::Removed);
}

#[test]
fn a_create_after_an_interrupted_removal_is_refused() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    fixture.arm(Failpoint::Removing);
    assert!(fixture.remove(A, 2).is_err());
    fixture.disarm();
    // The create first finishes the removal, then meets the tombstone.
    assert_eq!(
        fixture.install(A, "Todo", 3).unwrap_err().code(),
        "desktop_entries_tombstoned"
    );
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME]));
}

#[test]
fn a_removal_during_an_unfinished_create_cleans_its_staging() {
    let fixture = Fixture::new();
    fixture.arm(Failpoint::Staged);
    assert!(fixture.install(A, "Todo", 1).is_err());
    fixture.disarm();
    let staging = fixture
        .root()
        .join(naming::staging_name(&entry(A), 1, "app"));
    let report = fixture.remove(A, 2).unwrap();
    assert_eq!(report.removed, vec![staging]);
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME]));
    assert_eq!(fixture.receipt(A).stage, Stage::Removed);
}

#[test]
fn hand_written_intermediate_states_recover() {
    let mut fixture = Fixture::new();
    // A Prepare receipt for a first create with a half-written staging folder.
    let root = fixture.manager.root.ensure().unwrap();
    let staging_b = naming::staging_name(&entry(B), 1, "app");
    fs::create_dir_all(root.join(&staging_b).join("Contents")).unwrap();
    let prepare = Receipt {
        entry_id: entry(B),
        local_account_id: AccountId::parse("acct_one").unwrap(),
        writer: "macos-app-bundle".into(),
        bundle_id: None,
        owner_token: OwnerToken::generate(),
        generation: 1,
        stage: Stage::Prepare,
        path: None,
        pending: Some(Pending {
            staging: staging_b,
            target: "Bee.app".into(),
            bundle_id: BundleId::parse("com.example.bee").unwrap(),
        }),
        signing: None,
        registration: None,
        updated_at_ms: 0,
    };
    fixture.manager.receipts.save(&prepare).unwrap();

    // A Staged replace whose staging folder vanished: the published build
    // must survive and the receipt return to it.
    fixture.install(A, "Todo", 1).unwrap();
    let mut staged = fixture.receipt(A);
    staged.generation = 2;
    staged.stage = Stage::Staged;
    staged.pending = Some(Pending {
        staging: naming::staging_name(&entry(A), 2, "app"),
        target: "Todo.app".into(),
        bundle_id: staged.bundle_id.clone().unwrap(),
    });
    fixture.manager.receipts.save(&staged).unwrap();

    fixture.restart();
    let report = fixture.manager.recover().unwrap();
    assert_eq!(report.rolled_back, vec![entry(A), entry(B)]);
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME, "Todo.app"]));
    assert_eq!(fixture.receipt(B).stage, Stage::Absent);
    let receipt = fixture.receipt(A);
    assert_eq!((receipt.stage, receipt.generation), (Stage::Installed, 2));
    assert_eq!(fixture.marker_generation("Todo.app"), Some(1));
    assert!(fixture.status(A).present());
}

#[test]
fn the_two_step_fallback_recovers_from_a_crash_between_its_renames() {
    // Forward: the previous build was retired, the new one not yet moved in.
    let mut fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    fixture.arm(Failpoint::Staged);
    assert!(fixture.install(A, "Todo", 2).is_err());
    let root = fixture.root();
    let retired = naming::retired_name(&entry(A), 2, "app");
    fs::rename(root.join("Todo.app"), root.join(&retired)).unwrap();
    fixture.restart();
    assert_eq!(
        fixture.manager.recover().unwrap().rolled_forward,
        vec![entry(A)]
    );
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME, "Todo.app"]));
    assert_eq!(fixture.marker_generation("Todo.app"), Some(2));

    // Back: the build was never recorded as staged, so the retired previous
    // build is put back.
    let mut fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    fixture.arm(Failpoint::Build);
    assert!(fixture.install(A, "Todo", 2).is_err());
    let root = fixture.root();
    fs::rename(root.join("Todo.app"), root.join(&retired)).unwrap();
    fixture.restart();
    assert_eq!(
        fixture.manager.recover().unwrap().rolled_back,
        vec![entry(A)]
    );
    assert_eq!(fixture.root_names(), names(&[ROOT_MARKER_NAME, "Todo.app"]));
    assert_eq!(fixture.marker_generation("Todo.app"), Some(1));
    assert_eq!(fixture.receipt(A).stage, Stage::Installed);
}

#[test]
fn recovery_sweeps_orphans_and_receipt_temporaries_only() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    let root = fixture.root();
    let orphan_staging = root.join(naming::staging_name(&entry(B), 3, "app"));
    let orphan_retired = root.join(naming::retired_name(&entry(A), 9, "app"));
    fs::create_dir_all(orphan_staging.join("Contents")).unwrap();
    fs::create_dir(&orphan_retired).unwrap();
    fs::create_dir(root.join("Notes.app")).unwrap();
    fs::write(root.join(".cognia-staging-notes"), "not a working name").unwrap();
    let temporary = fixture
        .receipts_dir()
        .join(format!("{A}.json.receipt-tmp.1.2.3"));
    fs::write(&temporary, "partial").unwrap();

    let report = fixture.manager.recover().unwrap();
    let mut orphans = report.orphans_removed.clone();
    orphans.sort();
    let mut expected = vec![orphan_staging, orphan_retired];
    expected.sort();
    assert_eq!(orphans, expected);
    assert_eq!(report.temporaries_removed, vec![temporary]);
    assert!(report.rolled_back.is_empty() && report.rolled_forward.is_empty());
    assert_eq!(
        fixture.root_names(),
        names(&[
            ROOT_MARKER_NAME,
            ".cognia-staging-notes",
            "Notes.app",
            "Todo.app"
        ])
    );
}

#[test]
fn install_refuses_a_root_it_does_not_own() {
    let fixture = Fixture::new();
    let root = fixture.dir.path().join("home/Applications/Cognia Apps");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("Budget.numbers"), "user data").unwrap();
    assert_eq!(
        fixture.install(A, "Todo", 1).unwrap_err().code(),
        "desktop_entries_root_not_owned"
    );
    assert_eq!(fixture.manager.receipts.load(&entry(A)).unwrap(), None);
    assert!(!root.join(ROOT_MARKER_NAME).exists());
}

#[test]
fn unreadable_receipts_block_creates_and_yield_to_removal() {
    let fixture = Fixture::new();
    fs::create_dir_all(fixture.receipts_dir()).unwrap();
    fs::write(
        fixture.receipts_dir().join(format!("{A}.json")),
        "{not json",
    )
    .unwrap();
    assert!(matches!(
        fixture.status(A).state,
        EntryState::Unreadable { .. }
    ));
    assert_eq!(
        fixture.install(A, "Todo", 1).unwrap_err().code(),
        "desktop_entries_receipt_unreadable"
    );
    let report = fixture.manager.recover().unwrap();
    assert_eq!(report.unreadable.len(), 1);
    let removed = fixture.remove(A, 1).unwrap();
    assert!(removed.receipt_was_unreadable && removed.removed.is_empty());
    assert_eq!(fixture.receipt(A).stage, Stage::Removed);
}

#[test]
fn a_receipt_from_another_writer_is_never_acted_on() {
    let fixture = Fixture::new();
    fixture.install(A, "Todo", 1).unwrap();
    let mut receipt = fixture.receipt(A);
    receipt.writer = "windows-start-menu".into();
    fixture.manager.receipts.save(&receipt).unwrap();
    assert_eq!(
        fixture.install(A, "Todo", 2).unwrap_err().code(),
        "desktop_entries_writer_mismatch"
    );
    assert_eq!(
        fixture.remove(A, 2).unwrap_err().code(),
        "desktop_entries_writer_mismatch"
    );
    assert!(fixture.root().join("Todo.app").is_dir());
}

#[test]
fn status_distinguishes_unknown_missing_and_present() {
    let fixture = Fixture::new();
    let unknown = fixture.status(B);
    assert_eq!(unknown.state, EntryState::NotInstalled);
    assert!(!unknown.known() && !unknown.present() && !unknown.launchable);
    fixture.install(A, "Todo", 1).unwrap();
    fs::remove_dir_all(fixture.root().join("Todo.app")).unwrap();
    let missing = fixture.status(A);
    assert_eq!(
        missing.state,
        EntryState::Missing {
            path: fixture.root().join("Todo.app")
        }
    );
    assert!(missing.known() && !missing.present() && missing.launchable);
}

#[test]
fn bad_requests_are_refused_before_any_receipt_is_written() {
    let fixture = Fixture::new();
    let mut bad_icon = fixture.request(A, "Todo", 1);
    bad_icon.icon_png = b"not a png".to_vec();
    assert_eq!(
        fixture.manager.install(&bad_icon).unwrap_err().code(),
        "desktop_entries_invalid_icon"
    );
    let mut bad_name = fixture.request(A, "Todo", 1);
    bad_name.display_name = "/:/".into();
    assert_eq!(
        fixture.manager.install(&bad_name).unwrap_err().code(),
        "desktop_entries_invalid_display_name"
    );
    let mut reserved = fixture.request(A, "Todo", 1);
    reserved
        .extra_info
        .insert("LSEnvironment".into(), "x".into());
    assert_eq!(
        fixture.manager.install(&reserved).unwrap_err().code(),
        "desktop_entries_invalid_info_key"
    );
    let mut script = fixture.request(A, "Todo", 1);
    script.launcher = fixture.dir.path().join("launcher.sh");
    fs::write(&script.launcher, "#!/bin/sh\n").unwrap();
    assert_eq!(
        fixture.manager.install(&script).unwrap_err().code(),
        "desktop_entries_invalid_launcher"
    );
    assert_eq!(fixture.manager.receipts.load(&entry(A)).unwrap(), None);
    assert!(!fixture.dir.path().join("home").exists());
}

/// The real thing on this Mac: compile the launcher stub with clang, build an
/// entry with `codesign` and LaunchServices into a temp managed root, check
/// `codesign --verify` and `plutil -lint`, replace it, remove it.
///
/// `cargo test -p cognia-desktop-entries -- --ignored --nocapture macos_smoke`
///
/// The stub source comes from `COGNIA_LAUNCHER_SOURCE`, else the repository's
/// launcher `crates/cognia-artifact-apps/native/macos/cognia-app-launcher.c`
/// (built for release by `scripts/build/build-entry-launcher.mjs`), else a
/// minimal CoreFoundation program (any Mach-O exercises signing the same way).
#[cfg(target_os = "macos")]
#[test]
#[ignore = "runs clang, codesign, plutil and LaunchServices on this Mac"]
fn macos_smoke_builds_signs_and_removes_a_real_entry() {
    use std::process::Command;

    use crate::macos_bundle::MacAppBundleWriter;

    const MINIMAL_SOURCE: &str = "#include <CoreFoundation/CoreFoundation.h>\n\
        int main(void) { return CFBundleGetMainBundle() ? 0 : 1; }\n";

    let clang_ok = Command::new("/usr/bin/xcrun")
        .args(["--find", "clang"])
        .output()
        .is_ok_and(|output| output.status.success());
    if !clang_ok {
        eprintln!("SKIPPED macos_smoke: clang is not installed (xcrun --find clang failed)");
        return;
    }
    let work = tempfile::tempdir().unwrap();
    let source = std::env::var_os("COGNIA_LAUNCHER_SOURCE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../cognia-artifact-apps/native/macos/cognia-app-launcher.c")
        });
    let source = if source.is_file() {
        eprintln!("macos_smoke: launcher source {}", source.display());
        source
    } else {
        eprintln!(
            "macos_smoke: {} missing, using a minimal CoreFoundation program",
            source.display()
        );
        let minimal = work.path().join("minimal.c");
        fs::write(&minimal, MINIMAL_SOURCE).unwrap();
        minimal
    };
    let launcher = work.path().join("cognia-app-launcher");
    let compiled = Command::new("/usr/bin/xcrun")
        .args(["clang", "-Os", "-arch", "arm64", "-arch", "x86_64"])
        .arg(format!(
            "-mmacosx-version-min={}",
            crate::info_plist::MINIMUM_SYSTEM_VERSION
        ))
        .args([
            "-framework",
            "CoreFoundation",
            "-framework",
            "CoreServices",
            "-o",
        ])
        .arg(&launcher)
        .arg(&source)
        .output()
        .unwrap();
    assert!(
        compiled.status.success(),
        "clang failed: {}",
        String::from_utf8_lossy(&compiled.stderr)
    );

    let manager = EntryManager::new(
        EntryManagerConfig {
            root: ManagedRoot::new(work.path().join("Applications/Cognia Apps")).unwrap(),
            receipts_dir: work.path().join("receipts"),
        },
        Box::new(MacAppBundleWriter::system()),
    );
    assert!(manager.recover().unwrap().failed.is_empty());
    let id = uuid::Uuid::new_v4().hyphenated().to_string();
    let mut request = InstallRequest {
        entry_id: EntryId::parse(&id).unwrap(),
        local_account_id: AccountId::parse("acct_smoke").unwrap(),
        display_name: "Smoke 待办".into(),
        bundle_id: BundleId::parse(&format!("com.cognia.desktop-entries.smoke.{}", &id[..8]))
            .unwrap(),
        icon_png: tile_png(1024, 1024),
        launcher: launcher.clone(),
        extra_info: BTreeMap::from([
            ("CogniaArtifactAppInstallId".to_string(), id.clone()),
            (
                "CogniaHostMissingTitle".to_string(),
                "找不到 Cognia".to_string(),
            ),
            (
                "CogniaHostMissingMessage".to_string(),
                "请重新安装 Cognia，然后再打开这个应用。".to_string(),
            ),
            ("CogniaHostMissingButton".to_string(), "好".to_string()),
        ]),
        generation: 1,
    };

    let verify = |bundle: &Path| {
        let codesign = Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict", "--verbose=2"])
            .arg(bundle)
            .output()
            .unwrap();
        assert!(
            codesign.status.success(),
            "codesign --verify: {}",
            String::from_utf8_lossy(&codesign.stderr)
        );
        let plutil = Command::new("/usr/bin/plutil")
            .arg("-lint")
            .arg(bundle.join("Contents/Info.plist"))
            .output()
            .unwrap();
        assert!(
            plutil.status.success(),
            "plutil -lint: {}",
            String::from_utf8_lossy(&plutil.stdout)
        );
        eprintln!(
            "macos_smoke: {} | {}",
            String::from_utf8_lossy(&codesign.stderr)
                .trim()
                .replace('\n', " | "),
            String::from_utf8_lossy(&plutil.stdout).trim()
        );
    };

    let started = std::time::Instant::now();
    let installed = manager.install(&request).unwrap();
    eprintln!(
        "macos_smoke: installed {} in {:?}, signing {:?}, registration {:?}",
        installed.name,
        started.elapsed(),
        installed.signing,
        installed.registration
    );
    assert_eq!(installed.signing, Some(SigningOutcome::Signed));
    verify(&installed.path);

    request.generation = 2;
    request.icon_png = tile_png(512, 512);
    let replaced = manager.install(&request).unwrap();
    assert_eq!(replaced.path, installed.path);
    assert_eq!(replaced.signing, Some(SigningOutcome::Signed));
    verify(&replaced.path);

    let removed = manager
        .remove(&RemoveRequest {
            entry_id: request.entry_id.clone(),
            local_account_id: request.local_account_id.clone(),
            generation: 3,
        })
        .unwrap();
    assert_eq!(removed.removed, vec![installed.path.clone()]);
    assert!(!installed.path.exists());

    // Test hygiene, not product behaviour: in `~/Applications` deleting the
    // bundle dropped its LaunchServices record (evidence O7), but a temp
    // folder can keep it, so unregister the deleted path explicitly.
    let lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
    let records = || {
        let dump = Command::new(lsregister).arg("-dump").output().unwrap();
        String::from_utf8_lossy(&dump.stdout)
            .lines()
            .filter(|line| line.contains(request.bundle_id.as_str()))
            .count()
    };
    eprintln!(
        "macos_smoke: LaunchServices lines for the bundle id after removal: {}",
        records()
    );
    let unregistered = Command::new(lsregister)
        .arg("-u")
        .arg(&installed.path)
        .status()
        .unwrap();
    assert!(unregistered.success());
    assert_eq!(
        records(),
        0,
        "the smoke entry must leave no LaunchServices record"
    );
}
