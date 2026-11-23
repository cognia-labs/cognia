//! Files of the native startup policy — ADR-0260.
//!
//! Two files sit next to `recovery-state.json` in the installation's
//! `diagnostics/recovery/` directory:
//!
//! - `startup-policy.json`: the policy. Written under an exclusive lock on
//!   `startup-policy.lock`, through a synced temp file and a rename, mode 0600,
//!   owned by the account that owns the directory. A file that exists but
//!   cannot be trusted is reported, never silently replaced: the boot then
//!   holds every user plugin and every replay, and a person sets it aside.
//! - `plugin-activations.ndjson`: one line per plugin activation start and
//!   finish. Appended without a sync: a mark has to survive the *process* that
//!   wrote it crashing or being killed, which the kernel's page cache already
//!   guarantees, and a sync per activation would put the disk on the boot path.
//!   A torn last line is skipped on read.

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::startup_policy::{
    attribute_failed_boot, latest_boot_id, ActivationMark, LaunchOverrides, PluginHoldState,
    PolicyRequestError, StartupDecision, StartupPolicy, UnreadableReason,
};

pub const POLICY_FILE: &str = "startup-policy.json";
const POLICY_TEMP: &str = "startup-policy.json.tmp";
const LOCK_FILE: &str = "startup-policy.lock";
pub const ACTIVATION_LOG_FILE: &str = "plugin-activations.ndjson";
/// How long a writer waits for another writer before giving up.
pub const LOCK_WAIT: Duration = Duration::from_secs(5);
const LOCK_POLL: Duration = Duration::from_millis(20);

#[derive(Debug, thiserror::Error)]
pub enum StartupPolicyError {
    #[error("startup policy i/o failed at {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("startup policy cannot be trusted: {0:?}")]
    Unreadable(UnreadableReason),
    #[error("another writer holds the startup policy lock")]
    Busy,
    #[error("startup policy changed: expected revision {expected}, found {current}")]
    RevisionConflict { expected: u64, current: u64 },
    #[error(transparent)]
    Request(#[from] PolicyRequestError),
}

fn io_error(path: &Path, source: std::io::Error) -> StartupPolicyError {
    StartupPolicyError::Io {
        path: path.display().to_string(),
        source,
    }
}

/// What reading the policy found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyLoad {
    /// No file: a normal boot with nothing held.
    Missing,
    Loaded(StartupPolicy),
    Unreadable(UnreadableReason),
}

impl PolicyLoad {
    /// The policy to act on, or why there is none to trust. A missing file is
    /// an empty policy.
    pub fn into_policy(self) -> Result<StartupPolicy, UnreadableReason> {
        match self {
            Self::Missing => Ok(StartupPolicy::default()),
            Self::Loaded(policy) => Ok(policy),
            Self::Unreadable(reason) => Err(reason),
        }
    }
}

/// Owns `startup-policy.json` in one directory.
#[derive(Debug, Clone)]
pub struct StartupPolicyStore {
    dir: PathBuf,
}

impl StartupPolicyStore {
    pub fn new(dir: impl AsRef<Path>) -> Self {
        Self {
            dir: dir.as_ref().to_path_buf(),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join(POLICY_FILE)
    }

    /// Read the policy without taking the lock. A reader may see the state
    /// just before or just after a concurrent write, never a torn one.
    pub fn load(&self) -> PolicyLoad {
        let path = self.path();
        let raw = match fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == ErrorKind::NotFound => return PolicyLoad::Missing,
            Err(error) => {
                return PolicyLoad::Unreadable(UnreadableReason::Io {
                    message: error.to_string(),
                })
            }
        };
        if let Some(reason) = self.untrusted(&path) {
            return PolicyLoad::Unreadable(reason);
        }
        match serde_json::from_str::<StartupPolicy>(&raw) {
            Ok(policy) => PolicyLoad::Loaded(policy),
            Err(error) => PolicyLoad::Unreadable(UnreadableReason::Parse {
                message: error.to_string(),
            }),
        }
    }

    /// Apply `change` under the lock and write the result when it changed the
    /// revision. `expected_revision` makes the write conditional on the policy
    /// a person was shown. An untrusted file is refused, not overwritten.
    pub fn update<T>(
        &self,
        expected_revision: Option<u64>,
        change: impl FnOnce(&mut StartupPolicy) -> Result<T, PolicyRequestError>,
    ) -> Result<(T, StartupPolicy), StartupPolicyError> {
        fs::create_dir_all(&self.dir).map_err(|error| io_error(&self.dir, error))?;
        let _lock = self.lock()?;
        let mut policy = self
            .load()
            .into_policy()
            .map_err(StartupPolicyError::Unreadable)?;
        if let Some(expected) = expected_revision {
            if expected != policy.revision {
                return Err(StartupPolicyError::RevisionConflict {
                    expected,
                    current: policy.revision,
                });
            }
        }
        let before = policy.revision;
        let value = change(&mut policy)?;
        if policy.revision != before {
            self.write(&policy)?;
        }
        Ok((value, policy))
    }

    /// Move an untrusted policy file aside so the next boot starts from an
    /// empty policy. A person's repair action, never automatic. Returns where
    /// the file went, or `None` when there was nothing to move.
    pub fn set_aside(&self, at: i64) -> Result<Option<PathBuf>, StartupPolicyError> {
        let _lock = self.lock()?;
        let path = self.path();
        if !path.exists() {
            return Ok(None);
        }
        let target = self.dir.join(format!("{POLICY_FILE}.set-aside-{at}"));
        fs::rename(&path, &target).map_err(|error| io_error(&path, error))?;
        sync_dir(&self.dir)?;
        Ok(Some(target))
    }

    fn write(&self, policy: &StartupPolicy) -> Result<(), StartupPolicyError> {
        let temp = self.dir.join(POLICY_TEMP);
        let final_path = self.path();
        let encoded = serde_json::to_vec_pretty(policy).map_err(|error| {
            io_error(&final_path, std::io::Error::new(ErrorKind::InvalidData, error))
        })?;
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp).map_err(|error| io_error(&temp, error))?;
        self.own(&file, &temp)?;
        file.write_all(&encoded)
            .map_err(|error| io_error(&temp, error))?;
        file.sync_all().map_err(|error| io_error(&temp, error))?;
        drop(file);
        fs::rename(&temp, &final_path).map_err(|error| io_error(&final_path, error))?;
        sync_dir(&self.dir)
    }

    fn lock(&self) -> Result<File, StartupPolicyError> {
        fs::create_dir_all(&self.dir).map_err(|error| io_error(&self.dir, error))?;
        let path = self.dir.join(LOCK_FILE);
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = match options.open(&path) {
            Ok(file) => {
                self.own(&file, &path)?;
                file
            }
            // A lock file another account created: a shared lock on a
            // read-only descriptor still excludes it.
            Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                File::open(&path).map_err(|error| io_error(&path, error))?
            }
            Err(error) => return Err(io_error(&path, error)),
        };
        let deadline = Instant::now() + LOCK_WAIT;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(file),
                Err(std::fs::TryLockError::WouldBlock) => {
                    if Instant::now() >= deadline {
                        return Err(StartupPolicyError::Busy);
                    }
                    std::thread::sleep(LOCK_POLL);
                }
                Err(std::fs::TryLockError::Error(error)) => return Err(io_error(&path, error)),
            }
        }
    }

    /// Give a file this process created to the directory's owner. Root runs
    /// `cognia-server recovery` against a service account's data directory;
    /// without this the service would find a root-owned policy and refuse it.
    #[cfg(unix)]
    fn own(&self, file: &File, path: &Path) -> Result<(), StartupPolicyError> {
        use std::os::unix::fs::MetadataExt;
        let dir = fs::metadata(&self.dir).map_err(|error| io_error(&self.dir, error))?;
        let meta = file.metadata().map_err(|error| io_error(path, error))?;
        if meta.uid() != dir.uid() {
            std::os::unix::fs::fchown(file, Some(dir.uid()), Some(dir.gid()))
                .map_err(|error| io_error(path, error))?;
        }
        Ok(())
    }

    #[cfg(not(unix))]
    fn own(&self, _file: &File, _path: &Path) -> Result<(), StartupPolicyError> {
        Ok(())
    }

    /// Why an existing policy file cannot be trusted, if it cannot.
    #[cfg(unix)]
    fn untrusted(&self, path: &Path) -> Option<UnreadableReason> {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = match fs::metadata(path) {
            Ok(meta) => meta,
            Err(error) => {
                return Some(UnreadableReason::Io {
                    message: error.to_string(),
                })
            }
        };
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o022 != 0 {
            return Some(UnreadableReason::InsecurePermissions { mode });
        }
        match fs::metadata(&self.dir) {
            Ok(dir) if dir.uid() != meta.uid() => Some(UnreadableReason::WrongOwner {
                file_uid: meta.uid(),
                expected_uid: dir.uid(),
            }),
            Ok(_) => None,
            Err(error) => Some(UnreadableReason::Io {
                message: error.to_string(),
            }),
        }
    }

    #[cfg(not(unix))]
    fn untrusted(&self, _path: &Path) -> Option<UnreadableReason> {
        None
    }
}

fn sync_dir(dir: &Path) -> Result<(), StartupPolicyError> {
    #[cfg(unix)]
    File::open(dir)
        .and_then(|handle| handle.sync_all())
        .map_err(|error| io_error(dir, error))?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

/// Owns `plugin-activations.ndjson` in one directory.
#[derive(Debug, Clone)]
pub struct ActivationLog {
    path: PathBuf,
}

impl ActivationLog {
    pub fn new(dir: impl AsRef<Path>) -> Self {
        Self {
            path: dir.as_ref().join(ACTIVATION_LOG_FILE),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Append one mark as a single write. See the module docs for why there is
    /// no sync.
    pub fn append(&self, mark: &ActivationMark) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut line = serde_json::to_vec(mark)
            .map_err(|error| std::io::Error::new(ErrorKind::InvalidData, error))?;
        line.push(b'\n');
        let mut options = OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&self.path)?.write_all(&line)
    }

    /// Every readable mark, in order. Lines that do not parse (a torn tail, a
    /// foreign writer) are skipped.
    pub fn read(&self) -> Vec<ActivationMark> {
        let Ok(raw) = fs::read_to_string(&self.path) else {
            return Vec::new();
        };
        raw.lines()
            .filter(|line| !line.trim().is_empty())
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    /// Start a new process's log. The previous process's marks have been
    /// attributed by then.
    pub fn reset(&self) -> std::io::Result<()> {
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}

/// The policy and the activation log of one installation, with the boot
/// sequence both hosts follow:
///
/// 1. [`begin_process`](Self::begin_process) at process start: if the previous
///    process ended unhealthily, its last boot's unfinished activations become
///    suspects; then the log starts over.
/// 2. [`begin_boot`](Self::begin_boot) before any plugin loads: the decision
///    for this boot, with its one-shots claimed.
/// 3. [`mark`](Self::mark) around each plugin activation.
/// 4. [`reached_ready`](Self::reached_ready) once every admitted plugin has
///    activated: the one-shots this boot claimed are consumed.
///
/// A boot that fails inside a living process (a hung renderer, a killed Brain)
/// calls [`attribute_failed_boot`](Self::attribute_failed_boot) with its id.
#[derive(Debug, Clone)]
pub struct StartupPolicyRuntime {
    store: StartupPolicyStore,
    log: ActivationLog,
}

impl StartupPolicyRuntime {
    pub fn new(dir: impl AsRef<Path>) -> Self {
        Self {
            store: StartupPolicyStore::new(dir.as_ref()),
            log: ActivationLog::new(dir.as_ref()),
        }
    }

    pub fn store(&self) -> &StartupPolicyStore {
        &self.store
    }

    pub fn log(&self) -> &ActivationLog {
        &self.log
    }

    pub fn begin_process(
        &self,
        previous_unhealthy: bool,
        at: i64,
    ) -> Result<Vec<(String, PluginHoldState)>, StartupPolicyError> {
        let held = if previous_unhealthy {
            self.attribute_failed_boot(None, at)?
        } else {
            Vec::new()
        };
        self.log
            .reset()
            .map_err(|error| io_error(self.log.path(), error))?;
        Ok(held)
    }

    /// Record the unfinished activations of `boot_id` (or of the last boot in
    /// the log) as suspects.
    pub fn attribute_failed_boot(
        &self,
        boot_id: Option<&str>,
        at: i64,
    ) -> Result<Vec<(String, PluginHoldState)>, StartupPolicyError> {
        let marks = self.log.read();
        let Some(boot_id) = boot_id.or_else(|| latest_boot_id(&marks)) else {
            return Ok(Vec::new());
        };
        let boot_id = boot_id.to_string();
        self.store
            .update(None, |policy| {
                Ok(attribute_failed_boot(policy, &marks, &boot_id, at))
            })
            .map(|(held, _)| held)
    }

    /// The decision for `boot_id`. An untrusted policy yields the minimal
    /// decision; a write failure still answers from what was read, because
    /// refusing to boot over a disk error is worse than a one-shot applied
    /// twice.
    pub fn begin_boot(&self, boot_id: &str, overrides: &LaunchOverrides, at: i64) -> StartupDecision {
        match self
            .store
            .update(None, |policy| Ok(policy.claim_for_boot(boot_id, overrides, at)))
        {
            Ok((decision, _)) => decision,
            Err(StartupPolicyError::Unreadable(reason)) => {
                StartupDecision::minimal(boot_id, reason, overrides)
            }
            Err(error) => {
                log::warn!("startup policy: claiming boot {boot_id} failed: {error}");
                match self.store.load() {
                    PolicyLoad::Unreadable(reason) => {
                        StartupDecision::minimal(boot_id, reason, overrides)
                    }
                    load => load
                        .into_policy()
                        .unwrap_or_default()
                        .decision(boot_id, overrides),
                }
            }
        }
    }

    pub fn mark(&self, mark: &ActivationMark) -> std::io::Result<()> {
        self.log.append(mark)
    }

    pub fn reached_ready(&self, boot_id: &str, at: i64) -> Result<bool, StartupPolicyError> {
        self.store
            .update(None, |policy| Ok(policy.consume_boot(boot_id, at)))
            .map(|(consumed, _)| consumed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::startup_policy::{
        ActivationPhase, PolicyActor, PolicyEntry, SafeBootReason, StartupMode,
    };
    use tempfile::TempDir;

    const T0: i64 = 1_790_000_000_000;

    fn person(at: i64) -> PolicyActor {
        PolicyActor::new(PolicyEntry::Cli, Some("max".into()), at)
    }

    fn mark(boot: &str, plugin: &str, phase: ActivationPhase) -> ActivationMark {
        ActivationMark {
            boot_id: boot.into(),
            plugin_id: plugin.into(),
            phase,
            at: T0,
            version: None,
            package_digest: None,
        }
    }

    #[test]
    fn a_missing_file_is_an_empty_policy() {
        let dir = TempDir::new().unwrap();
        let store = StartupPolicyStore::new(dir.path());
        assert_eq!(store.load(), PolicyLoad::Missing);
        assert_eq!(store.load().into_policy(), Ok(StartupPolicy::default()));
    }

    #[test]
    fn an_update_persists_and_an_unchanged_one_writes_nothing() {
        let dir = TempDir::new().unwrap();
        let store = StartupPolicyStore::new(dir.path());
        let (changed, policy) = store
            .update(None, |policy| {
                Ok(policy.enter_safe_boot(&person(T0), SafeBootReason::Operator))
            })
            .unwrap();
        assert!(changed);
        assert_eq!(store.load(), PolicyLoad::Loaded(policy.clone()));

        let before = fs::metadata(store.path()).unwrap().modified().unwrap();
        std::thread::sleep(Duration::from_millis(20));
        let (changed, _) = store
            .update(None, |policy| {
                Ok(policy.enter_safe_boot(&person(T0), SafeBootReason::Operator))
            })
            .unwrap();
        assert!(!changed);
        assert_eq!(fs::metadata(store.path()).unwrap().modified().unwrap(), before);
    }

    #[test]
    fn a_stale_expected_revision_is_a_conflict() {
        let dir = TempDir::new().unwrap();
        let store = StartupPolicyStore::new(dir.path());
        store
            .update(None, |policy| Ok(policy.skip_user_plugins_once(&person(T0))))
            .unwrap();
        let error = store
            .update(Some(0), |policy| Ok(policy.resume_replays(&person(T0))))
            .unwrap_err();
        assert!(matches!(
            error,
            StartupPolicyError::RevisionConflict {
                expected: 0,
                current: 1
            }
        ));
        assert!(store
            .update(Some(1), |policy| policy.release(&person(T0), "x"))
            .is_err());
    }

    #[test]
    fn a_request_error_writes_nothing() {
        let dir = TempDir::new().unwrap();
        let store = StartupPolicyStore::new(dir.path());
        let error = store
            .update(None, |policy| policy.release(&person(T0), "nothing"))
            .unwrap_err();
        assert!(matches!(error, StartupPolicyError::Request(_)));
        assert_eq!(store.load(), PolicyLoad::Missing);
    }

    #[test]
    fn a_corrupt_file_is_reported_and_never_overwritten() {
        let dir = TempDir::new().unwrap();
        let store = StartupPolicyStore::new(dir.path());
        write_private(&store.path(), "{ not json");
        assert!(matches!(
            store.load(),
            PolicyLoad::Unreadable(UnreadableReason::Parse { .. })
        ));
        let error = store
            .update(None, |policy| Ok(policy.skip_user_plugins_once(&person(T0))))
            .unwrap_err();
        assert!(matches!(error, StartupPolicyError::Unreadable(_)));
        assert_eq!(fs::read_to_string(store.path()).unwrap(), "{ not json");

        let runtime = StartupPolicyRuntime::new(dir.path());
        let decision = runtime.begin_boot("boot-1", &LaunchOverrides::default(), T0);
        assert_eq!(decision.mode, StartupMode::Minimal);
        assert!(decision.skip_user_plugins && decision.replays_held);

        let moved = store.set_aside(T0).unwrap().expect("moved");
        assert!(moved.exists());
        assert_eq!(store.load(), PolicyLoad::Missing);
        assert_eq!(store.set_aside(T0 + 1).unwrap(), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_group_writable_file_is_not_trusted() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new().unwrap();
        let store = StartupPolicyStore::new(dir.path());
        store
            .update(None, |policy| Ok(policy.skip_user_plugins_once(&person(T0))))
            .unwrap();
        let mode = fs::metadata(store.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "written private");
        fs::set_permissions(store.path(), fs::Permissions::from_mode(0o664)).unwrap();
        assert_eq!(
            store.load(),
            PolicyLoad::Unreadable(UnreadableReason::InsecurePermissions { mode: 0o664 })
        );
    }

    #[test]
    fn a_second_writer_waits_for_the_lock() {
        let dir = TempDir::new().unwrap();
        let store = StartupPolicyStore::new(dir.path());
        let held = store.lock().unwrap();
        let other = store.clone();
        let waiter = std::thread::spawn(move || {
            other.update(None, |policy| Ok(policy.skip_user_plugins_once(&person(T0))))
        });
        std::thread::sleep(Duration::from_millis(100));
        assert!(!waiter.is_finished(), "the writer waits while the lock is held");
        drop(held);
        let (changed, _) = waiter.join().unwrap().unwrap();
        assert!(changed);
    }

    #[test]
    fn concurrent_writers_lose_no_update() {
        let dir = TempDir::new().unwrap();
        let workers: Vec<_> = (0..8)
            .map(|i| {
                let store = StartupPolicyStore::new(dir.path());
                std::thread::spawn(move || {
                    for j in 0..10 {
                        let id = format!("p{i}-{j}");
                        store
                            .update(None, |policy| {
                                policy.skip_plugin_once(&person(T0), &id, Default::default(), "r")
                            })
                            .unwrap();
                    }
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
        let policy = StartupPolicyStore::new(dir.path())
            .load()
            .into_policy()
            .unwrap();
        assert_eq!(policy.plugins.len(), 80);
        assert_eq!(policy.revision, 80);
    }

    #[test]
    fn the_activation_log_skips_a_torn_tail() {
        let dir = TempDir::new().unwrap();
        let log = ActivationLog::new(dir.path());
        assert!(log.read().is_empty());
        log.append(&mark("b1", "a", ActivationPhase::Started)).unwrap();
        log.append(&mark("b1", "a", ActivationPhase::Finished)).unwrap();
        let mut file = OpenOptions::new().append(true).open(log.path()).unwrap();
        file.write_all(b"{\"bootId\":\"b1\",\"plug").unwrap();
        assert_eq!(log.read().len(), 2);
        log.reset().unwrap();
        log.reset().unwrap();
        assert!(log.read().is_empty());
    }

    #[test]
    fn a_crashed_process_names_its_suspect_and_the_next_boot_skips_it_once() {
        let dir = TempDir::new().unwrap();
        let runtime = StartupPolicyRuntime::new(dir.path());
        runtime.begin_process(false, T0).unwrap();
        let first = runtime.begin_boot("boot-1", &LaunchOverrides::default(), T0);
        assert!(first.plugins.is_empty());
        runtime.mark(&mark("boot-1", "good", ActivationPhase::Started)).unwrap();
        runtime.mark(&mark("boot-1", "good", ActivationPhase::Finished)).unwrap();
        runtime.mark(&mark("boot-1", "fault", ActivationPhase::Started)).unwrap();
        // The process dies here. The next one starts.
        let runtime = StartupPolicyRuntime::new(dir.path());
        let held = runtime.begin_process(true, T0 + 1).unwrap();
        assert_eq!(held, vec![("fault".to_string(), PluginHoldState::SkipOnce)]);
        assert!(runtime.log().read().is_empty(), "the log starts over");

        let second = runtime.begin_boot("boot-2", &LaunchOverrides::default(), T0 + 2);
        assert_eq!(second.plugins.len(), 1);
        assert_eq!(second.plugins[0].plugin_id, "fault");
        assert!(runtime.reached_ready("boot-2", T0 + 3).unwrap());
        let third = runtime.begin_boot("boot-3", &LaunchOverrides::default(), T0 + 4);
        assert!(third.plugins.is_empty(), "skip once is spent");
    }

    #[test]
    fn a_clean_process_start_blames_nobody() {
        let dir = TempDir::new().unwrap();
        let runtime = StartupPolicyRuntime::new(dir.path());
        runtime.mark(&mark("boot-1", "fault", ActivationPhase::Started)).unwrap();
        assert!(runtime.begin_process(false, T0).unwrap().is_empty());
        assert_eq!(runtime.store().load(), PolicyLoad::Missing);
    }

    #[test]
    fn a_failed_boot_inside_a_living_process_is_attributed_by_id() {
        let dir = TempDir::new().unwrap();
        let runtime = StartupPolicyRuntime::new(dir.path());
        runtime.mark(&mark("boot-1", "a", ActivationPhase::Started)).unwrap();
        runtime.mark(&mark("boot-1", "a", ActivationPhase::Finished)).unwrap();
        runtime.mark(&mark("boot-2", "hang", ActivationPhase::Started)).unwrap();
        assert!(runtime
            .attribute_failed_boot(Some("boot-1"), T0)
            .unwrap()
            .is_empty());
        assert_eq!(
            runtime.attribute_failed_boot(Some("boot-2"), T0).unwrap(),
            vec![("hang".to_string(), PluginHoldState::SkipOnce)]
        );
        assert!(runtime.attribute_failed_boot(None, T0).is_ok());
    }

    fn write_private(path: &Path, contents: &str) {
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .open(path)
            .unwrap()
            .write_all(contents.as_bytes())
            .unwrap();
    }
}
