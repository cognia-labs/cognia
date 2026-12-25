//! Listening TCP sockets of this machine, with the process that owns them.
//!
//! `lsof` on macOS and Linux, `ss` as the Linux fallback, `netstat` with
//! `tasklist` on Windows. The output parsers are pure and tested against
//! captured samples; only [`list_listeners`] touches the OS.

use std::collections::HashMap;
use std::net::IpAddr;
use std::time::Duration;

const COMMAND_TIMEOUT: Duration = Duration::from_secs(4);

/// A listening TCP socket as reported by the OS tool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listener {
    /// The bound host as printed (`127.0.0.1`, `::1`, `*`, `0.0.0.0`, `::`).
    pub host: String,
    pub port: u16,
    pub pid: Option<u32>,
    pub process: Option<String>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ListenerError {
    #[error("no listener tool could be run ({0})")]
    ToolUnavailable(String),
}

/// Split `host:port` where host may be bracketed IPv6 or carry a `%iface`.
fn split_host_port(address: &str) -> Option<(String, u16)> {
    let (host, port) = address.rsplit_once(':')?;
    let port = port.parse::<u16>().ok()?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let host = host.split('%').next().unwrap_or(host);
    if host.is_empty() {
        return None;
    }
    Some((host.to_string(), port))
}

/// Parse `lsof -nP -iTCP -sTCP:LISTEN -F pcn` output (`p<pid>`, `c<command>`,
/// then `f<fd>`/`n<host:port>` per socket).
pub fn parse_lsof(output: &str) -> Vec<Listener> {
    let mut listeners = Vec::new();
    let mut pid: Option<u32> = None;
    let mut command: Option<String> = None;
    for line in output.lines() {
        let Some(tag) = line.chars().next() else {
            continue;
        };
        let value = &line[tag.len_utf8()..];
        match tag {
            'p' => {
                pid = value.trim().parse().ok();
                command = None;
            }
            'c' => command = Some(value.replace("\\x20", " ")),
            'n' => {
                // Established sockets print `a->b`; only listeners are wanted.
                if value.contains("->") {
                    continue;
                }
                if let Some((host, port)) = split_host_port(value.trim()) {
                    listeners.push(Listener {
                        host,
                        port,
                        pid,
                        process: command.clone(),
                    });
                }
            }
            _ => {}
        }
    }
    listeners
}

/// Parse `ss -ltnp` output (header optional).
pub fn parse_ss(output: &str) -> Vec<Listener> {
    let mut listeners = Vec::new();
    for line in output.lines() {
        let columns: Vec<&str> = line.split_whitespace().collect();
        if columns.len() < 4 || columns[0] != "LISTEN" {
            continue;
        }
        let Some((host, port)) = split_host_port(columns[3]) else {
            continue;
        };
        let users = columns
            .get(5..)
            .map(|rest| rest.join(" "))
            .unwrap_or_default();
        let (process, pid) = parse_ss_users(&users);
        listeners.push(Listener {
            host,
            port,
            pid,
            process,
        });
    }
    listeners
}

/// `users:(("node",pid=1234,fd=23),...)` → first process name and pid.
fn parse_ss_users(users: &str) -> (Option<String>, Option<u32>) {
    let Some(start) = users.find("((\"") else {
        return (None, None);
    };
    let rest = &users[start + 3..];
    let name = rest.split('"').next().map(str::to_string);
    let pid = rest
        .split("pid=")
        .nth(1)
        .and_then(|tail| tail.split([',', ')']).next())
        .and_then(|pid| pid.parse().ok());
    (name, pid)
}

/// Parse `netstat -ano -p TCP` / `-p TCPv6` (Windows). The state column is
/// localized, so a listener is recognised by its unconnected foreign address
/// (`0.0.0.0:0` / `[::]:0`) instead.
pub fn parse_netstat(output: &str) -> Vec<Listener> {
    let mut listeners = Vec::new();
    for line in output.lines() {
        let columns: Vec<&str> = line.split_whitespace().collect();
        if columns.len() < 4 || !columns[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        let foreign = columns[2];
        if foreign != "0.0.0.0:0" && foreign != "[::]:0" && foreign != "*:*" {
            continue;
        }
        let Some((host, port)) = split_host_port(columns[1]) else {
            continue;
        };
        let pid = columns.last().and_then(|pid| pid.parse::<u32>().ok());
        listeners.push(Listener {
            host,
            port,
            pid,
            process: None,
        });
    }
    listeners
}

/// Parse `tasklist /FO CSV /NH` into pid → image name.
pub fn parse_tasklist_csv(output: &str) -> HashMap<u32, String> {
    let mut map = HashMap::new();
    for line in output.lines() {
        let fields = parse_csv_line(line);
        if fields.len() < 2 {
            continue;
        }
        if let Ok(pid) = fields[1].trim().parse::<u32>() {
            map.insert(pid, fields[0].clone());
        }
    }
    map
}

fn parse_csv_line(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut chars = line.trim_end_matches('\r').chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '"' if quoted && chars.peek() == Some(&'"') => {
                current.push('"');
                chars.next();
            }
            '"' => quoted = !quoted,
            ',' if !quoted => fields.push(std::mem::take(&mut current)),
            ch => current.push(ch),
        }
    }
    if !current.is_empty() || !fields.is_empty() {
        fields.push(current);
    }
    fields
}

/// Whether a listener bound to `host` is reachable over loopback.
pub fn is_local_bind(host: &str) -> bool {
    if host == "*" || host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4.is_loopback() || v4.is_unspecified(),
        Ok(IpAddr::V6(v6)) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        Err(_) => false,
    }
}

/// Whether a listener bound to `host` accepts connections from this machine
/// only. Stricter than [`is_local_bind`], which also takes the any-address.
pub fn is_loopback_bind(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4.is_loopback(),
        Ok(IpAddr::V6(v6)) => {
            v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        Err(_) => false,
    }
}

async fn run(program: &str, args: &[&str]) -> Option<String> {
    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = tokio::time::timeout(COMMAND_TIMEOUT, command.output())
        .await
        .ok()?
        .ok()?;
    // lsof exits 1 when nothing matches; its stdout is still authoritative.
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

async fn run_first(candidates: &[&str], args: &[&str]) -> Option<String> {
    for program in candidates {
        if let Some(output) = run(program, args).await {
            return Some(output);
        }
    }
    None
}

/// Every listening TCP socket the OS tool reports.
pub async fn list_listeners() -> Result<Vec<Listener>, ListenerError> {
    #[cfg(windows)]
    {
        let v4 = run("netstat", &["-ano", "-p", "TCP"]).await;
        let v6 = run("netstat", &["-ano", "-p", "TCPv6"]).await;
        if v4.is_none() && v6.is_none() {
            return Err(ListenerError::ToolUnavailable("netstat".into()));
        }
        let mut listeners = parse_netstat(&v4.unwrap_or_default());
        listeners.extend(parse_netstat(&v6.unwrap_or_default()));
        if let Some(tasks) = run("tasklist", &["/FO", "CSV", "/NH"]).await {
            let names = parse_tasklist_csv(&tasks);
            for listener in &mut listeners {
                listener.process = listener.pid.and_then(|pid| names.get(&pid).cloned());
            }
        }
        Ok(listeners)
    }
    #[cfg(not(windows))]
    {
        let lsof_args = ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"];
        if let Some(output) =
            run_first(&["/usr/sbin/lsof", "/usr/bin/lsof", "lsof"], &lsof_args).await
        {
            return Ok(parse_lsof(&output));
        }
        if let Some(output) = run_first(
            &["/usr/bin/ss", "/usr/sbin/ss", "/bin/ss", "ss"],
            &["-ltnp"],
        )
        .await
        {
            return Ok(parse_ss(&output));
        }
        Err(ListenerError::ToolUnavailable("lsof, ss".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LSOF_SAMPLE: &str = "p812\ncrapportd\nf12\nn127.0.0.1:49152\np4321\ncnode\nf23\nn127.0.0.1:3000\nf24\nn[::1]:3000\np4400\ncvite\\x20dev\nf30\nn*:5173\np555\ncpostgres\nf5\nn192.168.1.20:5432\nf6\nn10.0.0.2:5432->10.0.0.3:6000\n";

    #[test]
    fn lsof_field_output_is_parsed() {
        let parsed = parse_lsof(LSOF_SAMPLE);
        assert_eq!(parsed.len(), 5);
        assert_eq!(
            parsed[1],
            Listener {
                host: "127.0.0.1".into(),
                port: 3000,
                pid: Some(4321),
                process: Some("node".into())
            }
        );
        assert_eq!(parsed[2].host, "::1");
        assert_eq!(parsed[3].host, "*");
        assert_eq!(parsed[3].process.as_deref(), Some("vite dev"));
        assert_eq!(parsed[4].host, "192.168.1.20");
    }

    #[test]
    fn ss_output_is_parsed_with_and_without_users() {
        let sample = "State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process\n\
LISTEN 0      511        127.0.0.1:3000       0.0.0.0:*     users:((\"node\",pid=1234,fd=23))\n\
LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*\n\
LISTEN 0      511            [::1]:8080          [::]:*     users:((\"python3\",pid=99,fd=3),(\"python3\",pid=100,fd=3))\n\
LISTEN 0      128                *:22               *:*\n";
        let parsed = parse_ss(sample);
        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed[0].pid, Some(1234));
        assert_eq!(parsed[0].process.as_deref(), Some("node"));
        assert_eq!(parsed[1].host, "127.0.0.53");
        assert_eq!(parsed[1].pid, None);
        assert_eq!(parsed[2].host, "::1");
        assert_eq!(parsed[2].process.as_deref(), Some("python3"));
        assert_eq!(parsed[3].host, "*");
    }

    #[test]
    fn netstat_output_is_parsed_regardless_of_locale() {
        let sample = "\r\nActive Connections\r\n\r\n  Proto  Local Address          Foreign Address        State           PID\r\n\
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1044\r\n\
  TCP    127.0.0.1:3000         0.0.0.0:0              ABHÖREN         5678\r\n\
  TCP    127.0.0.1:3000         127.0.0.1:52011        ESTABLISHED     5678\r\n\
  TCP    [::1]:5173             [::]:0                 LISTENING       777\r\n\
  UDP    0.0.0.0:500            *:*                                    9\r\n";
        let parsed = parse_netstat(sample);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[1].port, 3000);
        assert_eq!(parsed[1].pid, Some(5678));
        assert_eq!(parsed[2].host, "::1");
    }

    #[test]
    fn tasklist_csv_maps_pids_to_names() {
        let sample = "\"System Idle Process\",\"0\",\"Services\",\"0\",\"8 K\"\r\n\"node.exe\",\"5678\",\"Console\",\"1\",\"50,000 K\"\r\n\"we\"\"ird.exe\",\"9\",\"Console\",\"1\",\"1 K\"\r\n";
        let map = parse_tasklist_csv(sample);
        assert_eq!(map.get(&5678).map(String::as_str), Some("node.exe"));
        assert_eq!(map.get(&9).map(String::as_str), Some("we\"ird.exe"));
        assert_eq!(map.get(&0).map(String::as_str), Some("System Idle Process"));
    }

    #[test]
    fn only_loopback_and_any_address_binds_are_local() {
        for host in [
            "127.0.0.1",
            "127.8.9.1",
            "::1",
            "0.0.0.0",
            "::",
            "*",
            "::ffff:127.0.0.1",
        ] {
            assert!(is_local_bind(host), "{host}");
        }
        for host in ["192.168.1.20", "10.0.0.2", "fe80::1", "example.com"] {
            assert!(!is_local_bind(host), "{host}");
        }
    }

    #[test]
    fn the_any_address_is_not_a_loopback_bind() {
        for host in [
            "127.0.0.1",
            "127.8.9.1",
            "::1",
            "localhost",
            "::ffff:127.0.0.1",
        ] {
            assert!(is_loopback_bind(host), "{host}");
        }
        for host in [
            "*",
            "0.0.0.0",
            "::",
            "192.168.1.20",
            "::ffff:10.0.0.2",
            "fe80::1",
            "",
        ] {
            assert!(!is_loopback_bind(host), "{host}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_listener_of_this_process_is_found_with_its_pid() {
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = socket.local_addr().unwrap().port();
        let listeners = match list_listeners().await {
            Ok(listeners) => listeners,
            // A minimal container has neither tool.
            Err(ListenerError::ToolUnavailable(_)) => return,
        };
        let own = listeners
            .iter()
            .find(|listener| listener.port == port && listener.pid == Some(std::process::id()))
            .expect("the test's own listener");
        assert!(is_loopback_bind(&own.host));
    }
}
