//! What is kept about each volume: its record, its sealed key and its image,
//! all in one directory named after the id.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

/// 32 lowercase hex digits. The id becomes a directory and a device name, so
/// nothing else is accepted.
#[derive(Clone, Debug, Eq, PartialEq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct VolumeId(String);

impl TryFrom<String> for VolumeId {
    type Error = String;

    fn try_from(raw: String) -> Result<Self, String> {
        if raw.len() == 32 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            Ok(Self(raw))
        } else {
            Err("a volume id is 32 lowercase hex digits".into())
        }
    }
}

impl From<VolumeId> for String {
    fn from(id: VolumeId) -> Self {
        id.0
    }
}

impl std::fmt::Display for VolumeId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    /// Being made. It has never held a file, so a crash discards it.
    Creating,
    Ready,
    /// Being destroyed. It never opens again; a crash resumes the destruction.
    Destroying,
    /// The record that remains, so the id is not made anew and the destruction
    /// can still be shown.
    Destroyed,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Record {
    pub phase: Phase,
    pub size_mib: u64,
    pub created_at_ms: i64,
    #[serde(default)]
    pub destroyed_at_ms: Option<i64>,
    /// Whether the LUKS header confirmed that its key slots are gone. The
    /// sealed key is deleted either way.
    #[serde(default)]
    pub key_slots_erased: bool,
}

pub type VolumeKey = Zeroizing<Vec<u8>>;

pub struct Journal {
    root: PathBuf,
}

const RECORD: &str = "volume.json";
const KEY: &str = "key.sealed";

impl Journal {
    pub fn open(root: &Path) -> io::Result<Self> {
        let volumes = root.join("volumes");
        for dir in [root, &volumes, &root.join("mounts")] {
            fs::create_dir_all(dir)?;
        }
        // The mount directory stays searchable: the desktop's own user enters
        // its home through it. Images and keys do not.
        restrict(&volumes, 0o700)?;
        Ok(Self {
            root: root.to_path_buf(),
        })
    }

    fn volume_dir(&self, id: &VolumeId) -> PathBuf {
        self.root.join("volumes").join(&id.0)
    }

    pub fn image(&self, id: &VolumeId) -> PathBuf {
        self.volume_dir(id).join("disk.luks")
    }

    pub fn mount_dir(&self, id: &VolumeId) -> PathBuf {
        self.root.join("mounts").join(&id.0)
    }

    /// Every volume with a directory, whether or not its record can be read.
    pub fn ids(&self) -> io::Result<Vec<VolumeId>> {
        let mut ids = Vec::new();
        for entry in fs::read_dir(self.root.join("volumes"))? {
            if let Ok(name) = entry?.file_name().into_string() {
                if let Ok(id) = VolumeId::try_from(name) {
                    ids.push(id);
                }
            }
        }
        ids.sort();
        Ok(ids)
    }

    /// `None` when the volume was never made, or its creation was cut off
    /// before the first record was written.
    pub fn read(&self, id: &VolumeId) -> io::Result<Option<Record>> {
        match fs::read(self.volume_dir(id).join(RECORD)) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(io::Error::other),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn write(&self, id: &VolumeId, record: &Record) -> io::Result<()> {
        let dir = self.volume_dir(id);
        if !dir.exists() {
            fs::create_dir(&dir)?;
            restrict(&dir, 0o700)?;
            sync_dir(&self.root.join("volumes"))?;
        }
        let bytes = serde_json::to_vec(record).map_err(io::Error::other)?;
        replace(&dir.join(RECORD), &bytes)
    }

    /// Forget a volume that never became ready.
    pub fn discard(&self, id: &VolumeId) -> io::Result<()> {
        remove_if_present(fs::remove_dir_all(self.volume_dir(id)))?;
        self.remove_mount_dir(id)?;
        sync_dir(&self.root.join("volumes"))
    }

    pub fn store_key(&self, id: &VolumeId, master: &[u8; 32], key: &[u8]) -> Result<(), String> {
        let sealed = cognia_secrets::secret_store::seal_envelope(master, &namespace(id), key)?;
        replace(&self.volume_dir(id).join(KEY), &sealed).map_err(|e| e.to_string())
    }

    pub fn load_key(&self, id: &VolumeId, master: &[u8; 32]) -> Result<VolumeKey, String> {
        let sealed = fs::read(self.volume_dir(id).join(KEY)).map_err(|e| e.to_string())?;
        cognia_secrets::secret_store::open_envelope(master, &namespace(id), &sealed)
            .map(Zeroizing::new)
    }

    /// Overwrite, then delete. Absent is fine: a crash may have come between
    /// this and the record that says so.
    pub fn delete_key(&self, id: &VolumeId) -> io::Result<()> {
        let path = self.volume_dir(id).join(KEY);
        match OpenOptions::new().write(true).open(&path) {
            Ok(mut file) => {
                let length = usize::try_from(file.metadata()?.len()).unwrap_or(0);
                file.write_all(&vec![0; length])?;
                file.sync_all()?;
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        }
        fs::remove_file(&path)?;
        sync_dir(&self.volume_dir(id))
    }

    /// Take the empty mount point away. A desktop's container names it, and
    /// must fail to start rather than write to the Host's disk in its place.
    pub fn remove_mount_dir(&self, id: &VolumeId) -> io::Result<()> {
        remove_if_present(fs::remove_dir(self.mount_dir(id)))
    }

    pub fn delete_image(&self, id: &VolumeId) -> io::Result<()> {
        remove_if_present(fs::remove_file(self.image(id)))?;
        sync_dir(&self.volume_dir(id))
    }
}

/// Binds a sealed key to its volume, so one volume's key file put in another's
/// place is refused.
fn namespace(id: &VolumeId) -> String {
    format!("cognia-member-volume/{id}")
}

fn remove_if_present(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let staged = path.with_extension("staged");
    remove_if_present(fs::remove_file(&staged))?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&staged)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(&staged, path)?;
    sync_dir(path.parent().expect("a file in a volume directory"))
}

fn sync_dir(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

fn restrict(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn id(digit: char) -> VolumeId {
        VolumeId::try_from(digit.to_string().repeat(32)).unwrap()
    }

    fn record() -> Record {
        Record {
            phase: Phase::Ready,
            size_mib: 64,
            created_at_ms: 1,
            destroyed_at_ms: None,
            key_slots_erased: false,
        }
    }

    #[test]
    fn an_id_cannot_leave_its_directory() {
        for raw in [
            "",
            "..",
            &"A".repeat(32),
            &"a".repeat(33),
            &format!("../{}", "a".repeat(29)),
        ] {
            assert!(VolumeId::try_from(raw.to_string()).is_err(), "{raw}");
        }
    }

    #[test]
    fn a_key_opens_only_its_own_volume_under_its_own_master_key() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        for id in [id('a'), id('b')] {
            journal.write(&id, &record()).unwrap();
        }
        journal.store_key(&id('a'), &[1; 32], b"secret").unwrap();
        assert_eq!(*journal.load_key(&id('a'), &[1; 32]).unwrap(), b"secret");
        assert!(journal.load_key(&id('a'), &[2; 32]).is_err());
        let volumes = dir.path().join("volumes");
        fs::copy(
            volumes.join("a".repeat(32)).join(KEY),
            volumes.join("b".repeat(32)).join(KEY),
        )
        .unwrap();
        assert!(journal.load_key(&id('b'), &[1; 32]).is_err());

        journal.delete_key(&id('a')).unwrap();
        journal.delete_key(&id('a')).unwrap();
        assert!(journal.load_key(&id('a'), &[1; 32]).is_err());
    }

    #[test]
    fn records_survive_and_strangers_are_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        journal.write(&id('a'), &record()).unwrap();
        fs::create_dir(dir.path().join("volumes/lost+found")).unwrap();
        assert_eq!(journal.ids().unwrap(), [id('a')]);
        assert_eq!(journal.read(&id('a')).unwrap(), Some(record()));
        assert_eq!(journal.read(&id('b')).unwrap(), None);
        journal.discard(&id('a')).unwrap();
        assert!(journal.ids().unwrap().is_empty());
    }
}
