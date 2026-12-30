//! What an agent has running on this machine besides itself.
//!
//! An agent that ends its turn may leave a command behind (a dev server, a
//! watcher) that goes on writing files. The renderer compares this list from
//! before and after a turn (`lib/ai/agent/external/host/turn-processes.ts`).
//! The Node host's answer is `cli/src/runtime/external/agent-processes.ts`; the
//! two decide alike.
//!
//! A detached command has lost its parent, so descent alone does not find it.
//! It is told by the mark in its environment. macOS hides the environment of
//! the programs it ships (`/bin/bash`, `sleep`), so an orphan that works in the
//! turn's directory counts as well.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use sysinfo::{ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System, UpdateKind};

/// Set on every agent process and inherited by what it starts.
pub const PROCESS_ENV: &str = "COGNIA_AGENT_PROCESS";

/// Names this host too: another Cognia may run an agent under the same id.
pub fn process_mark(id: &str) -> String {
    format!("{}/{id}", std::process::id())
}

/// Whether a process id belongs to the agent: its own, or `<agent id>:<suffix>`.
pub fn belongs_to(process_id: &str, agent_id: &str) -> bool {
    process_id
        .strip_prefix(agent_id)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
}

/// Whose processes to list.
#[derive(Debug, Clone, Default)]
pub struct AgentProcessQuery {
    pub agent_id: String,
    /// The directory it works in.
    pub workspace: Option<PathBuf>,
    /// Ids an earlier answer gave. One that still runs is listed, whatever
    /// became of its links.
    pub known: Vec<String>,
}

#[derive(Debug, Clone, Default)]
struct Row {
    pid: u32,
    parent: Option<u32>,
    marked: bool,
    known: bool,
    cwd: Option<PathBuf>,
}

/// The pids that belong to the agent, without its own processes `leaders`.
fn select(rows: &[Row], leaders: &[u32], workspace: Option<&Path>, host: u32) -> Vec<u32> {
    let alive: HashSet<u32> = rows.iter().map(|row| row.pid).collect();
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for row in rows {
        if let Some(parent) = row.parent {
            children.entry(parent).or_default().push(row.pid);
        }
    }
    let orphan = |row: &Row| match row.parent {
        // In a container this host can be pid 1, and then its own children
        // look orphaned.
        Some(1) if cfg!(unix) => host != 1,
        // Windows keeps the number of a parent that ended.
        Some(parent) => cfg!(windows) && !alive.contains(&parent),
        None => cfg!(windows),
    };
    let at_work = |row: &Row| matches!((workspace, &row.cwd), (Some(root), Some(cwd)) if cwd.starts_with(root));

    let mut seen: HashSet<u32> = leaders.iter().copied().collect();
    let mut found: Vec<u32> = leaders
        .iter()
        .filter_map(|leader| children.get(leader))
        .flatten()
        .copied()
        .chain(
            rows.iter()
                .filter(|row| row.marked || row.known || (orphan(row) && at_work(row)))
                .map(|row| row.pid),
        )
        .filter(|pid| seen.insert(*pid))
        .collect();
    // Grows while it runs: each one found brings what it started.
    let mut next = 0;
    while let Some(pid) = found.get(next).copied() {
        next += 1;
        found.extend(
            children
                .get(&pid)
                .into_iter()
                .flatten()
                .copied()
                .filter(|child| seen.insert(*child)),
        );
    }
    found
}

/// A pid alone is given out again after its process ended.
fn process_id(pid: u32, process: &sysinfo::Process) -> String {
    format!("{pid}@{}", started(pid, process))
}

/// Linux derives the start time from the boot time, which it rounds anew. The
/// clock ticks behind it stay the same.
#[cfg(target_os = "linux")]
fn started(pid: u32, process: &sysinfo::Process) -> u64 {
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|stat| {
            // `pid (name) state parent ...`; the name can hold spaces and brackets.
            let fields = stat.rsplit_once(')')?.1;
            fields.split_whitespace().nth(19)?.parse().ok()
        })
        .unwrap_or_else(|| process.start_time())
}

#[cfg(not(target_os = "linux"))]
fn started(_pid: u32, process: &sysinfo::Process) -> u64 {
    process.start_time()
}

/// Reads the process table. Blocks for some milliseconds.
pub(crate) fn list(query: &AgentProcessQuery, leaders: &[u32]) -> Vec<String> {
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .without_tasks()
            .with_environ(UpdateKind::Always)
            .with_cwd(UpdateKind::Always),
    );
    let mark = format!("{PROCESS_ENV}={}/", std::process::id());
    let known: HashMap<u32, &str> = query
        .known
        .iter()
        .filter_map(|id| Some((id.split_once('@')?.0.parse().ok()?, id.as_str())))
        .collect();
    let rows: Vec<Row> = system
        .processes()
        .iter()
        .filter(|(_, process)| {
            !matches!(
                process.status(),
                ProcessStatus::Zombie | ProcessStatus::Dead
            )
        })
        .map(|(pid, process)| {
            let pid = pid.as_u32();
            Row {
                pid,
                parent: process.parent().map(sysinfo::Pid::as_u32),
                marked: process.environ().iter().any(|entry| {
                    entry
                        .to_str()
                        .and_then(|entry| entry.strip_prefix(&mark))
                        .is_some_and(|id| belongs_to(id, &query.agent_id))
                }),
                known: known.get(&pid) == Some(&process_id(pid, process).as_str()),
                cwd: process.cwd().map(Path::to_owned),
            }
        })
        .collect();
    // The directory an agent is given can be a link; a process reports the real one.
    let workspace = query
        .workspace
        .as_deref()
        .map(|path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned()));
    select(&rows, leaders, workspace.as_deref(), std::process::id())
        .into_iter()
        .filter_map(|pid| {
            let process = system.process(sysinfo::Pid::from_u32(pid))?;
            Some(process_id(pid, process))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: u32 = 500;

    fn row(pid: u32, parent: u32) -> Row {
        Row {
            pid,
            parent: Some(parent),
            ..Row::default()
        }
    }

    fn selected(rows: &[Row]) -> Vec<u32> {
        select(rows, &[10], Some(Path::new("/repo")), HOST)
    }

    #[test]
    fn lists_what_the_agent_started_at_any_depth_and_not_the_agent() {
        let leader = Row {
            marked: true,
            ..row(10, HOST)
        };
        let rows = [leader, row(13, 12), row(12, 11), row(11, 10), row(20, 1)];
        assert_eq!(selected(&rows), [11, 12, 13]);
    }

    #[test]
    fn finds_a_detached_process_by_its_mark_or_id_with_what_it_started() {
        let marked = Row {
            marked: true,
            ..row(30, 1)
        };
        let known = Row {
            known: true,
            ..row(40, 1)
        };
        let rows = [row(10, HOST), marked, row(31, 30), known, row(50, 1)];
        assert_eq!(selected(&rows), [30, 40, 31]);
    }

    #[cfg(unix)]
    #[test]
    fn takes_an_orphan_only_when_it_works_in_the_workspace() {
        let at = |cwd: &str, parent| Row {
            cwd: Some(cwd.into()),
            ..row(30, parent)
        };
        for (cwd, found) in [
            ("/repo", true),
            ("/repo/web", true),
            ("/repo-other", false),
            ("/", false),
        ] {
            assert_eq!(selected(&[at(cwd, 1)]).len(), usize::from(found), "{cwd}");
        }
        // The person's own shell, started from a terminal.
        assert!(selected(&[row(29, 1), at("/repo", 29)]).is_empty());
        // As pid 1 this host is the parent of everything it starts itself.
        assert!(select(&[at("/repo", 1)], &[10], Some(Path::new("/repo")), 1).is_empty());
    }

    #[test]
    fn an_id_belongs_to_one_agent() {
        assert!(belongs_to("codex", "codex"));
        assert!(belongs_to("codex:iso:k", "codex"));
        assert!(!belongs_to("codex-2", "codex"));
        assert!(!belongs_to("code", "codex"));
    }
}
