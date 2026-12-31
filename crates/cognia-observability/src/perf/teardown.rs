//! The end of all child processes when the application ends.
//!
//! Every kind is told to stop at the same time, so one that does not answer
//! costs the others nothing. What still runs after that is ended here by its
//! pid. A process that is not confirmed to be gone even then is saved, and the
//! next start lists it for the user to stop.

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use cognia_core::process_group::ProcessGroup;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::task::JoinSet;
use tokio::time::{timeout, timeout_at, Instant};

use super::{ManagedProcess, ManagedStatus, ManagedSubsystem};

/// Prefix of the id of a row for a process an earlier run has left.
const LEFT_ID_PREFIX: &str = "left:";

/// A process that was told to stop and may still run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftProcess {
    pub subsystem: ManagedSubsystem,
    pub name: String,
    pub detail: Option<String>,
    pub group: ProcessGroup,
}

impl LeftProcess {
    fn of(row: ManagedProcess) -> Option<Self> {
        Some(Self {
            group: ProcessGroup::led_by(row.pid?)?,
            subsystem: row.subsystem,
            name: row.name,
            detail: row.detail,
        })
    }

    fn pid(&self) -> u32 {
        self.group.leader().pid
    }

    fn row(&self) -> ManagedProcess {
        ManagedProcess {
            subsystem: self.subsystem,
            id: format!("{LEFT_ID_PREFIX}{}", self.pid()),
            name: self.name.clone(),
            pid: Some(self.pid()),
            status: ManagedStatus::Unconfirmed,
            can_kill: true,
            can_restart: false,
            detail: self.detail.clone(),
        }
    }
}

/// How long each step may take. Together they are the longest an end lasts.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// For a kind to list its processes, before and after its stop.
    pub list: Duration,
    /// For all kinds to stop, listing included.
    pub stop: Duration,
    /// For a process that is left to end when it is asked to.
    pub ask: Duration,
    /// For one that was forced to.
    pub confirm: Duration,
}

pub const LIMITS: Limits = Limits {
    list: Duration::from_secs(1),
    stop: Duration::from_secs(11),
    ask: Duration::from_millis(500),
    confirm: Duration::from_millis(1500),
};

type Reply<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The owners of the processes.
pub trait ProcessKinds: Send + Sync + 'static {
    /// The processes of `kind` that this module may end by their pid.
    fn list(&self, kind: ManagedSubsystem) -> Reply<'_, Vec<ManagedProcess>>;
    /// Stop everything of `kind`. An error says what may still run.
    fn stop(&self, kind: ManagedSubsystem) -> Reply<'_, Result<(), String>>;
}

type Noted = Arc<Mutex<HashMap<u32, LeftProcess>>>;

/// Stop all `kinds` together, and everything in `earlier` again. Returns what
/// may still run. No kind may start a process any more when this is called.
pub async fn stop_all(
    owners: Arc<dyn ProcessKinds>,
    kinds: &[ManagedSubsystem],
    earlier: Vec<LeftProcess>,
    limits: Limits,
) -> Vec<LeftProcess> {
    let deadline = Instant::now() + limits.stop;
    let noted: Noted = Arc::new(Mutex::new(
        earlier.into_iter().map(|left| (left.pid(), left)).collect(),
    ));
    let mut stops = JoinSet::new();
    for kind in kinds.iter().copied() {
        let owners = Arc::clone(&owners);
        let noted = Arc::clone(&noted);
        // A task of its own, because some of them block their thread.
        stops.spawn(async move {
            note(&noted, owners.as_ref(), kind, limits.list).await;
            let stopped = owners.stop(kind).await;
            // What came up while the stop waited for it, and what the kind
            // itself could not end.
            note(&noted, owners.as_ref(), kind, limits.list).await;
            (kind, stopped)
        });
    }
    let mut waiting = kinds.to_vec();
    while let Ok(Some(stop)) = timeout_at(deadline, stops.join_next()).await {
        match stop {
            Ok((kind, stopped)) => {
                waiting.retain(|other| *other != kind);
                match stopped {
                    Ok(()) => log::info!("stopped managed subsystem: {kind:?}"),
                    Err(left) => log::warn!("managed subsystem {kind:?} may still run: {left}"),
                }
            }
            Err(error) => log::warn!("the stop of a managed subsystem failed: {error}"),
        }
    }
    if !waiting.is_empty() {
        log::warn!("these managed subsystems did not stop in time: {waiting:?}");
    }
    // They may still finish while the rest is ended.
    stops.detach_all();
    let noted: Vec<LeftProcess> = noted.lock().values().cloned().collect();
    end_all(noted, limits).await
}

async fn note(noted: &Noted, owners: &dyn ProcessKinds, kind: ManagedSubsystem, limit: Duration) {
    let rows = match timeout(limit, owners.list(kind)).await {
        Ok(rows) => rows,
        Err(_) => {
            log::warn!("managed subsystem {kind:?} did not list its processes");
            return;
        }
    };
    let found = rows.into_iter().filter_map(LeftProcess::of);
    noted.lock().extend(found.map(|left| (left.pid(), left)));
}

/// End `processes` by their pid. Returns those that are not confirmed to be gone.
async fn end_all(processes: Vec<LeftProcess>, limits: Limits) -> Vec<LeftProcess> {
    let mut ends = JoinSet::new();
    for process in processes {
        ends.spawn_blocking(move || {
            if process.group.is_gone() {
                return None;
            }
            log::warn!(
                "{:?} process {} ({}) still runs and is ended now",
                process.subsystem,
                process.pid(),
                process.name
            );
            let gone = process.group.end(limits.ask, limits.confirm);
            (!gone).then_some(process)
        });
    }
    let mut left = Vec::new();
    while let Some(end) = ends.join_next().await {
        left.extend(end.ok().flatten());
    }
    left
}

/// The processes that earlier runs of the application have left, and the file
/// that remembers them.
pub struct LeftProcesses {
    file: PathBuf,
    left: Mutex<Vec<LeftProcess>>,
}

impl LeftProcesses {
    /// Those in `file` that still run.
    pub fn load(file: PathBuf) -> Self {
        let left = read(&file).unwrap_or_else(|error| {
            log::warn!("the list of processes that were left is unreadable: {error}");
            Vec::new()
        });
        let left = Self {
            file,
            left: Mutex::new(left),
        };
        left.forget_ended();
        left
    }

    pub fn rows(&self) -> Vec<ManagedProcess> {
        self.forget_ended();
        self.left.lock().iter().map(LeftProcess::row).collect()
    }

    pub fn list(&self) -> Vec<LeftProcess> {
        self.left.lock().clone()
    }

    /// Whether `id` is the id of a row of this list.
    pub fn is_id(id: &str) -> bool {
        id.starts_with(LEFT_ID_PREFIX)
    }

    /// Stop the process a row names. Fine when it has ended in the meantime.
    pub async fn stop(&self, id: &str) -> Result<(), String> {
        let wanted: Vec<LeftProcess> = {
            let left = self.left.lock();
            left.iter()
                .filter(|process| process.row().id == id)
                .cloned()
                .collect()
        };
        let still = end_all(wanted, LIMITS).await;
        self.forget_ended();
        match still.first() {
            None => Ok(()),
            Some(process) => Err(format!("process {} still runs", process.pid())),
        }
    }

    /// Replace the list by what the end of this run has left.
    pub fn replace(&self, left: Vec<LeftProcess>) -> io::Result<()> {
        let mut current = self.left.lock();
        *current = left;
        write(&self.file, &current)
    }

    fn forget_ended(&self) {
        let mut left = self.left.lock();
        let before = left.len();
        left.retain(|process| !process.group.is_gone());
        if left.len() != before {
            if let Err(error) = write(&self.file, &left) {
                log::warn!("the list of processes that were left was not saved: {error}");
            }
        }
    }
}

fn read(file: &Path) -> io::Result<Vec<LeftProcess>> {
    match std::fs::read(file) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

fn write(file: &Path, left: &[LeftProcess]) -> io::Result<()> {
    if left.is_empty() {
        return match std::fs::remove_file(file) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        };
    }
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let bytes = serde_json::to_vec(left)?;
    cognia_core::fs_atomic::atomic_write_private_without_backup(file, &bytes, "tmp")
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command};

    const QUICK: Limits = Limits {
        list: Duration::from_millis(200),
        stop: Duration::from_millis(1500),
        ask: Duration::from_millis(100),
        confirm: Duration::from_secs(5),
    };

    /// What one kind does when it is told to stop.
    #[derive(Clone, Copy, PartialEq)]
    enum Stop {
        Works,
        /// Its processes stay.
        Fails,
        NeverReturns,
        BlocksItsThread,
        Panics,
    }

    struct Kind {
        stop: Stop,
        child: Mutex<Child>,
    }

    struct Owners(HashMap<u32, Kind>);

    fn key(kind: ManagedSubsystem) -> u32 {
        kind as u32
    }

    fn sleeper() -> Child {
        Command::new("/bin/sleep")
            .arg("60")
            .process_group(0)
            .spawn()
            .unwrap()
    }

    fn row(kind: ManagedSubsystem, pid: u32) -> ManagedProcess {
        ManagedProcess {
            subsystem: kind,
            id: "id".into(),
            name: "sleep".into(),
            pid: Some(pid),
            status: ManagedStatus::Running,
            can_kill: true,
            can_restart: false,
            detail: None,
        }
    }

    impl ProcessKinds for Owners {
        fn list(&self, kind: ManagedSubsystem) -> Reply<'_, Vec<ManagedProcess>> {
            Box::pin(async move { vec![row(kind, self.0[&key(kind)].child.lock().id())] })
        }

        fn stop(&self, kind: ManagedSubsystem) -> Reply<'_, Result<(), String>> {
            Box::pin(async move {
                let kind = &self.0[&key(kind)];
                match kind.stop {
                    Stop::Works => {
                        let mut child = kind.child.lock();
                        child.kill().unwrap();
                        child.wait().unwrap();
                        Ok(())
                    }
                    Stop::Fails => Err("it did not work".into()),
                    Stop::NeverReturns => std::future::pending().await,
                    Stop::BlocksItsThread => {
                        std::thread::sleep(Duration::from_secs(4));
                        Ok(())
                    }
                    Stop::Panics => panic!("the stop failed"),
                }
            })
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_kind_that_does_not_stop_holds_up_no_other_and_is_ended_anyway() {
        use ManagedSubsystem::*;
        let cases = [
            (ChatSidecar, Stop::NeverReturns),
            (Tunnel, Stop::BlocksItsThread),
            (PluginHost, Stop::Fails),
            (AcpTerminal, Stop::Panics),
            (CodeServer, Stop::Works),
        ];
        let kinds: Vec<ManagedSubsystem> = cases.iter().map(|(kind, _)| *kind).collect();
        let owners = Arc::new(Owners(
            cases
                .iter()
                .map(|(kind, stop)| {
                    let child = Mutex::new(sleeper());
                    (key(*kind), Kind { stop: *stop, child })
                })
                .collect(),
        ));
        let mut earlier = sleeper();
        let left_before = LeftProcess::of(row(McpServer, earlier.id())).unwrap();

        let started = Instant::now();
        let left = stop_all(owners.clone(), &kinds, vec![left_before.clone()], QUICK).await;
        let took = started.elapsed();
        assert!(took < Duration::from_secs(4), "{took:?}");
        assert_eq!(left, vec![]);
        assert!(left_before.group.is_gone());
        earlier.wait().unwrap();
        for (kind, _) in cases {
            let mut child = owners.0[&key(kind)].child.lock();
            assert_eq!(ProcessGroup::led_by(child.id()), None, "{kind:?}");
            child.wait().unwrap();
        }
    }

    #[tokio::test]
    async fn what_was_left_is_listed_by_the_next_run_until_it_ends() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("cognia").join("unconfirmed-processes.json");
        let mut child = sleeper();
        let process = LeftProcess::of(row(ManagedSubsystem::CodeServer, child.id())).unwrap();

        let this_run = LeftProcesses::load(file.clone());
        assert!(this_run.rows().is_empty());
        this_run.replace(vec![process.clone()]).unwrap();

        let next_run = LeftProcesses::load(file.clone());
        let rows = next_run.rows();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, ManagedStatus::Unconfirmed);
        assert!(LeftProcesses::is_id(&rows[0].id));
        assert!(!LeftProcesses::is_id("vscode:acme.tools"));

        let reaper = std::thread::spawn(move || child.wait().unwrap());
        next_run.stop(&rows[0].id).await.unwrap();
        reaper.join().unwrap();
        assert!(next_run.rows().is_empty());
        assert!(!file.exists());
        // It is gone, which is what was asked for.
        next_run.stop(&rows[0].id).await.unwrap();
    }

    #[test]
    fn a_process_that_has_ended_or_a_broken_file_lists_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("unconfirmed-processes.json");
        let mut child = sleeper();
        let process = LeftProcess::of(row(ManagedSubsystem::Tunnel, child.id())).unwrap();
        LeftProcesses::load(file.clone())
            .replace(vec![process])
            .unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(LeftProcesses::load(file.clone()).rows().is_empty());
        assert!(!file.exists());

        std::fs::write(&file, "{").unwrap();
        assert!(LeftProcesses::load(file).rows().is_empty());
    }

    #[test]
    fn a_row_without_a_process_of_its_own_is_not_noted() {
        let mut listener = row(ManagedSubsystem::McpServer, 0);
        listener.pid = None;
        assert_eq!(LeftProcess::of(listener), None);
    }
}
