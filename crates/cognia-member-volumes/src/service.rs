//! Create, open, close and destroy, and what a crash between their steps
//! leaves behind.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::Serialize;
use zeroize::Zeroizing;

use crate::config::Config;
use crate::disk::Disk;
use crate::journal::{Journal, Phase, Record, VolumeId, VolumeKey};

/// Why an operation did not happen. The code is for the caller; the reason is
/// for the operator's log and never crosses the socket.
#[derive(Debug)]
pub struct Refusal {
    pub code: &'static str,
    pub reason: String,
}

fn refuse(code: &'static str, reason: impl ToString) -> Refusal {
    Refusal {
        code,
        reason: reason.to_string(),
    }
}

type Outcome<T> = Result<T, Refusal>;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VolumeState {
    Closed,
    /// The files can be read on this Host.
    Open,
    /// A destruction began and has not finished. It never opens again.
    Destroying,
    Destroyed,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumeStatus {
    pub volume: VolumeId,
    pub state: VolumeState,
    pub size_mib: u64,
    /// Where the files are while the volume is mounted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mount_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destroyed_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub key_slots_erased: bool,
}

pub struct VolumeService {
    journal: Journal,
    disk: Arc<dyn Disk>,
    config: Config,
    master: Zeroizing<[u8; 32]>,
    /// One operation at a time: two opens of one volume must not both find it
    /// closed, and creations must not both count the same free space.
    turn: Mutex<()>,
}

fn device_name(id: &VolumeId) -> String {
    format!("cognia-mv-{id}")
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0)
}

fn journal_error(error: std::io::Error) -> Refusal {
    refuse("volume_journal_unavailable", error)
}

fn disk_error(error: String) -> Refusal {
    refuse("volume_disk_failed", error)
}

impl VolumeService {
    pub fn new(
        config: Config,
        master: Zeroizing<[u8; 32]>,
        disk: Arc<dyn Disk>,
    ) -> std::io::Result<Self> {
        Ok(Self {
            journal: Journal::open(&config.dir)?,
            disk,
            config,
            master,
            turn: Mutex::new(()),
        })
    }

    /// Finish what a crash or a reboot interrupted. A volume that a desktop is
    /// still using stays open: this service may restart without the desktop.
    pub fn reconcile(&self) -> Outcome<()> {
        let _turn = self.turn.lock();
        for id in self.journal.ids().map_err(journal_error)? {
            // One damaged volume must not keep every other member out.
            if let Err(error) = self.reconcile_one(&id) {
                tracing::error!(volume = %id, code = error.code, reason = %error.reason, "volume needs attention");
            }
        }
        Ok(())
    }

    fn reconcile_one(&self, id: &VolumeId) -> Outcome<()> {
        match self.journal.read(id).map_err(journal_error)? {
            None => self.discard(id),
            Some(record) => match record.phase {
                Phase::Creating => self.discard(id),
                Phase::Destroying => self.finish_destruction(id, record).map(|_| ()),
                Phase::Ready => {
                    // A reboot leaves the mount point; a crash may leave more.
                    if self.mounted(id)? {
                        Ok(())
                    } else {
                        self.shut(id)
                    }
                }
                Phase::Destroyed => Ok(()),
            },
        }
    }

    fn discard(&self, id: &VolumeId) -> Outcome<()> {
        self.shut(id)?;
        self.journal.discard(id).map_err(journal_error)
    }

    fn mounted(&self, id: &VolumeId) -> Outcome<bool> {
        self.disk
            .mounted(&self.journal.mount_dir(id))
            .map_err(disk_error)
    }

    fn mapped(&self, id: &VolumeId) -> Outcome<bool> {
        self.disk.mapped(&device_name(id)).map_err(disk_error)
    }

    fn unmap(&self, id: &VolumeId) -> Outcome<()> {
        // Fails while any mount namespace still holds the filesystem, which is
        // how a container that outlived its desktop shows up.
        self.disk
            .unmap(&device_name(id))
            .map_err(|e| refuse("volume_busy", e))
    }

    /// Unmount and remove the decrypted device, whichever of them exist.
    fn shut(&self, id: &VolumeId) -> Outcome<()> {
        if self.mounted(id)? {
            self.disk
                .unmount(&self.journal.mount_dir(id))
                .map_err(|e| refuse("volume_busy", e))?;
        }
        self.journal.remove_mount_dir(id).map_err(journal_error)?;
        if self.mapped(id)? {
            self.unmap(id)?;
        }
        Ok(())
    }

    fn record(&self, id: &VolumeId) -> Outcome<Record> {
        self.journal
            .read(id)
            .map_err(journal_error)?
            .filter(|record| record.phase != Phase::Creating)
            .ok_or_else(|| refuse("volume_not_found", id))
    }

    fn describe(&self, id: &VolumeId, record: &Record) -> Outcome<VolumeStatus> {
        let mounted = self.mounted(id)?;
        let state = match record.phase {
            Phase::Destroyed => VolumeState::Destroyed,
            Phase::Destroying => VolumeState::Destroying,
            // A device without a mount still gives out plaintext.
            _ if mounted || self.mapped(id)? => VolumeState::Open,
            _ => VolumeState::Closed,
        };
        Ok(VolumeStatus {
            volume: id.clone(),
            state,
            size_mib: record.size_mib,
            mount_path: (state == VolumeState::Open && mounted)
                .then(|| self.journal.mount_dir(id).to_string_lossy().into_owned()),
            destroyed_at_ms: record.destroyed_at_ms,
            key_slots_erased: record.key_slots_erased,
        })
    }

    pub fn status(&self, id: &VolumeId) -> Outcome<VolumeStatus> {
        let _turn = self.turn.lock();
        self.describe(id, &self.record(id)?)
    }

    pub fn list(&self) -> Outcome<Vec<VolumeStatus>> {
        let _turn = self.turn.lock();
        let mut volumes = Vec::new();
        for id in self.journal.ids().map_err(journal_error)? {
            match self.record(&id) {
                Ok(record) => volumes.push(self.describe(&id, &record)?),
                Err(error) if error.code == "volume_not_found" => {}
                Err(error) => return Err(error),
            }
        }
        Ok(volumes)
    }

    /// Make an empty volume. Asking again for one that exists returns it, so a
    /// caller that crashed before hearing the answer may simply repeat itself.
    pub fn create(&self, id: &VolumeId) -> Outcome<VolumeStatus> {
        let _turn = self.turn.lock();
        match self.journal.read(id).map_err(journal_error)? {
            Some(record) if record.phase == Phase::Ready => return self.describe(id, &record),
            Some(record) if record.phase != Phase::Creating => {
                return Err(refuse("volume_destroyed", id))
            }
            // What an interrupted creation left behind.
            _ => self.discard(id)?,
        }
        let free = self.disk.free_mib(&self.config.dir).map_err(disk_error)?;
        if free < self.config.size_mib.saturating_add(self.config.reserve_mib) {
            return Err(refuse(
                "host_disk_full",
                format!(
                    "{free} MiB free; a volume takes {} and {} stay free",
                    self.config.size_mib, self.config.reserve_mib
                ),
            ));
        }
        let mut record = Record {
            phase: Phase::Creating,
            size_mib: self.config.size_mib,
            created_at_ms: now_ms(),
            destroyed_at_ms: None,
            key_slots_erased: false,
        };
        let made = self.build(id, &record).and_then(|()| {
            record.phase = Phase::Ready;
            self.journal.write(id, &record).map_err(journal_error)
        });
        if let Err(error) = made {
            // It holds nothing yet. If even this fails, the next start or the
            // next request discards it.
            if let Err(left) = self.discard(id) {
                tracing::warn!(volume = %id, reason = %left.reason, "an unfinished volume remains");
            }
            return Err(error);
        }
        self.describe(id, &record)
    }

    fn build(&self, id: &VolumeId, record: &Record) -> Outcome<()> {
        self.journal.write(id, record).map_err(journal_error)?;
        let mut key: VolumeKey = Zeroizing::new(vec![0; 64]);
        rand::fill(key.as_mut_slice());
        self.journal
            .store_key(id, &self.master, &key)
            .map_err(|e| refuse("volume_key_unavailable", e))?;
        let (image, name) = (self.journal.image(id), device_name(id));
        self.disk
            .allocate(&image, record.size_mib)
            .and_then(|()| self.disk.format(&image, &key))
            .and_then(|()| self.disk.map(&image, &name, &key))
            .and_then(|()| self.disk.make_filesystem(&name, self.config.owner_uid))
            .map_err(disk_error)?;
        self.unmap(id)
    }

    /// Decrypt and mount. Refused while it is open, whoever opened it.
    pub fn open(&self, id: &VolumeId) -> Outcome<VolumeStatus> {
        let _turn = self.turn.lock();
        let record = self.record(id)?;
        if record.phase != Phase::Ready {
            return Err(refuse("volume_destroyed", id));
        }
        if self.mounted(id)? {
            return Err(refuse("volume_open", id));
        }
        if self.mapped(id)? {
            // Left by a close that found it busy.
            self.unmap(id)?;
        }
        let key = self
            .journal
            .load_key(id, &self.master)
            .map_err(|e| refuse("volume_key_unavailable", e))?;
        let (name, dir) = (device_name(id), self.journal.mount_dir(id));
        self.disk
            .map(&self.journal.image(id), &name, &key)
            .map_err(disk_error)?;
        let mounted = std::fs::create_dir_all(&dir)
            .map_err(|e| e.to_string())
            .and_then(|()| self.disk.check_filesystem(&name))
            .and_then(|()| self.disk.mount(&name, &dir));
        if let Err(error) = mounted {
            if let Err(left) = self.shut(id) {
                tracing::error!(volume = %id, reason = %left.reason, "a failed open left the volume open");
            }
            return Err(disk_error(error));
        }
        self.describe(id, &record)
    }

    /// Unmount and lock. Closing a closed volume succeeds.
    pub fn close(&self, id: &VolumeId) -> Outcome<VolumeStatus> {
        let _turn = self.turn.lock();
        let record = self.record(id)?;
        self.shut(id)?;
        self.describe(id, &record)
    }

    /// Delete the key, then the image. Refused while the volume is open: the
    /// caller has to stop the desktop first and see it stopped.
    pub fn destroy(&self, id: &VolumeId) -> Outcome<VolumeStatus> {
        let _turn = self.turn.lock();
        let mut record = self.record(id)?;
        if record.phase == Phase::Ready {
            if self.mounted(id)? || self.mapped(id)? {
                return Err(refuse("volume_open", id));
            }
            record.phase = Phase::Destroying;
            self.journal.write(id, &record).map_err(journal_error)?;
        }
        if record.phase == Phase::Destroying {
            record = self.finish_destruction(id, record)?;
        }
        self.describe(id, &record)
    }

    fn finish_destruction(&self, id: &VolumeId, mut record: Record) -> Outcome<Record> {
        self.shut(id)?;
        let image = self.journal.image(id);
        if !record.key_slots_erased && image.exists() {
            match self.disk.erase(&image) {
                Ok(()) => {
                    record.key_slots_erased = true;
                    self.journal.write(id, &record).map_err(journal_error)?;
                }
                // A damaged header cannot be erased, and without the sealed key
                // it cannot be opened either. The record keeps the difference.
                Err(error) => {
                    tracing::warn!(volume = %id, %error, "the key slots were not erased")
                }
            }
        }
        self.journal.delete_key(id).map_err(journal_error)?;
        self.journal.delete_image(id).map_err(journal_error)?;
        record.phase = Phase::Destroyed;
        record.destroyed_at_ms = Some(now_ms());
        self.journal.write(id, &record).map_err(journal_error)?;
        Ok(record)
    }

    /// Seal every key under `new` instead of the current master key. Run while
    /// the service is stopped. A key already sealed under `new` is left alone,
    /// so an interrupted run is repeated. Returns how many keys changed.
    pub fn rekey(&self, new: &[u8; 32]) -> Outcome<usize> {
        let _turn = self.turn.lock();
        let mut pending = Vec::new();
        for id in self.journal.ids().map_err(journal_error)? {
            let record = self.journal.read(&id).map_err(journal_error)?;
            if record.is_none_or(|record| record.phase != Phase::Ready)
                || self.journal.load_key(&id, new).is_ok()
            {
                continue;
            }
            // Read them all first: a key neither master opens stops the run
            // before anything changed.
            let key = self
                .journal
                .load_key(&id, &self.master)
                .map_err(|e| refuse("volume_key_unavailable", format!("{id}: {e}")))?;
            pending.push((id, key));
        }
        for (id, key) in &pending {
            self.journal
                .store_key(id, new, key)
                .map_err(|e| refuse("volume_key_unavailable", format!("{id}: {e}")))?;
        }
        Ok(pending.len())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};
    use std::path::{Path, PathBuf};

    use crate::disk::DiskResult;

    /// What the kernel and the images would hold.
    #[derive(Default)]
    pub struct FakeDisk {
        state: Mutex<Fake>,
    }

    #[derive(Default)]
    struct Fake {
        keys: HashMap<PathBuf, Vec<u8>>,
        mapped: HashSet<String>,
        mounted: HashSet<PathBuf>,
        filesystems: HashSet<String>,
        /// A container still has the filesystem in its own mount namespace.
        held: bool,
        fail: Option<&'static str>,
        free_mib: Option<u64>,
    }

    impl FakeDisk {
        fn step(&self, name: &'static str) -> DiskResult<parking_lot::MutexGuard<'_, Fake>> {
            let state = self.state.lock();
            if state.fail == Some(name) {
                return Err(format!("{name} failed"));
            }
            Ok(state)
        }
        fn set(&self, change: impl FnOnce(&mut Fake)) {
            change(&mut self.state.lock());
        }
    }

    impl Disk for FakeDisk {
        fn free_mib(&self, _: &Path) -> DiskResult<u64> {
            Ok(self.state.lock().free_mib.unwrap_or(1_000_000))
        }
        fn allocate(&self, image: &Path, _: u64) -> DiskResult<()> {
            drop(self.step("allocate")?);
            std::fs::write(image, b"image").map_err(|e| e.to_string())
        }
        fn format(&self, image: &Path, key: &[u8]) -> DiskResult<()> {
            self.step("format")?.keys.insert(image.into(), key.to_vec());
            Ok(())
        }
        fn erase(&self, image: &Path) -> DiskResult<()> {
            self.step("erase")?.keys.remove(image);
            Ok(())
        }
        fn mapped(&self, name: &str) -> DiskResult<bool> {
            Ok(self.state.lock().mapped.contains(name))
        }
        fn map(&self, image: &Path, name: &str, key: &[u8]) -> DiskResult<()> {
            let mut state = self.step("map")?;
            if state.keys.get(image).map(Vec::as_slice) != Some(key) {
                return Err("no key available with this passphrase".into());
            }
            state.mapped.insert(name.into());
            Ok(())
        }
        fn unmap(&self, name: &str) -> DiskResult<()> {
            let mut state = self.step("unmap")?;
            if state.held {
                return Err("device is still in use".into());
            }
            state.mapped.remove(name);
            Ok(())
        }
        fn make_filesystem(&self, name: &str, _: u32) -> DiskResult<()> {
            self.step("make_filesystem")?
                .filesystems
                .insert(name.into());
            Ok(())
        }
        fn check_filesystem(&self, name: &str) -> DiskResult<()> {
            let state = self.step("check_filesystem")?;
            state
                .filesystems
                .contains(name)
                .then_some(())
                .ok_or_else(|| "no filesystem".into())
        }
        fn mounted(&self, dir: &Path) -> DiskResult<bool> {
            Ok(self.state.lock().mounted.contains(dir))
        }
        fn mount(&self, _: &str, dir: &Path) -> DiskResult<()> {
            self.step("mount")?.mounted.insert(dir.into());
            Ok(())
        }
        fn unmount(&self, dir: &Path) -> DiskResult<()> {
            self.step("unmount")?.mounted.remove(dir);
            Ok(())
        }
    }

    pub fn id(digit: char) -> VolumeId {
        VolumeId::try_from(digit.to_string().repeat(32)).unwrap()
    }

    pub fn config(dir: &Path) -> Config {
        Config {
            socket: dir.join("service.sock"),
            dir: dir.join("data"),
            allowed_uids: vec![0],
            size_mib: 100,
            reserve_mib: 50,
            owner_uid: 1000,
        }
    }

    struct Bench {
        dir: tempfile::TempDir,
        disk: Arc<FakeDisk>,
        service: VolumeService,
    }

    impl Bench {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let disk = Arc::new(FakeDisk::default());
            let service = Self::start(dir.path(), &disk);
            Self { dir, disk, service }
        }
        fn start(dir: &Path, disk: &Arc<FakeDisk>) -> VolumeService {
            VolumeService::new(config(dir), Zeroizing::new([7; 32]), disk.clone()).unwrap()
        }
        /// The process died and a new one took over; the kernel did not notice.
        fn restart(&mut self) {
            self.service = Self::start(self.dir.path(), &self.disk);
            self.service.reconcile().unwrap();
        }
        fn reboot(&mut self) {
            self.disk.set(|state| {
                state.mapped.clear();
                state.mounted.clear();
                state.held = false;
            });
            self.restart();
        }
        fn state(&self, id: &VolumeId) -> VolumeState {
            self.service.status(id).unwrap().state
        }
    }

    fn code<T: std::fmt::Debug>(result: Outcome<T>) -> &'static str {
        result.unwrap_err().code
    }

    #[test]
    fn a_volume_opens_once_and_keeps_its_key_across_restarts() {
        let mut bench = Bench::new();
        let a = id('a');
        assert_eq!(code(bench.service.open(&a)), "volume_not_found");
        assert_eq!(bench.service.create(&a).unwrap().state, VolumeState::Closed);
        let open = bench.service.open(&a).unwrap();
        assert_eq!(open.state, VolumeState::Open);
        assert!(open.mount_path.unwrap().ends_with(&"a".repeat(32)));
        assert_eq!(code(bench.service.open(&a)), "volume_open");

        // The desktop is still running, so the volume stays open to it alone.
        bench.restart();
        assert_eq!(bench.state(&a), VolumeState::Open);
        assert_eq!(code(bench.service.open(&a)), "volume_open");

        assert_eq!(bench.service.close(&a).unwrap().state, VolumeState::Closed);
        assert_eq!(bench.service.close(&a).unwrap().state, VolumeState::Closed);
        bench.service.open(&a).unwrap();
        bench.reboot();
        assert_eq!(bench.state(&a), VolumeState::Closed);
        bench.service.open(&a).unwrap();
        // Creating it again never touches what it holds.
        assert_eq!(bench.service.create(&a).unwrap().state, VolumeState::Open);
    }

    #[test]
    fn the_mount_point_exists_only_while_the_volume_is_open() {
        let mut bench = Bench::new();
        let a = id('a');
        let at = bench.dir.path().join("data/mounts").join("a".repeat(32));
        bench.service.create(&a).unwrap();
        assert!(!at.exists());
        bench.service.open(&a).unwrap();
        assert!(at.exists());
        bench.restart();
        assert!(at.exists());
        bench.service.close(&a).unwrap();
        assert!(!at.exists());
        bench.service.open(&a).unwrap();
        bench.reboot();
        assert!(!at.exists());
        bench.disk.set(|state| state.fail = Some("mount"));
        assert!(bench.service.open(&a).is_err());
        assert!(!at.exists());
    }

    #[test]
    fn a_volume_a_container_still_holds_is_not_reported_closed() {
        let bench = Bench::new();
        let a = id('a');
        bench.service.create(&a).unwrap();
        bench.service.open(&a).unwrap();
        bench.disk.set(|state| state.held = true);
        assert_eq!(code(bench.service.close(&a)), "volume_busy");
        let status = bench.service.status(&a).unwrap();
        assert_eq!((status.state, status.mount_path), (VolumeState::Open, None));
        assert_eq!(code(bench.service.open(&a)), "volume_busy");
        assert_eq!(code(bench.service.destroy(&a)), "volume_open");
        bench.disk.set(|state| state.held = false);
        assert_eq!(bench.service.close(&a).unwrap().state, VolumeState::Closed);
    }

    #[test]
    fn a_destroyed_volume_never_opens_or_comes_back() {
        let mut bench = Bench::new();
        let a = id('a');
        bench.service.create(&a).unwrap();
        bench.service.open(&a).unwrap();
        assert_eq!(code(bench.service.destroy(&a)), "volume_open");
        bench.service.close(&a).unwrap();
        let gone = bench.service.destroy(&a).unwrap();
        assert_eq!(gone.state, VolumeState::Destroyed);
        assert!(gone.key_slots_erased && gone.destroyed_at_ms.is_some());
        // The same evidence again, not a second destruction.
        assert_eq!(bench.service.destroy(&a).unwrap(), gone);
        assert_eq!(code(bench.service.open(&a)), "volume_destroyed");
        assert_eq!(code(bench.service.create(&a)), "volume_destroyed");
        bench.restart();
        assert_eq!(bench.service.status(&a).unwrap(), gone);
        assert_eq!(code(bench.service.destroy(&id('b'))), "volume_not_found");
        let files: Vec<_> =
            std::fs::read_dir(bench.dir.path().join("data/volumes").join("a".repeat(32)))
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect();
        assert_eq!(files, ["volume.json"]);
    }

    #[test]
    fn an_unreadable_header_does_not_stop_the_key_from_being_deleted() {
        let bench = Bench::new();
        let a = id('a');
        bench.service.create(&a).unwrap();
        bench.disk.set(|state| state.fail = Some("erase"));
        let gone = bench.service.destroy(&a).unwrap();
        assert_eq!(gone.state, VolumeState::Destroyed);
        assert!(!gone.key_slots_erased);
        assert_eq!(code(bench.service.open(&a)), "volume_destroyed");
    }

    #[test]
    fn a_failed_creation_leaves_nothing_and_may_be_repeated() {
        for step in ["allocate", "format", "map", "make_filesystem"] {
            let bench = Bench::new();
            let a = id('a');
            bench.disk.set(|state| state.fail = Some(step));
            assert_eq!(
                code(bench.service.create(&a)),
                "volume_disk_failed",
                "{step}"
            );
            assert!(bench.service.list().unwrap().is_empty());
            assert!(bench.disk.state.lock().mapped.is_empty(), "{step}");
            bench.disk.set(|state| state.fail = None);
            bench.service.create(&a).unwrap();
        }
    }

    #[test]
    fn a_failed_open_leaves_the_volume_locked() {
        for step in ["check_filesystem", "mount"] {
            let bench = Bench::new();
            let a = id('a');
            bench.service.create(&a).unwrap();
            bench.disk.set(|state| state.fail = Some(step));
            assert_eq!(code(bench.service.open(&a)), "volume_disk_failed");
            assert_eq!(bench.state(&a), VolumeState::Closed, "{step}");
        }
    }

    #[test]
    fn a_crash_discards_a_creation_and_completes_a_destruction() {
        let mut bench = Bench::new();
        let (a, b) = (id('a'), id('b'));
        for id in [&a, &b] {
            bench.service.create(id).unwrap();
        }
        // The process died while the new device was still decrypted.
        let journal = &bench.service.journal;
        let mut record = journal.read(&a).unwrap().unwrap();
        record.phase = Phase::Creating;
        journal.write(&a, &record).unwrap();
        bench.disk.set(|state| {
            state.mapped.insert(device_name(&id('a')));
        });
        record.phase = Phase::Destroying;
        journal.write(&b, &record).unwrap();
        assert_eq!(bench.state(&b), VolumeState::Destroying);
        assert_eq!(code(bench.service.open(&b)), "volume_destroyed");

        bench.restart();
        assert_eq!(code(bench.service.status(&a)), "volume_not_found");
        assert!(bench.disk.state.lock().mapped.is_empty());
        assert_eq!(bench.state(&b), VolumeState::Destroyed);
        assert_eq!(bench.service.list().unwrap().len(), 1);
        bench.service.create(&a).unwrap();
    }

    #[test]
    fn a_new_volume_leaves_the_host_its_reserve() {
        let bench = Bench::new();
        bench.disk.set(|state| state.free_mib = Some(149));
        assert_eq!(code(bench.service.create(&id('a'))), "host_disk_full");
        assert!(bench.service.list().unwrap().is_empty());
        bench.disk.set(|state| state.free_mib = Some(150));
        bench.service.create(&id('a')).unwrap();
    }

    #[test]
    fn a_damaged_volume_does_not_keep_the_others_from_reconciling() {
        let mut bench = Bench::new();
        let (a, b) = (id('a'), id('b'));
        for id in [&a, &b] {
            bench.service.create(id).unwrap();
        }
        let record = bench.dir.path().join("data/volumes").join("a".repeat(32));
        std::fs::write(record.join("volume.json"), b"{").unwrap();
        bench.disk.set(|state| {
            state.mapped.insert(device_name(&id('b')));
        });
        bench.restart();
        assert_eq!(bench.state(&b), VolumeState::Closed);
        assert_eq!(code(bench.service.open(&a)), "volume_journal_unavailable");
    }

    #[test]
    fn a_new_master_key_takes_over_every_volume_or_none() {
        let bench = Bench::new();
        let (a, b) = (id('a'), id('b'));
        for id in [&a, &b] {
            bench.service.create(id).unwrap();
        }
        let new = [9; 32];
        // As an interrupted run leaves it.
        let journal = &bench.service.journal;
        let key = journal.load_key(&a, &[7; 32]).unwrap();
        journal.store_key(&a, &new, &key).unwrap();
        assert_eq!(bench.service.rekey(&new).unwrap(), 1);
        assert_eq!(bench.service.rekey(&new).unwrap(), 0);
        assert_eq!(code(bench.service.open(&b)), "volume_key_unavailable");
        let mut next = config(bench.dir.path());
        next.size_mib = 200;
        let service = VolumeService::new(next, Zeroizing::new(new), bench.disk.clone()).unwrap();
        for id in [&a, &b] {
            assert_eq!(service.open(id).unwrap().size_mib, 100);
        }

        let journal = &service.journal;
        journal.store_key(&a, &[1; 32], &key).unwrap();
        assert_eq!(code(service.rekey(&[2; 32])), "volume_key_unavailable");
        assert!(journal.load_key(&b, &new).is_ok());
    }
}
