//! What Docker cannot tell after a desktop is gone, and which disk is whose.
//!
//! One file per member disk and one per desktop, each replaced atomically and
//! synced before the step it describes is taken.

use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use cognia_host_service::member_desktop::is_desktop_id;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};

/// Whose files a disk holds. A member who left and came back has a new
/// generation, and never gets the disk of an earlier one.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiskOwner {
    pub org: String,
    pub member: String,
    pub generation: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Disk {
    /// The volume's id, and the desktop's.
    pub volume: String,
    pub owner: DiskOwner,
    /// The volume service has made it. If it is missing later, files are lost.
    pub made: bool,
    /// It is to be destroyed, and nothing may use it again.
    #[serde(default)]
    pub doomed: bool,
}

/// One desktop, from the first step to its release.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Run {
    pub allocation: String,
    pub owner: DiskOwner,
    pub volume: String,
    pub keep_disk: bool,
    pub begun_at_ms: i64,
    pub container: Option<String>,
    pub started_at_ms: Option<i64>,
    /// Since when it is frozen.
    pub paused_at_ms: Option<i64>,
    pub paused_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub released: Option<Released>,
}

/// What became of the disk.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiskOutcome {
    /// Encrypted and closed, with the member's files.
    Closed,
    Destroyed,
    /// The desktop was given up before a disk was made.
    NeverMade,
}

/// What a released desktop used. The container and the network were looked for
/// and not found.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Released {
    pub receipt: String,
    pub cpu_millis: u64,
    pub memory_mib: u64,
    pub disk_mib: u64,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub paused_ms: i64,
    pub disk: DiskOutcome,
}

pub struct Journal {
    root: PathBuf,
}

/// Names come from elsewhere; a digest is always a plain file name.
fn file_name(parts: &[&str]) -> String {
    let mut digest = Sha256::new();
    for part in parts {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part.as_bytes());
    }
    format!("{}.json", hex::encode(digest.finalize()))
}

impl Journal {
    pub fn open(root: &Path) -> io::Result<Self> {
        for dir in ["disks", "runs"] {
            fs::create_dir_all(root.join(dir))?;
        }
        Ok(Self {
            root: root.to_path_buf(),
        })
    }

    fn disk_path(&self, owner: &DiskOwner) -> PathBuf {
        let generation = owner.generation.to_string();
        self.root
            .join("disks")
            .join(file_name(&[&owner.org, &owner.member, &generation]))
    }

    fn run_path(&self, allocation: &str) -> PathBuf {
        self.root.join("runs").join(file_name(&[allocation]))
    }

    pub fn disk(&self, owner: &DiskOwner) -> io::Result<Option<Disk>> {
        let disk: Option<Disk> = read(&self.disk_path(owner))?;
        match disk {
            Some(disk) if disk.owner != *owner || !is_desktop_id(&disk.volume) => {
                Err(io::Error::other("a disk record names another disk"))
            }
            disk => Ok(disk),
        }
    }

    /// Every disk that has not been forgotten.
    pub fn disks(&self) -> io::Result<Vec<Disk>> {
        let mut disks = Vec::new();
        for path in records(&self.root.join("disks"))? {
            disks.extend(read::<Disk>(&path)?);
        }
        Ok(disks)
    }

    pub fn write_disk(&self, disk: &Disk) -> io::Result<()> {
        write(&self.disk_path(&disk.owner), disk)
    }

    /// Forget a destroyed disk: the member's next one gets a new id.
    pub fn forget_disk(&self, owner: &DiskOwner) -> io::Result<()> {
        let path = self.disk_path(owner);
        match fs::remove_file(&path) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => sync_parent(&path),
        }
    }

    pub fn run(&self, allocation: &str) -> io::Result<Option<Run>> {
        let run: Option<Run> = read(&self.run_path(allocation))?;
        match run {
            Some(run) if run.allocation != allocation || !is_desktop_id(&run.volume) => {
                Err(io::Error::other("a desktop record names another desktop"))
            }
            run => Ok(run),
        }
    }

    pub fn write_run(&self, run: &Run) -> io::Result<()> {
        write(&self.run_path(&run.allocation), run)
    }

    /// The desktop that still holds `volume`, if any.
    pub fn holder(&self, volume: &str) -> io::Result<Option<Run>> {
        for path in records(&self.root.join("runs"))? {
            if let Some(run) = read::<Run>(&path)? {
                if run.volume == volume && run.released.is_none() {
                    return Ok(Some(run));
                }
            }
        }
        Ok(None)
    }
}

/// The finished records in `dir`, without one that was being written.
fn records(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.extension().is_some_and(|kind| kind == "json") {
            paths.push(path);
        }
    }
    Ok(paths)
}

fn read<T: DeserializeOwned>(path: &Path) -> io::Result<Option<T>> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(io::Error::other),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn write(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let bytes = serde_json::to_vec(value).map_err(io::Error::other)?;
    let next = path.with_extension("new");
    let mut file = fs::File::create(&next)?;
    file.write_all(&bytes)?;
    sync(&file)?;
    fs::rename(&next, path)?;
    sync_parent(path)
}

/// Tests write thousands of records and cannot see whether they were synced.
fn sync(file: &fs::File) -> io::Result<()> {
    if cfg!(test) {
        return Ok(());
    }
    file.sync_all()
}

fn sync_parent(path: &Path) -> io::Result<()> {
    path.parent()
        .map_or(Ok(()), |dir| sync(&fs::File::open(dir)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner(member: &str, generation: u64) -> DiskOwner {
        DiskOwner {
            org: "o".into(),
            member: member.into(),
            generation,
        }
    }

    fn run(allocation: &str, volume: &str) -> Run {
        Run {
            allocation: allocation.into(),
            owner: owner("a", 1),
            volume: volume.into(),
            keep_disk: true,
            begun_at_ms: 1,
            container: None,
            started_at_ms: None,
            paused_at_ms: None,
            paused_ms: 0,
            ended_at_ms: None,
            released: None,
        }
    }

    #[test]
    fn a_disk_belongs_to_one_member_and_generation() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        let disk = Disk {
            volume: "a".repeat(32),
            owner: owner("a", 1),
            made: true,
            doomed: false,
        };
        journal.write_disk(&disk).unwrap();
        // Not a record yet, and never one if the process died here.
        fs::write(dir.path().join("disks/half.new"), b"{").unwrap();
        assert_eq!(journal.disks().unwrap(), [disk.clone()]);
        let reopened = Journal::open(dir.path()).unwrap();
        assert_eq!(reopened.disk(&owner("a", 1)).unwrap(), Some(disk));
        for other in [owner("a", 2), owner("b", 1), owner("../a", 1)] {
            assert_eq!(reopened.disk(&other).unwrap(), None, "{other:?}");
        }
        reopened.forget_disk(&owner("a", 1)).unwrap();
        reopened.forget_disk(&owner("a", 1)).unwrap();
        assert_eq!(reopened.disk(&owner("a", 1)).unwrap(), None);
        assert_eq!(reopened.disks().unwrap(), []);
    }

    /// Hosts have records from before a disk could be deleted by itself.
    #[test]
    fn an_older_disk_record_is_read_as_one_to_keep() {
        let older = r#"{"volume":"v","owner":{"org":"o","member":"a","generation":1},"made":true}"#;
        assert!(!serde_json::from_str::<Disk>(older).unwrap().doomed);
    }

    #[test]
    fn a_disk_is_held_until_its_desktop_is_released() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        let volume = "a".repeat(32);
        let mut held = run("../x", &volume);
        journal.write_run(&held).unwrap();
        assert_eq!(journal.run("../x").unwrap(), Some(held.clone()));
        assert_eq!(journal.holder(&volume).unwrap(), Some(held.clone()));
        assert_eq!(journal.holder(&"b".repeat(32)).unwrap(), None);
        held.released = Some(Released {
            receipt: "r".into(),
            cpu_millis: 1,
            memory_mib: 1,
            disk_mib: 1,
            started_at_ms: 1,
            ended_at_ms: 2,
            paused_ms: 0,
            disk: DiskOutcome::Closed,
        });
        journal.write_run(&held).unwrap();
        assert_eq!(journal.holder(&volume).unwrap(), None);
    }

    #[test]
    fn a_damaged_record_is_an_error_and_not_an_absence() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        journal.write_run(&run("x", &"a".repeat(32))).unwrap();
        fs::write(journal.run_path("x"), b"{").unwrap();
        assert!(journal.run("x").is_err());
        assert!(journal.holder(&"a".repeat(32)).is_err());
        fs::copy(journal.run_path("x"), journal.run_path("y")).unwrap();
        journal.write_run(&run("x", &"a".repeat(32))).unwrap();
        fs::copy(journal.run_path("x"), journal.run_path("y")).unwrap();
        assert!(journal.run("y").is_err());
    }
}
