//! What the Host finds out by itself about a running process: who listens
//! where, and whether the declared check passes.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use cognia_net::listeners::{is_local_bind, is_loopback_bind, Listener, ListenerError};
use cognia_net::loopback_http;
use regex::Regex;

use super::types::{ProcessRules, ReadyCheck};
use crate::supervisor::JobSupervisor;

/// Most of an answer that is searched for the declared text.
const MAX_CHECK_BODY: usize = 256 * 1024;
/// Output read in one step while looking for the declared pattern.
const SCAN_BYTES: usize = 64 * 1024;
/// Output kept from the step before, so that a match across the border is seen.
const SCAN_OVERLAP: usize = 4 * 1024;
const MAX_PATTERN_SIZE: usize = 1 << 20;

/// The listening sockets that matter to one instance.
#[derive(Debug, Default)]
pub(super) struct GroupListeners {
    pub(super) own: Vec<Listener>,
    /// Sockets on the instance's ports that its process group does not hold.
    pub(super) foreign: Vec<Listener>,
}

impl GroupListeners {
    pub(super) async fn of(leader: u32, ports: &BTreeSet<u16>) -> Result<Self, ListenerError> {
        let all = cognia_net::listeners::list_listeners().await?;
        Ok(Self::sort(all, ports, |pid| group_of(pid) == Some(leader)))
    }

    fn sort(all: Vec<Listener>, ports: &BTreeSet<u16>, is_own: impl Fn(u32) -> bool) -> Self {
        let mut sorted = Self::default();
        for listener in all {
            if listener.pid.is_some_and(&is_own) {
                sorted.own.push(listener);
            } else if ports.contains(&listener.port) && is_local_bind(&listener.host) {
                sorted.foreign.push(listener);
            }
        }
        // One socket can be held by several processes, a server and its
        // helpers for example. It is the instance's when one of them is.
        let own: BTreeSet<u16> = sorted.own.iter().map(|listener| listener.port).collect();
        sorted
            .foreign
            .retain(|listener| !own.contains(&listener.port));
        sorted
    }

    pub(super) fn owns(&self, port: u16) -> bool {
        self.own.iter().any(|listener| listener.port == port)
    }

    /// A socket that other machines can reach.
    pub(super) fn exposed(&self) -> Option<&Listener> {
        self.own
            .iter()
            .find(|listener| !is_loopback_bind(&listener.host))
    }
}

#[cfg(unix)]
fn group_of(pid: u32) -> Option<u32> {
    // SAFETY: reads one number for a pid and takes no pointer.
    let group = unsafe { libc::getpgid(pid as libc::pid_t) };
    u32::try_from(group).ok().filter(|group| *group > 0)
}

#[cfg(not(unix))]
fn group_of(_pid: u32) -> Option<u32> {
    None
}

pub(super) fn describe(listener: &Listener) -> String {
    let host = if listener.host.contains(':') {
        format!("[{}]", listener.host)
    } else {
        listener.host.clone()
    };
    match (&listener.process, listener.pid) {
        (Some(process), Some(pid)) => format!("{process} (pid {pid}) on {host}:{}", listener.port),
        (None, Some(pid)) => format!("pid {pid} on {host}:{}", listener.port),
        _ => format!("{host}:{}", listener.port),
    }
}

/// The ports that must belong to the process before it counts as ready. The
/// port that answers the check, or every declared port when none does.
pub(super) fn required_ports(rules: &ProcessRules, ports: &BTreeMap<String, u16>) -> Vec<u16> {
    match rules.ready.port() {
        Some(name) => ports.get(name).copied().into_iter().collect(),
        None => ports.values().copied().collect(),
    }
}

/// Ask the process over its ports whether it is well. `Err` says what is wrong.
/// A process without a port has nothing to ask and passes.
pub(super) async fn answers(
    rules: &ProcessRules,
    ports: &BTreeMap<String, u16>,
    timeout: Duration,
) -> Result<(), String> {
    if let ReadyCheck::Http {
        port,
        path,
        status,
        body_includes,
    } = &rules.ready
    {
        let number = *ports
            .get(port)
            .ok_or_else(|| format!("port {port} is not assigned"))?;
        let max_body = if body_includes.is_some() {
            MAX_CHECK_BODY
        } else {
            0
        };
        let response = loopback_http::get(number, path, max_body, timeout).await?;
        let expected = match status {
            Some(status) => response.status == *status,
            None => (200..400).contains(&response.status),
        };
        if !expected {
            return Err(format!("{path} answered with status {}", response.status));
        }
        if let Some(text) = body_includes {
            if !String::from_utf8_lossy(&response.body).contains(text.as_str()) {
                return Err(format!("{path} answered without the expected text"));
            }
        }
        return Ok(());
    }
    for port in required_ports(rules, ports) {
        if !loopback_http::accepts(port, timeout).await {
            return Err(format!("nothing answers on 127.0.0.1:{port}"));
        }
    }
    Ok(())
}

/// Looks for a pattern in output that keeps growing.
pub(super) struct OutputScan {
    pattern: Regex,
    offset: u64,
    carried: String,
}

impl OutputScan {
    pub(super) fn new(pattern: &str) -> Result<Self, String> {
        regex::RegexBuilder::new(pattern)
            .size_limit(MAX_PATTERN_SIZE)
            .build()
            .map(|pattern| Self {
                pattern,
                offset: 0,
                carried: String::new(),
            })
            .map_err(|error| format!("the ready pattern is not usable: {error}"))
    }

    pub(super) fn found(&mut self, jobs: &JobSupervisor, job_id: &str) -> bool {
        loop {
            let Ok(slice) = jobs.read(job_id, self.offset, SCAN_BYTES) else {
                return false;
            };
            if slice.next_offset <= self.offset {
                return false;
            }
            self.offset = slice.next_offset;
            if self.take(&slice.data) {
                return true;
            }
        }
    }

    fn take(&mut self, text: &str) -> bool {
        self.carried.push_str(text);
        if self.pattern.is_match(&self.carried) {
            return true;
        }
        if self.carried.len() > SCAN_OVERLAP {
            let mut cut = self.carried.len() - SCAN_OVERLAP;
            while !self.carried.is_char_boundary(cut) {
                cut += 1;
            }
            self.carried.drain(..cut);
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listener(host: &str, port: u16, pid: u32) -> Listener {
        Listener {
            host: host.into(),
            port,
            pid: Some(pid),
            process: None,
        }
    }

    #[test]
    fn sockets_are_sorted_by_who_holds_them() {
        let sorted = GroupListeners::sort(
            vec![
                listener("127.0.0.1", 4100, 10),
                // The same socket, held by a helper outside the group as well.
                listener("127.0.0.1", 4100, 99),
                listener("127.0.0.1", 4101, 50),
                listener("10.0.0.5", 4102, 50),
                listener("127.0.0.1", 9999, 50),
            ],
            &BTreeSet::from([4100, 4101, 4102]),
            |pid| pid == 10,
        );
        assert!(sorted.owns(4100));
        assert!(!sorted.owns(4101));
        let foreign: Vec<u16> = sorted.foreign.iter().map(|l| l.port).collect();
        assert_eq!(foreign, vec![4101]);
        assert!(sorted.exposed().is_none());
    }

    #[test]
    fn any_socket_of_the_process_can_expose_it() {
        let sorted = GroupListeners::sort(
            vec![listener("127.0.0.1", 4100, 10), listener("*", 5000, 10)],
            &BTreeSet::from([4100]),
            |pid| pid == 10,
        );
        assert_eq!(describe(sorted.exposed().unwrap()), "pid 10 on *:5000");
    }

    #[test]
    fn a_match_across_two_reads_is_found() {
        let mut scan = OutputScan::new("ready in [0-9]+ ms").unwrap();
        assert!(!scan.take("building...\nrea"));
        assert!(!scan.take(&"x".repeat(0)));
        assert!(scan.take("dy in 12 ms\n"));
        let mut scan = OutputScan::new("needle").unwrap();
        assert!(!scan.take(&"é".repeat(SCAN_OVERLAP)));
        assert!(scan.carried.len() <= SCAN_OVERLAP);
        assert!(OutputScan::new("(").is_err());
    }
}
