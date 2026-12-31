//! Recognise a process that another program started, and end it with everything
//! it started.
//!
//! A pid alone names a process only while it runs: afterwards the system hands
//! the number out again. A pid with its start time names one process.

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sysinfo::{Pid, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};

/// Seconds two readings of one process's start time may differ by. Linux
/// derives it from the boot time, which it rounds.
const START_TIME_SLACK_SECS: u64 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessIdentity {
    pub pid: u32,
    /// Seconds since the Unix epoch.
    pub started_at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessState {
    Running,
    /// No process has the pid.
    Gone,
    /// The pid belongs to another process now.
    Replaced,
}

impl ProcessIdentity {
    /// The process that has `pid` now, if any. One that has ended does not
    /// count, also while its exit status waits for a parent to read it.
    pub fn of(pid: u32) -> Option<Self> {
        inspect(pid, |process| process.start_time()).map(|started_at| Self { pid, started_at })
    }

    pub fn state(&self) -> ProcessState {
        match Self::of(self.pid) {
            None => ProcessState::Gone,
            Some(now) if now.started_at.abs_diff(self.started_at) <= START_TIME_SLACK_SECS => {
                ProcessState::Running
            }
            Some(_) => ProcessState::Replaced,
        }
    }
}

/// The parent of the running process `pid`.
pub fn parent_of(pid: u32) -> Option<u32> {
    inspect(pid, |process| process.parent().map(Pid::as_u32)).flatten()
}

fn inspect<T>(pid: u32, read: impl Fn(&sysinfo::Process) -> T) -> Option<T> {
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
        .map(read)
}

/// How often to look whether a signal has worked.
const POLL: Duration = Duration::from_millis(20);

/// A process that leads a process group of its own, noted while it ran.
///
/// The leader can end before the rest of its group. While anything is left in
/// the group the system does not give its number away, so a member that is not
/// younger than the last time the group was known proves that it is the same one.
///
/// Windows has no groups. There it is the leader with the tree below it, which
/// can only be found while the leader runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessGroup {
    leader: ProcessIdentity,
    known_until: u64,
}

impl ProcessGroup {
    /// The group that the running process `pid` leads. `None` for 0 and 1: as the
    /// number of a group, `kill` takes them for the caller's own group and for
    /// every process there is.
    pub fn led_by(pid: u32) -> Option<Self> {
        if pid <= 1 {
            return None;
        }
        ProcessIdentity::of(pid).map(|leader| Self {
            leader,
            known_until: seconds_now(),
        })
    }

    pub fn leader(&self) -> ProcessIdentity {
        self.leader
    }

    /// Whoever would have reported the end of the group was there until now.
    pub fn known_until_now(&mut self) {
        self.known_until = seconds_now();
    }

    /// Whether nothing of the group runs any more.
    pub fn is_gone(&self) -> bool {
        match self.leader.state() {
            ProcessState::Running => false,
            // Its number was free to be given away.
            ProcessState::Replaced => true,
            ProcessState::Gone => !group_members(self.leader.pid).iter().any(|member| {
                member.pid != self.leader.pid
                    && member.started_at <= self.known_until + START_TIME_SLACK_SECS
            }),
        }
    }

    /// Ask the group to end, end it by force after `ask`, and wait up to
    /// `confirm` for that to have worked. Returns whether nothing of it runs any
    /// more. Blocks the thread.
    pub fn end(&self, ask: Duration, confirm: Duration) -> bool {
        #[cfg(unix)]
        return self.end_with(ask, confirm, |pid, signal| {
            // SAFETY: a plain syscall.
            unsafe { libc::kill(pid, signal) == 0 }
        });
        #[cfg(windows)]
        {
            // There is no way to ask; `taskkill` waits for its own end only.
            let _ = ask;
            if self.is_gone() {
                return true;
            }
            crate::process_probe::terminate_windows_process_tree(self.leader.pid);
            self.wait_until_gone(confirm)
        }
    }

    #[cfg(unix)]
    fn end_with(
        &self,
        ask: Duration,
        confirm: Duration,
        kill: impl Fn(libc::pid_t, libc::c_int) -> bool,
    ) -> bool {
        for (signal, wait) in [(libc::SIGTERM, ask), (libc::SIGKILL, confirm)] {
            if self.is_gone() {
                return true;
            }
            // The number still belongs to this group.
            let pid = self.leader.pid as libc::pid_t;
            if !kill(-pid, signal) && self.leader.state() == ProcessState::Running {
                // It does not lead a group after all.
                kill(pid, signal);
            }
            if self.wait_until_gone(wait) {
                return true;
            }
        }
        false
    }

    fn wait_until_gone(&self, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        loop {
            if self.is_gone() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(POLL);
        }
    }
}

fn seconds_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// The processes of group `pgid` that run now.
fn group_members(pgid: u32) -> Vec<ProcessIdentity> {
    group_member_pids(pgid)
        .into_iter()
        .filter_map(ProcessIdentity::of)
        .collect()
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn group_member_pids(pgid: u32) -> Vec<u32> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let pid = entry.file_name().to_str()?.parse::<u32>().ok()?;
            // A process that ends meanwhile has no such file any more. The
            // fields after the command in parentheses are: state ppid pgrp ...
            let stat = std::fs::read_to_string(entry.path().join("stat")).ok()?;
            let group = stat[stat.rfind(')')? + 1..].split_whitespace().nth(2)?;
            (group.parse::<u32>().ok()? == pgid).then_some(pid)
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn group_member_pids(pgid: u32) -> Vec<u32> {
    let mut pids = vec![0 as libc::pid_t; 1024];
    let size = std::mem::size_of_val(pids.as_slice()) as libc::c_int;
    // SAFETY: the buffer is as large as the size that is passed with it.
    let count =
        unsafe { libc::proc_listpgrppids(pgid as libc::pid_t, pids.as_mut_ptr().cast(), size) };
    pids.truncate(usize::try_from(count).unwrap_or(0));
    pids.into_iter()
        .filter_map(|pid| u32::try_from(pid).ok().filter(|pid| *pid > 0))
        .collect()
}

/// Members cannot be listed here, so only the leader counts.
#[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
fn group_member_pids(_pgid: u32) -> Vec<u32> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ASK: Duration = Duration::from_millis(300);
    const CONFIRM: Duration = Duration::from_secs(5);

    #[test]
    fn a_process_is_recognised_by_pid_and_start_time() {
        let own = ProcessIdentity::of(std::process::id()).unwrap();
        assert_eq!(own.state(), ProcessState::Running);
        let earlier = ProcessIdentity {
            started_at: own.started_at - 60,
            ..own
        };
        assert_eq!(earlier.state(), ProcessState::Replaced);
        assert!(parent_of(std::process::id()).is_some());
    }

    #[test]
    fn numbers_that_stand_for_many_processes_lead_no_group() {
        assert_eq!(ProcessGroup::led_by(0), None);
        assert_eq!(ProcessGroup::led_by(1), None);
    }

    #[cfg(unix)]
    mod unix {
        use super::*;
        use std::io::{BufRead, BufReader};
        use std::os::unix::process::CommandExt;
        use std::process::{Child, Command, Stdio};

        /// A shell in its own group that starts a process which ignores SIGTERM,
        /// prints its pid, and then does `then`.
        fn group(then: &str) -> (Child, u32) {
            let script = format!(
                "/bin/sh -c \"trap '' TERM; echo \\$\\$; while :; do sleep 0.05; done\" & {then}"
            );
            let mut child = Command::new("/bin/sh")
                .args(["-c", &script])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .process_group(0)
                .spawn()
                .unwrap();
            let mut line = String::new();
            BufReader::new(child.stdout.take().unwrap())
                .read_line(&mut line)
                .unwrap();
            (child, line.trim().parse().unwrap())
        }

        fn wait_for(what: &str, done: impl Fn() -> bool) {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !done() {
                assert!(Instant::now() < deadline, "{what}");
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        #[test]
        fn ends_a_group_whose_member_ignores_the_first_signal() {
            let (mut child, member) = group("wait");
            let group = ProcessGroup::led_by(child.id()).unwrap();
            assert_eq!(parent_of(child.id()), Some(std::process::id()));
            assert_eq!(parent_of(member), Some(child.id()));
            assert!(!group.is_gone());
            // The leader's status is read meanwhile, as its parent would do.
            let reaper = std::thread::spawn(move || child.wait().unwrap());
            assert!(group.end(ASK, CONFIRM));
            assert!(ProcessIdentity::of(member).is_none());
            assert!(group.is_gone());
            reaper.join().unwrap();
        }

        #[test]
        fn ends_what_is_left_after_the_leader_has_ended() {
            let (mut child, member) = group("read line");
            let group = ProcessGroup::led_by(child.id()).unwrap();
            drop(child.stdin.take());
            child.wait().unwrap();
            assert_eq!(group.leader().state(), ProcessState::Gone);
            assert!(ProcessIdentity::of(member).is_some());
            assert!(!group.is_gone());
            assert!(group.end(ASK, CONFIRM));
            wait_for("the member ended", || ProcessIdentity::of(member).is_none());
        }

        #[test]
        fn never_signals_a_group_that_is_not_the_recorded_one() {
            let (mut child, member) = group("read line");
            let running = ProcessGroup::led_by(child.id()).unwrap();
            // The number was given to another process.
            let mut replaced = running;
            replaced.leader.started_at -= 60;
            assert!(replaced.is_gone());
            assert!(replaced.end(ASK, CONFIRM));
            // Its leader has ended too, and what is left is younger than the
            // last time the recorded group was seen.
            drop(child.stdin.take());
            child.wait().unwrap();
            let mut forgotten = running;
            forgotten.known_until -= 60;
            assert!(forgotten.is_gone());
            assert!(forgotten.end(ASK, CONFIRM));
            assert!(ProcessIdentity::of(member).is_some());
            assert!(running.end(ASK, CONFIRM));
        }

        #[test]
        fn a_group_that_does_not_end_in_time_is_reported() {
            let (mut child, member) = group("wait");
            let group = ProcessGroup::led_by(child.id()).unwrap();
            // Signals that have no effect.
            let sent = std::cell::RefCell::new(Vec::new());
            let brief = Duration::from_millis(30);
            assert!(!group.end_with(brief, brief, |pid, signal| {
                sent.borrow_mut().push((pid, signal));
                true
            }));
            let leader = -(child.id() as libc::pid_t);
            assert_eq!(
                sent.into_inner(),
                [(leader, libc::SIGTERM), (leader, libc::SIGKILL)]
            );
            assert!(group.end(ASK, CONFIRM));
            assert!(ProcessIdentity::of(member).is_none());
            child.wait().unwrap();
        }
    }
}
