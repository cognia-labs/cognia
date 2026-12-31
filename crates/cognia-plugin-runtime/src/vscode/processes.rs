//! The processes extension hosts start: language servers and protocol servers.
//!
//! A host gives each of them a process group of its own and ends them when it
//! stops. One that crashes or is killed cannot, so it reports every start and
//! every end, and what is still noted when the host is gone is ended here.

use std::time::Duration;

use cognia_core::process_group::{parent_of, ProcessGroup};
use futures_util::future::join_all;
use parking_lot::Mutex;
use serde_json::Value;

/// How long a process may take to end when it is asked to.
const ASK: Duration = Duration::from_millis(500);
/// How long to wait for the end of one that was forced to.
const CONFIRM: Duration = Duration::from_secs(1);
/// The longest [`LeftProcesses::end`] takes.
pub(super) const END_LIMIT: Duration = ASK.saturating_add(CONFIRM);

struct Started {
    group: ProcessGroup,
    /// The host has reported the end of the leader. Something else of the group
    /// may still have been running then.
    ended: bool,
}

/// What one running host has started.
pub(super) struct StartedProcesses {
    host: u32,
    started: Vec<Started>,
}

impl StartedProcesses {
    pub fn new(host: u32) -> Self {
        Self {
            host,
            started: Vec::new(),
        }
    }

    /// Note a report of the host. Returns whether `method` is one.
    pub fn note(&mut self, method: &str, params: Option<&Value>) -> bool {
        let started = match method {
            "host:processStarted" => true,
            "host:processEnded" => false,
            _ => return false,
        };
        let pid = params
            .and_then(|params| params.get("pid"))
            .and_then(Value::as_u64)
            .and_then(|pid| u32::try_from(pid).ok());
        if let Some(pid) = pid {
            if started {
                self.add(pid);
            } else {
                self.mark_ended(pid);
            }
        }
        true
    }

    fn add(&mut self, pid: u32) {
        // An extension shares the output of its host and can write anything
        // there. Only a child of the host may be ended in its name.
        if parent_of(pid) != Some(self.host) {
            return;
        }
        if let Some(group) = ProcessGroup::led_by(pid) {
            self.started
                .retain(|other| other.group.leader() != group.leader());
            self.started.push(Started {
                group,
                ended: false,
            });
        }
    }

    fn mark_ended(&mut self, pid: u32) {
        for started in &mut self.started {
            if started.group.leader().pid == pid && !started.ended {
                started.group.known_until_now();
                started.ended = true;
            }
        }
        // What the host was still ending at the last report is gone by now.
        self.started
            .retain(|started| !started.ended || !started.group.is_gone());
    }

    /// The host has ended: everything it had not reported as ended was running
    /// until now.
    pub fn take(&mut self) -> Vec<ProcessGroup> {
        std::mem::take(&mut self.started)
            .into_iter()
            .map(|mut started| {
                if !started.ended {
                    started.group.known_until_now();
                }
                started.group
            })
            .collect()
    }
}

/// A process that did not end, or of which that is not known.
#[derive(Debug, Clone)]
pub(super) struct LeftProcess {
    pub extension_id: String,
    pub group: ProcessGroup,
}

/// Processes of ended hosts that are still to be stopped.
#[derive(Default)]
pub(super) struct LeftProcesses(Mutex<Vec<LeftProcess>>);

impl LeftProcesses {
    /// End `processes`. Those that are not confirmed to be gone are kept for the
    /// next attempt. Returns whether all are gone.
    pub async fn end(&self, processes: Vec<LeftProcess>) -> bool {
        let attempts = processes.into_iter().map(|process| async move {
            let group = process.group;
            let gone = tokio::task::spawn_blocking(move || group.end(ASK, CONFIRM)).await;
            (process, gone.unwrap_or(false))
        });
        let mut all_gone = true;
        for (process, gone) in join_all(attempts).await {
            self.note(process, gone);
            all_gone &= gone;
        }
        all_gone
    }

    pub(super) fn note(&self, process: LeftProcess, gone: bool) {
        let mut left = self.0.lock();
        left.retain(|other| other.group.leader() != process.group.leader());
        if !gone {
            log::warn!(
                "process {} of VS Code extension {} did not stop",
                process.group.leader().pid,
                process.extension_id
            );
            left.push(process);
        }
    }

    /// Try those again that `wanted` picks. `None` when it picks none.
    pub async fn retry(&self, wanted: impl Fn(&LeftProcess) -> bool) -> Option<bool> {
        let again: Vec<LeftProcess> = {
            let left = self.0.lock();
            left.iter()
                .filter(|process| wanted(process))
                .cloned()
                .collect()
        };
        if again.is_empty() {
            return None;
        }
        Some(self.end(again).await)
    }

    /// Those that still run.
    pub fn list(&self) -> Vec<LeftProcess> {
        let mut left = self.0.lock();
        left.retain(|process| !process.group.is_gone());
        left.clone()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use cognia_core::process_group::ProcessIdentity;
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command};

    fn started(child: &Child) -> Value {
        serde_json::json!({ "pid": child.id() })
    }

    fn sleeper() -> Child {
        Command::new("/bin/sleep")
            .arg("60")
            .process_group(0)
            .spawn()
            .unwrap()
    }

    #[test]
    fn only_a_child_of_the_host_is_noted_and_only_while_it_runs() {
        let mut child = sleeper();
        let report = started(&child);

        let mut other_host = StartedProcesses::new(1);
        assert!(other_host.note("host:processStarted", Some(&report)));
        assert!(other_host.take().is_empty());

        let mut host = StartedProcesses::new(std::process::id());
        assert!(!host.note("lsp:state", Some(&report)));
        for params in [None, Some(serde_json::json!({ "pid": -1 }))] {
            assert!(host.note("host:processStarted", params.as_ref()));
        }
        // Reported twice, it is still one process.
        assert!(host.note("host:processStarted", Some(&report)));
        assert!(host.note("host:processStarted", Some(&report)));
        assert_eq!(host.started.len(), 1);

        child.kill().unwrap();
        child.wait().unwrap();
        assert!(host.note("host:processEnded", Some(&report)));
        assert!(host.take().is_empty());
    }

    #[tokio::test]
    async fn a_process_that_does_not_end_is_kept_until_it_does() {
        let mut child = sleeper();
        let pid = child.id();
        let left = LeftProcesses::default();
        let process = LeftProcess {
            extension_id: "acme.tools".into(),
            group: ProcessGroup::led_by(pid).unwrap(),
        };
        // Two attempts failed.
        left.note(process.clone(), false);
        left.note(process, false);
        assert_eq!(left.list().len(), 1);
        assert_eq!(left.retry(|other| other.extension_id == "x").await, None);
        let reaper = std::thread::spawn(move || child.wait().unwrap());
        assert_eq!(
            left.retry(|other| other.extension_id == "acme.tools").await,
            Some(true)
        );
        assert!(left.list().is_empty());
        assert!(ProcessIdentity::of(pid).is_none());
        reaper.join().unwrap();
    }
}
