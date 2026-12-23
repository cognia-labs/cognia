//! Recognises the process a job started, across a restart of the host.
//!
//! A pid alone does not: once its process is gone the system hands the number
//! out again. A pid with its start time names one process.

use sysinfo::{Pid, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};

/// Seconds two readings of one process's start time may differ by. Linux
/// derives it from the boot time, which it rounds.
const START_TIME_SLACK_SECS: u64 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ProcessIdentity {
    pub(crate) pid: u32,
    /// Seconds since the Unix epoch.
    pub(crate) started_at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProcessState {
    Running,
    /// No process has the pid.
    Gone,
    /// The pid belongs to another process now.
    Replaced,
}

impl ProcessIdentity {
    /// The process that has `pid` now, if any.
    pub(crate) fn of(pid: u32) -> Option<Self> {
        start_time(pid).map(|started_at| Self { pid, started_at })
    }

    pub(crate) fn state(&self) -> ProcessState {
        match start_time(self.pid) {
            None => ProcessState::Gone,
            Some(now) if now.abs_diff(self.started_at) <= START_TIME_SLACK_SECS => {
                ProcessState::Running
            }
            Some(_) => ProcessState::Replaced,
        }
    }

    /// Whether this is a process other than the calling one, and still runs.
    pub(crate) fn is_another_running_process(&self) -> bool {
        self.pid != std::process::id() && self.state() == ProcessState::Running
    }
}

/// What names a job's process, and the host process that owns it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct JobProcess {
    /// Seconds since the Unix epoch. The pid is the job row's.
    pub(crate) started_at: u64,
    pub(crate) host: ProcessIdentity,
}

/// When the process with `pid` started. `None` once it has ended, also while
/// its exit status waits for a parent to read it.
fn start_time(pid: u32) -> Option<u64> {
    let target = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[target]),
        true,
        ProcessRefreshKind::nothing(),
    );
    system
        .process(target)
        .filter(|process| {
            !matches!(
                process.status(),
                ProcessStatus::Zombie | ProcessStatus::Dead
            )
        })
        .map(sysinfo::Process::start_time)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_process_is_recognised_by_pid_and_start_time() {
        let own = ProcessIdentity::of(std::process::id()).unwrap();
        assert_eq!(own.state(), ProcessState::Running);
        let earlier = ProcessIdentity {
            started_at: own.started_at - 60,
            ..own
        };
        assert_eq!(earlier.state(), ProcessState::Replaced);
        assert!(!own.is_another_running_process());
    }

    #[cfg(unix)]
    #[test]
    fn an_ended_process_is_gone_even_before_it_is_reaped() {
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "exec sleep 30"])
            .spawn()
            .unwrap();
        let process = ProcessIdentity::of(child.id()).unwrap();
        assert_eq!(process.state(), ProcessState::Running);
        assert!(process.is_another_running_process());
        child.kill().unwrap();
        for _ in 0..200 {
            if process.state() == ProcessState::Gone {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(process.state(), ProcessState::Gone);
        assert!(!process.is_another_running_process());
        child.wait().unwrap();
        assert_eq!(process.state(), ProcessState::Gone);
    }
}
