//! A directory that is about to go away: nothing starts in it, and what runs in
//! it ends first.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Serialize;

use super::{PersistentProcesses, ProcessReason, ProcessRecord, ProcessRefusal};

/// Keeps every start in or below a directory out until it is dropped.
#[must_use]
pub struct RootHold {
    processes: Arc<PersistentProcesses>,
    root: PathBuf,
}

impl RootHold {
    fn new(processes: &Arc<PersistentProcesses>, root: &Path) -> Self {
        let root = real_path(root);
        processes.held_roots.lock().push(root.clone());
        Self {
            processes: Arc::clone(processes),
            root,
        }
    }

    fn is_below(&self, record: &ProcessRecord) -> bool {
        real_path(Path::new(&record.key.root)).starts_with(&self.root)
    }

    fn if_idle(self) -> Result<Self, StillRunning> {
        let processes: Vec<RunningProcess> = self
            .processes
            .list()
            .iter()
            .filter(|record| self.is_below(record) && self.processes.occupies(record))
            .map(|record| RunningProcess {
                label: record.label.clone(),
                pid: record.pid,
            })
            .collect();
        if processes.is_empty() {
            Ok(self)
        } else {
            Err(StillRunning { processes })
        }
    }

    /// Drop the records, the output and the agreements given for the directory.
    /// Only once its files are gone: until then the user may keep it after all.
    pub fn forget(self) {
        let mut roots: BTreeSet<String> = self
            .processes
            .list()
            .into_iter()
            .filter(|record| self.is_below(record))
            .map(|record| record.key.root)
            .collect();
        roots.insert(self.root.to_string_lossy().into_owned());
        self.processes.forget_where(|record| self.is_below(record));
        for root in roots {
            let revoked = self
                .processes
                .store()
                .revoke_process_approvals(None, None, Some(&root));
            if let Err(error) = revoked {
                log::warn!("persistent processes: agreements for {root} stay: {error}");
            }
        }
    }
}

impl Drop for RootHold {
    fn drop(&mut self) {
        let mut held = self.processes.held_roots.lock();
        if let Some(index) = held.iter().position(|root| *root == self.root) {
            held.swap_remove(index);
        }
    }
}

impl PersistentProcesses {
    /// Stop everything in or below a directory and keep new starts out of it.
    /// `Err` names what may still run there: the directory has to stay, and a
    /// second call tries to stop it again.
    pub async fn hold_root(self: &Arc<Self>, root: &Path) -> Result<RootHold, StillRunning> {
        let hold = RootHold::new(self, root);
        self.stop_where(Some(ProcessReason::OwnerRemoved), |record| {
            hold.is_below(record)
        })
        .await;
        hold.if_idle()
    }

    /// The directories in which something runs or may still run.
    pub fn roots_in_use(&self) -> Vec<PathBuf> {
        self.list()
            .into_iter()
            .filter(|record| self.occupies(record))
            .map(|record| PathBuf::from(record.key.root))
            .collect()
    }

    /// Keep new starts out of a directory in which nothing runs. `Err` when
    /// something does: this stops nothing.
    pub fn claim_idle_root(self: &Arc<Self>, root: &Path) -> Result<RootHold, StillRunning> {
        RootHold::new(self, root).if_idle()
    }

    /// Refuses a start in a directory that is about to go away. The caller
    /// stores the start before it releases `held`, so that a hold taken in
    /// between finds it.
    pub(super) fn refuse_held(held: &[PathBuf], root: &str) -> Result<(), ProcessRefusal> {
        let root = real_path(Path::new(root));
        if held.iter().any(|held| root.starts_with(held)) {
            return Err(ProcessRefusal::new(
                ProcessReason::OwnerRemoved,
                format!("{} is being removed", root.display()),
            ));
        }
        Ok(())
    }
}

/// A process that keeps its directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RunningProcess {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

/// A directory cannot be removed, because the end of these processes could not
/// be confirmed. The text is what a client receives and parses
/// (`lib/task-workspace/processes-still-running.ts`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{}: {}", StillRunning::CODE, serde_json::json!(processes))]
pub struct StillRunning {
    pub processes: Vec<RunningProcess>,
}

impl StillRunning {
    pub const CODE: &'static str = "processes_still_running";
}

/// The path without links, also for a directory that is already gone: its
/// parents say what the rest of the path means.
fn real_path(path: &Path) -> PathBuf {
    let mut missing = Vec::new();
    let mut existing = path;
    loop {
        if let Ok(real) = existing.canonicalize() {
            return missing
                .iter()
                .rev()
                .fold(real, |path, name| path.join(name));
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                missing.push(name);
                existing = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}
