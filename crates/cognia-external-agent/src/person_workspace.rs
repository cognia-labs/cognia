//! P6d persistent partition workspaces. Shared by admission, watchdog and purge.
use std::path::{Path, PathBuf};

/// The bounded walk is an admission and watchdog signal. Organization
/// execution also requires a dedicated, kernel-limited filesystem.
pub const PERSON_WORKSPACE_MAX_BYTES_ENV: &str = "COGNIA_PERSON_WORKSPACE_MAX_BYTES";
pub const PERSON_WORKSPACE_DEFAULT_MAX_BYTES: u64 = 5 * 1024 * 1024 * 1024;
pub const PERSON_WORKSPACE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);
pub const PERSON_WORKSPACE_ENTRY_LIMIT: usize = 100_000;

pub fn person_workspace_max_bytes_from(value: Option<&str>) -> Result<u64, String> {
    match value {
        None | Some("0") => Ok(PERSON_WORKSPACE_DEFAULT_MAX_BYTES),
        Some(value) => value.parse::<u64>().map(|n| if n == 0 { PERSON_WORKSPACE_DEFAULT_MAX_BYTES } else { n })
            .map_err(|_| format!("{PERSON_WORKSPACE_MAX_BYTES_ENV} must be an unsigned integer")),
    }
}
pub fn person_workspace_max_bytes() -> Result<u64, String> {
    match std::env::var(PERSON_WORKSPACE_MAX_BYTES_ENV) {
        Ok(value) => person_workspace_max_bytes_from(Some(&value)),
        Err(std::env::VarError::NotPresent) => person_workspace_max_bytes_from(None),
        Err(_) => Err(format!("{PERSON_WORKSPACE_MAX_BYTES_ENV} is not valid Unicode")),
    }
}

#[derive(Debug)]
pub enum PersonWorkspaceError { Mount, Unavailable, Quota { used_bytes: u64, max_bytes: u64 } }
impl PersonWorkspaceError {
    pub fn code(&self) -> &'static str { match self {
        Self::Mount => "workspace_mount_forbidden",
        Self::Unavailable => "person_workspace_unavailable",
        Self::Quota { .. } => "person_workspace_quota_exceeded",
    } }
}
fn person_account_valid(account: &str) -> bool {
    account.len() == 27 && account.starts_with("pb_")
        && account[3..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
#[derive(Clone, Debug, Eq, PartialEq)]
struct VolumeGeneration {
    org: String,
    epoch: u64,
    generation: u64,
}

static ACTIVE: std::sync::LazyLock<parking_lot::RwLock<std::collections::HashMap<String, VolumeGeneration>>> =
    std::sync::LazyLock::new(Default::default);

/// Only the fleet that validated the encrypted metadata can select a generation.
/// A launch receives no path or generation from the member.
pub fn register_person_volume(account: &str, org: &str, epoch: u64, generation: u64) -> Result<(), &'static str> {
    if !person_account_valid(account) || epoch == 0 || generation == 0 || org.is_empty() {
        return Err("person_partition_invalid");
    }
    let current = VolumeGeneration { org: org.into(), epoch, generation };
    let mut active = ACTIVE.write();
    if active.get(account).is_some_and(|old| old != &current) {
        return Err("person_partition_generation_conflict");
    }
    active.insert(account.into(), current);
    Ok(())
}

pub fn person_volume_generation(account: &str) -> Option<(u64, u64)> {
    ACTIVE.read().get(account).map(|m| (m.epoch, m.generation))
}

pub fn unregister_person_volume(account: &str, epoch: u64, generation: u64) {
    let mut active = ACTIVE.write();
    if active.get(account).is_some_and(|old| (old.epoch, old.generation) == (epoch, generation)) {
        active.remove(account);
    }
}

fn organization_host() -> bool {
    std::env::var_os("COGNIA_DEPLOYMENT_MODE").is_some_and(|mode| mode != "single-user")
        || std::env::var_os(crate::opaque_mount::PRIVATE_VOLUMES_DIR_ENV).is_some()
}

pub fn private_volume_root(policy: &crate::presets::SpawnPolicy) -> Result<PathBuf, PersonWorkspaceError> {
    let shared = policy.workspaces_dir().canonicalize().map_err(|_| PersonWorkspaceError::Unavailable)?;
    if !organization_host() {
        return Ok(shared.join(".private-volumes"));
    }
    let configured = std::env::var_os(crate::opaque_mount::PRIVATE_VOLUMES_DIR_ENV)
        .map(PathBuf::from).filter(|p| p.is_absolute()).ok_or(PersonWorkspaceError::Mount)?;
    let private = configured.canonicalize().map_err(|_| PersonWorkspaceError::Unavailable)?;
    if configured != private || !private.is_dir() || shared.starts_with(&private) || private.starts_with(&shared) {
        return Err(PersonWorkspaceError::Mount);
    }
    if let Some(dir) = std::env::var_os("COGNIA_WORKSPACE_ROOTS_DIR") {
        let root = std::fs::canonicalize(dir).map_err(|_| PersonWorkspaceError::Unavailable)?;
        if root.starts_with(&private) || private.starts_with(&root) { return Err(PersonWorkspaceError::Mount); }
    }
    Ok(private)
}

fn generation_path(policy: &crate::presets::SpawnPolicy, account: &str, scope: &VolumeGeneration)
    -> Result<PathBuf, PersonWorkspaceError> {
    use sha2::{Digest, Sha256};
    if !person_account_valid(account) || scope.epoch == 0 || scope.generation == 0 { return Err(PersonWorkspaceError::Mount); }
    let base = private_volume_root(policy)?;
    let org = hex::encode(Sha256::digest(scope.org.as_bytes()));
    let partition = format!("{account}_ep{}_gen{}", scope.epoch, scope.generation);
    Ok(base.join(org).join(partition).join("workspace"))
}

pub fn person_workspace_path(policy: &crate::presets::SpawnPolicy, account: &str) -> Result<PathBuf, PersonWorkspaceError> {
    let scope = ACTIVE.read().get(account).cloned();
    let scope = match scope {
        Some(scope) => scope,
        None if !organization_host() => VolumeGeneration { org: "local".into(), epoch: 1, generation: 1 },
        None => return Err(PersonWorkspaceError::Mount),
    };
    generation_path(policy, account, &scope)
}

/// A personal volume exports only its workspace leaf. The generation
/// directory above it owns the disk, so deletion can remove the leaf.
/// A shared project exports the whole dedicated filesystem.
fn storage_boundary(root: &Path, personal: bool) -> Result<&Path, PersonWorkspaceError> {
    if !personal { return Ok(root); }
    if root.file_name().is_none_or(|name| name != "workspace") {
        return Err(PersonWorkspaceError::Mount);
    }
    root.parent().ok_or(PersonWorkspaceError::Mount)
}

pub fn verify_workspace_storage(root: &Path, personal: bool, max_bytes: u64, max_inodes: u64)
    -> Result<(), PersonWorkspaceError> {
    if !root.is_dir() || root.canonicalize().ok().as_deref() != Some(root) {
        return Err(PersonWorkspaceError::Mount);
    }
    verify_storage_limit(storage_boundary(root, personal)?, max_bytes, max_inodes)
}

/// Match the opened descriptor to the kernel's mount table. A small shared
/// filesystem, an alias, or a submount would invalidate the per-root ceiling.
/// Only whole ext4 filesystems have been qualified for this deployment.
#[cfg(any(target_os = "linux", test))]
fn dedicated_device(mounts: &str, root: &Path, mount_id: u64) -> Result<(), PersonWorkspaceError> {
    use PersonWorkspaceError::Mount;
    let target = root.to_str().ok_or(Mount)?;
    // The Host owns this path. Reject names needing mountinfo escaping.
    if !root.is_absolute() || target == "/" || target.contains([' ', '\t', '\n', '\\']) {
        return Err(Mount);
    }
    let id = mount_id.to_string();
    let line = mounts.lines().find(|row| row.split_once(' ').is_some_and(|(key, _)| key == id))
        .ok_or(Mount)?;
    let (mount, fs) = line.split_once(" - ").ok_or(Mount)?;
    let mut fields = mount.split_ascii_whitespace();
    let device = fields.nth(2).ok_or(Mount)?;
    if fields.next() != Some("/") || fields.next() != Some(target) || !fs.starts_with("ext4 ") {
        return Err(Mount);
    }
    for row in mounts.lines() {
        let mut fields = row.split_ascii_whitespace();
        if fields.next() == Some(id.as_str()) { continue; }
        let dev = fields.nth(1).ok_or(Mount)?;
        let path = fields.nth(1).ok_or(Mount)?;
        if dev == device || Path::new(path).starts_with(root) { return Err(Mount); }
    }
    Ok(())
}

/// The provisioner records these identities outside the writable filesystems.
/// The canonical mount path encodes the partition and its generation. A quota
/// check alone cannot distinguish two members' equally sized volumes.
#[cfg(any(target_os = "linux", test))]
fn check_disk_inventory(data: &[u8], deployment: &str, root: &Path, actual: u64) -> Result<(), PersonWorkspaceError> {
    use std::collections::HashSet;
    use PersonWorkspaceError::Mount;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Inventory {
        deployment_id: String,
        volumes: Vec<Volume>,
    }
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Volume {
        path: String,
        fsid: String,
    }

    let inventory: Inventory = serde_json::from_slice(data).map_err(|_| Mount)?;
    if deployment.trim().is_empty() || inventory.deployment_id != deployment || actual == 0 {
        return Err(Mount);
    }
    let target = root.to_str().ok_or(Mount)?;
    let mut paths = HashSet::new();
    let mut ids = HashSet::new();
    let mut matched = false;
    for volume in &inventory.volumes {
        let id = volume.fsid.parse::<u64>().map_err(|_| Mount)?;
        let path = Path::new(&volume.path);
        if id == 0 || id.to_string() != volume.fsid || !ids.insert(id)
            || !path.is_absolute() || !paths.insert(path)
            || path.components().any(|part| part == std::path::Component::ParentDir)
        {
            return Err(Mount);
        }
        matched |= volume.path == target && actual == id;
    }
    matched.then_some(()).ok_or(Mount)
}

#[cfg(target_os = "linux")]
fn verify_disk_identity(root: &Path, actual: u64) -> Result<(), PersonWorkspaceError> {
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use PersonWorkspaceError::{Mount, Unavailable};

    const MAX_BYTES: u64 = 1024 * 1024;
    let deployment = std::env::var("COGNIA_DEPLOYMENT_ID").map_err(|_| Unavailable)?;
    let proofs = std::env::var_os("COGNIA_ISOLATION_PROOFS_DIR")
        .map(PathBuf::from).unwrap_or_else(|| "/run/cognia/proofs".into());
    if !proofs.is_absolute() || proofs.canonicalize().ok().as_deref() != Some(proofs.as_path())
        || proofs.starts_with(root) || root.starts_with(&proofs)
    {
        return Err(Mount);
    }
    let dir = proofs.metadata().map_err(|_| Unavailable)?;
    if !dir.is_dir() || dir.uid() != 0 || dir.mode() & 0o022 != 0 { return Err(Mount); }
    let file = std::fs::OpenOptions::new().read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(proofs.join("disks.json")).map_err(|_| Unavailable)?;
    let meta = file.metadata().map_err(|_| Unavailable)?;
    if !meta.is_file() || meta.uid() != 0 || meta.mode() & 0o022 != 0 || meta.len() > MAX_BYTES {
        return Err(Mount);
    }
    let mut data = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut data).map_err(|_| Unavailable)?;
    if data.len() as u64 > MAX_BYTES { return Err(Mount); }
    check_disk_inventory(&data, &deployment, root, actual)
}

/// The kernel enforces the total byte and inode limits of a dedicated disk.
/// Available space on a shared filesystem cannot prove member isolation.
#[cfg(target_os = "linux")]
pub fn verify_storage_limit(root: &Path, max_bytes: u64, max_inodes: u64) -> Result<(), PersonWorkspaceError> {
    use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
    let dir = std::fs::OpenOptions::new().read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root).map_err(|_| PersonWorkspaceError::Unavailable)?;
    let info = std::fs::read_to_string(format!("/proc/self/fdinfo/{}", dir.as_raw_fd()))
        .map_err(|_| PersonWorkspaceError::Unavailable)?;
    let id = info.lines().find_map(|line| line.strip_prefix("mnt_id:")?.trim().parse().ok())
        .ok_or(PersonWorkspaceError::Unavailable)?;
    let mounts = std::fs::read_to_string("/proc/self/mountinfo").map_err(|_| PersonWorkspaceError::Unavailable)?;
    dedicated_device(&mounts, root, id)?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: the opened directory lives through fstatvfs; read only on success.
    if unsafe { libc::fstatvfs(dir.as_raw_fd(), stats.as_mut_ptr()) } != 0 {
        return Err(PersonWorkspaceError::Unavailable);
    }
    let stats = unsafe { stats.assume_init() };
    verify_disk_identity(root, stats.f_fsid as u64)?;
    let bytes = (stats.f_blocks as u64).checked_mul(stats.f_frsize as u64).ok_or(PersonWorkspaceError::Unavailable)?;
    storage_capacity(bytes, stats.f_files as u64, max_bytes, max_inodes)
}
#[cfg(not(target_os = "linux"))]
pub fn verify_storage_limit(_: &Path, _: u64, _: u64) -> Result<(), PersonWorkspaceError> {
    Err(PersonWorkspaceError::Unavailable)
}

#[cfg(any(target_os = "linux", test))]
fn storage_capacity(bytes: u64, inodes: u64, max_bytes: u64, max_inodes: u64) -> Result<(), PersonWorkspaceError> {
    if bytes == 0 || inodes == 0 || bytes > max_bytes || inodes > max_inodes {
        return Err(PersonWorkspaceError::Unavailable);
    }
    Ok(())
}

fn person_private_directory(path: &Path) -> Result<(), PersonWorkspaceError> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)] {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(path) {
        Ok(()) => (),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(_) => return Err(PersonWorkspaceError::Unavailable),
    }
    let metadata = std::fs::symlink_metadata(path).map_err(|_| PersonWorkspaceError::Unavailable)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() { return Err(PersonWorkspaceError::Mount); }
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).map_err(|_| PersonWorkspaceError::Unavailable)?;
    }
    Ok(())
}

/// A tenant receives only the workspace leaf, never a partition parent.
pub fn person_workspace_prepare(policy: &crate::presets::SpawnPolicy, account: &str, cwd: Option<&str>, max: u64)
    -> Result<(PathBuf, PathBuf), PersonWorkspaceError> {
    std::fs::create_dir_all(policy.workspaces_dir()).map_err(|_| PersonWorkspaceError::Unavailable)?;
    let path = person_workspace_path(policy, account)?;
    let partition = path.parent().ok_or(PersonWorkspaceError::Mount)?;
    let org = partition.parent().ok_or(PersonWorkspaceError::Mount)?;
    if organization_host() {
        // Do not create or chmod an unverified path on the shared parent.
        verify_storage_limit(partition, max, PERSON_WORKSPACE_ENTRY_LIMIT as u64)?;
    } else {
        person_private_directory(&private_volume_root(policy)?)?;
        person_private_directory(org)?;
        person_private_directory(partition)?;
    }
    person_private_directory(&path)?;
    let root = path.canonicalize().map_err(|_| PersonWorkspaceError::Unavailable)?;
    if root != path { return Err(PersonWorkspaceError::Mount); }
    let cwd = person_workspace_cwd(&root, cwd)?;
    let used = person_workspace_usage(&root, PERSON_WORKSPACE_ENTRY_LIMIT)?;
    if used >= max { return Err(PersonWorkspaceError::Quota { used_bytes: used, max_bytes: max }); }
    Ok((root, cwd))
}
pub fn person_workspace_cwd(root: &Path, cwd: Option<&str>) -> Result<PathBuf, PersonWorkspaceError> {
    let requested = cwd.map(PathBuf::from).unwrap_or_else(|| root.into());
    let requested = if requested.is_absolute() { requested } else { root.join(requested) };
    let canonical = requested.canonicalize().map_err(|_| PersonWorkspaceError::Mount)?;
    if !canonical.is_dir() || !canonical.starts_with(root) { return Err(PersonWorkspaceError::Mount); }
    Ok(canonical)
}

/// Never follows symlinks (including directory symlinks). Fail closed when
/// the entry budget is exhausted or a tree cannot be measured. The DFS holds
/// at most one open iterator per depth, capped by the same budget.
pub fn person_workspace_usage(root: &Path, limit: usize) -> Result<u64, PersonWorkspaceError> {
    #[cfg(unix)] { return person_workspace_usage_unix(root, limit); }
    #[cfg(not(unix))] { person_workspace_usage_portable(root, limit) }
}

#[cfg(unix)]
fn person_workspace_usage_unix(root: &Path, limit: usize) -> Result<u64, PersonWorkspaceError> {
    use std::os::{fd::{AsRawFd, FromRawFd, OwnedFd}, unix::fs::OpenOptionsExt};
    fn walk(fd: std::os::fd::RawFd, left: &mut usize, used: &mut u64, depth: usize) -> Result<(), PersonWorkspaceError> {
        if depth > 128 { return Err(PersonWorkspaceError::Unavailable); }
        let copy = unsafe { libc::dup(fd) };
        if copy < 0 { return Err(PersonWorkspaceError::Unavailable); }
        let stream = unsafe { libc::fdopendir(copy) };
        if stream.is_null() { unsafe { libc::close(copy); } return Err(PersonWorkspaceError::Unavailable); }
        struct PersonDir(*mut libc::DIR);
        impl Drop for PersonDir { fn drop(&mut self) { unsafe { libc::closedir(self.0); } } }
        let stream = PersonDir(stream);
        loop {
            // Distinguish end of stream from an IO error. No await/thread hop
            // occurs between readdir and reading this thread's errno.
            #[cfg(target_os = "linux")] unsafe { *libc::__errno_location() = 0; }
            #[cfg(target_os = "macos")] unsafe { *libc::__error() = 0; }
            let entry = unsafe { libc::readdir(stream.0) };
            if entry.is_null() {
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                if std::io::Error::last_os_error().raw_os_error() != Some(0) { return Err(PersonWorkspaceError::Unavailable); }
                break;
            }
            let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) };
            if matches!(name.to_bytes(), b"." | b"..") { continue; }
            if *left == 0 { return Err(PersonWorkspaceError::Unavailable); }
            *left -= 1;
            let mut metadata = std::mem::MaybeUninit::<libc::stat>::uninit();
            if unsafe { libc::fstatat(fd, name.as_ptr(), metadata.as_mut_ptr(), libc::AT_SYMLINK_NOFOLLOW) } != 0 {
                if std::io::Error::last_os_error().kind() == std::io::ErrorKind::NotFound { continue; }
                return Err(PersonWorkspaceError::Unavailable);
            }
            let metadata = unsafe { metadata.assume_init() };
            if metadata.st_mode & libc::S_IFMT == libc::S_IFDIR {
                let child = unsafe { libc::openat(fd, name.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
                if child < 0 { return Err(PersonWorkspaceError::Unavailable); }
                let child = unsafe { OwnedFd::from_raw_fd(child) };
                walk(child.as_raw_fd(), left, used, depth + 1)?;
            } else { *used = used.saturating_add(metadata.st_size.max(0) as u64); }
        }
        Ok(())
    }
    let directory = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root).map_err(|_| PersonWorkspaceError::Unavailable)?;
    let mut used = 0;
    walk(directory.as_raw_fd(), &mut { limit }, &mut used, 0)?;
    Ok(used)
}

#[cfg(not(unix))]
fn person_workspace_usage_portable(root: &Path, limit: usize) -> Result<u64, PersonWorkspaceError> {
    let metadata = std::fs::symlink_metadata(root).map_err(|_| PersonWorkspaceError::Unavailable)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() { return Err(PersonWorkspaceError::Mount); }
    let mut stack = vec![std::fs::read_dir(root).map_err(|_| PersonWorkspaceError::Unavailable)?];
    let mut entries = 0usize;
    let mut used = 0u64;
    while let Some(directory) = stack.last_mut() {
        match directory.next() {
            None => { stack.pop(); }
            Some(entry) => {
                entries += 1;
                if entries > limit { return Err(PersonWorkspaceError::Unavailable); }
                let entry = entry.map_err(|_| PersonWorkspaceError::Unavailable)?;
                let metadata = std::fs::symlink_metadata(entry.path()).map_err(|_| PersonWorkspaceError::Unavailable)?;
                if metadata.is_dir() {
                    stack.push(std::fs::read_dir(entry.path()).map_err(|_| PersonWorkspaceError::Unavailable)?);
                } else { used = used.saturating_add(metadata.len()); }
            }
        }
    }
    Ok(used)
}

pub fn person_workspace_remove(policy: &crate::presets::SpawnPolicy, account: &str) -> Result<(), PersonWorkspaceError> {
    remove_workspace(person_workspace_path(policy, account)?)
}

/// Deletion is fenced to the generation durably marked by the fleet, even
/// when the same logical account is admitted again before a retry.
pub fn person_workspace_remove_generation(policy: &crate::presets::SpawnPolicy, account: &str, org: &str, epoch: u64, generation: u64)
    -> Result<(), PersonWorkspaceError> {
    if !policy.workspaces_dir().try_exists().map_err(|_| PersonWorkspaceError::Unavailable)? && !organization_host() {
        return Ok(());
    }
    let scope = VolumeGeneration { org: org.into(), epoch, generation };
    remove_workspace(generation_path(policy, account, &scope)?)
}

fn remove_workspace(path: PathBuf) -> Result<(), PersonWorkspaceError> {
    if organization_host() {
        // A missing leaf is idempotent only when the expected disk is online.
        let max = person_workspace_max_bytes().map_err(|_| PersonWorkspaceError::Unavailable)?;
        verify_storage_limit(storage_boundary(&path, true)?, max, PERSON_WORKSPACE_ENTRY_LIMIT as u64)?;
    }
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(PersonWorkspaceError::Unavailable),
        Ok(metadata) if metadata.file_type().is_symlink() => return Err(PersonWorkspaceError::Mount),
        _ => (),
    }
    let root = path.canonicalize().map_err(|_| PersonWorkspaceError::Unavailable)?;
    if root != path { return Err(PersonWorkspaceError::Mount); }
    std::fs::remove_dir_all(root).map_err(|_| PersonWorkspaceError::Unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;
    const ACCOUNT: &str = "pb_0123456789abcdef01234567";
    #[test]
    fn p6d_workspace_owner_cwd_quota_and_bounded_walk() {
        let temp = tempfile::tempdir().unwrap();
        let policy = crate::presets::SpawnPolicy::new(temp.path().into(), false);
        let (root, cwd) = person_workspace_prepare(&policy, ACCOUNT, None, 100).unwrap();
        assert_eq!(cwd, root);
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; assert_eq!(std::fs::metadata(&root).unwrap().permissions().mode() & 0o777, 0o700); }
        std::fs::create_dir(root.join("child")).unwrap();
        assert_eq!(person_workspace_cwd(&root, Some("child")).unwrap(), root.join("child"));
        assert!(person_workspace_cwd(&root, Some(temp.path().to_str().unwrap())).is_err());
        #[cfg(unix)] {
            std::os::unix::fs::symlink(temp.path(), root.join("escape")).unwrap();
            assert!(person_workspace_cwd(&root, Some("escape")).is_err());
            std::fs::remove_file(root.join("escape")).unwrap();
        }
        std::fs::write(root.join("child/file"), [0u8;100]).unwrap();
        assert_eq!(person_workspace_usage(&root, 10).unwrap(), 100);
        assert!(matches!(person_workspace_prepare(&policy, ACCOUNT, None, 100), Err(PersonWorkspaceError::Quota { used_bytes:100, max_bytes:100 })));
        assert!(person_workspace_usage(&root, 1).is_err());
        assert!(person_workspace_path(&policy, "../other").is_err());
        person_workspace_remove(&policy, ACCOUNT).unwrap();
        assert!(!root.exists());
    }
    #[test]
    fn generation_rejoin_cannot_be_erased_by_old_cleanup() {
        let temp = tempfile::tempdir().unwrap();
        let policy = crate::presets::SpawnPolicy::new(temp.path().into(), false);
        let account = "pb_ffeeddccbbaa998877665544";
        register_person_volume(account, "org", 1, 1).unwrap();
        let (first, _) = person_workspace_prepare(&policy, account, None, 100).unwrap();
        assert!(register_person_volume(account, "org", 2, 2).is_err());
        unregister_person_volume(account, 1, 1);
        register_person_volume(account, "org", 2, 2).unwrap();
        let (second, _) = person_workspace_prepare(&policy, account, None, 100).unwrap();
        assert_ne!(first, second);
        person_workspace_remove_generation(&policy, account, "org", 1, 1).unwrap();
        assert!(!first.exists() && second.exists());
        unregister_person_volume(account, 2, 2);
    }

    #[test]
    fn total_filesystem_limits_must_be_known_and_bounded() {
        assert!(storage_capacity(100, 5, 100, 5).is_ok());
        for (bytes, inodes) in [(0, 5), (100, 0), (101, 5), (100, 6)] {
            assert!(storage_capacity(bytes, inodes, 100, 5).is_err());
        }
    }

    #[test]
    fn disk_identity_survives_remount_but_rejects_swaps_reuse_and_ambiguous_records() {
        let root = Path::new("/private/a_ep2_gen1");
        let data = br#"{"deploymentId":"host","volumes":[{"path":"/private/a_ep2_gen1","fsid":"17"},{"path":"/private/b_ep2_gen1","fsid":"19"}]}"#;
        assert!(check_disk_inventory(data, "host", root, 17).is_ok());
        assert!(check_disk_inventory(data, "host", root, 19).is_err());
        assert!(check_disk_inventory(data, "host", root, 0).is_err());
        assert!(check_disk_inventory(data, "host", Path::new("/private/a_ep2_gen2"), 17).is_err());
        assert!(check_disk_inventory(data, "other", root, 17).is_err());
        assert!(check_disk_inventory(b"{}", "host", root, 17).is_err());
        let text = std::str::from_utf8(data).unwrap();
        for invalid in [text.replace("19", "17"), text.replace("19", "019"), text.replace("b_ep", "a_ep")] {
            assert!(check_disk_inventory(invalid.as_bytes(), "host", root, 17).is_err());
        }
    }

    #[test]
    fn finite_shared_or_redirected_storage_is_not_a_generation_limit() {
        let path = Path::new("/private/org/pb_ada_ep1_gen1");
        let good = "9 1 8:2 / /private/org/pb_ada_ep1_gen1 rw shared:2 - ext4 /dev/sda2 rw";
        let parent = "1 0 8:1 / /private rw - ext4 /dev/sda1 rw";
        let other = "11 1 8:3 / /private/org/pb_ada_ep1_gen10 rw - ext4 /dev/sda3 rw";
        assert!(dedicated_device(&format!("{parent}\n{good}\n{other}"), path, 9).is_ok());
        assert!(dedicated_device(parent, path, 1).is_err());
        assert!(dedicated_device(good, path, 8).is_err());
        assert!(dedicated_device(good, &path.join("workspace"), 9).is_err());
        assert!(dedicated_device(&good.replace(" / /", " /alias /"), path, 9).is_err());
        assert!(dedicated_device(&good.replace(" ext4 ", " overlay "), path, 9).is_err());
        for extra in [
            "11 1 8:2 / /private/org/pb_bob_ep1_gen1 rw - ext4 /dev/sda2 rw",
            "11 1 8:2 /old /workspace-roots/org/project rw - ext4 /dev/sda2 rw",
            "11 9 8:3 / /private/org/pb_ada_ep1_gen1/workspace rw - ext4 /dev/sda3 rw",
            "11 1 8:4 / /private/org/pb_ada_ep1_gen1 rw - ext4 /dev/sda4 rw",
        ] {
            assert!(dedicated_device(&format!("{good}\n{extra}"), path, 9).is_err());
        }
    }

    #[test]
    fn storage_check_tracks_the_exact_docker_mount_leaf() {
        let root = Path::new("/private/org/pb_ada_ep1_gen1");
        assert_eq!(storage_boundary(&root.join("workspace"), true).unwrap(), root);
        assert!(storage_boundary(&root.join("workspace/subdir"), true).is_err());
        let project = Path::new("/workspace-roots/org/project");
        assert_eq!(storage_boundary(project, false).unwrap(), project);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_real_temp_directory_on_the_shared_test_disk_is_refused_even_with_large_limits() {
        let dir = tempfile::tempdir().unwrap();
        assert!(verify_storage_limit(dir.path(), u64::MAX, u64::MAX).is_err());
    }

    #[test]
    fn p6d_workspace_cap_env_validation() {
        for value in [None, Some("0")] { assert_eq!(person_workspace_max_bytes_from(value).unwrap(), PERSON_WORKSPACE_DEFAULT_MAX_BYTES); }
        assert_eq!(person_workspace_max_bytes_from(Some("12")).unwrap(), 12);
        for value in ["", "-1", "1.5", "bad", "18446744073709551616"] { assert!(person_workspace_max_bytes_from(Some(value)).is_err()); }
    }
}
