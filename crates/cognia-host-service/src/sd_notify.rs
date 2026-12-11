//! Minimal, zero-dependency systemd `sd_notify` and watchdog support (F5).
//!
//! Sends `READY=1`, `WATCHDOG=1`, and `STOPPING=1` datagrams to `$NOTIFY_SOCKET`
//! when running under systemd (`Type=notify`, `WatchdogSec=...`). Silently no-ops
//! when `$NOTIFY_SOCKET` is unset (interactive runs, Docker, launchd, Windows).

use std::io;
use std::time::Duration;

/// Send a single `sd_notify` state payload (e.g., `"READY=1"`, `"WATCHDOG=1"`,
/// `"STOPPING=1"`) to the socket named by `NOTIFY_SOCKET`.
///
/// Returns `Ok(true)` if a datagram was sent, `Ok(false)` when `NOTIFY_SOCKET`
/// is absent or empty (not supervised by systemd).
pub fn notify(state: &str) -> io::Result<bool> {
    let Some(socket_addr) = std::env::var_os("NOTIFY_SOCKET") else {
        return Ok(false);
    };
    if socket_addr.is_empty() {
        return Ok(false);
    }
    notify_to(&socket_addr, state)
}

#[cfg(unix)]
pub fn notify_to(socket_addr: &std::ffi::OsStr, state: &str) -> io::Result<bool> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::net::UnixDatagram;

    let bytes = socket_addr.as_bytes();
    if bytes.is_empty() {
        return Ok(false);
    }
    let sock = UnixDatagram::unbound()?;
    if bytes[0] == b'@' {
        #[cfg(target_os = "linux")]
        {
            use std::os::linux::net::SocketAddrExt;
            let addr = std::os::unix::net::SocketAddr::from_abstract_name(&bytes[1..])?;
            sock.send_to_addr(state.as_bytes(), &addr)?;
            return Ok(true);
        }
        #[cfg(not(target_os = "linux"))]
        {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "abstract NOTIFY_SOCKET is only supported on Linux",
            ));
        }
    }
    sock.send_to(state.as_bytes(), std::path::Path::new(socket_addr))?;
    Ok(true)
}

#[cfg(not(unix))]
pub fn notify_to(_socket_addr: &std::ffi::OsStr, _state: &str) -> io::Result<bool> {
    Ok(false)
}

/// Compute the watchdog keepalive interval from systemd's `WATCHDOG_USEC` and
/// optional `WATCHDOG_PID` environment variables.
///
/// Returns `None` when watchdog supervision is disabled or targets another PID.
/// Sends at half the configured period, clamped to at least 1 second.
pub fn watchdog_interval() -> Option<Duration> {
    parse_watchdog_interval(
        std::env::var("WATCHDOG_USEC").ok().as_deref(),
        std::env::var("WATCHDOG_PID").ok().as_deref(),
        std::process::id(),
    )
}

fn parse_watchdog_interval(
    usec_raw: Option<&str>,
    pid_raw: Option<&str>,
    current_pid: u32,
) -> Option<Duration> {
    let usec: u64 = usec_raw?.trim().parse().ok()?;
    if usec == 0 {
        return None;
    }
    if let Some(pid_str) = pid_raw.filter(|s| !s.trim().is_empty()) {
        let target_pid: u32 = pid_str.trim().parse().ok()?;
        if target_pid != current_pid {
            return None;
        }
    }
    let half = Duration::from_micros(usec / 2);
    Some(half.max(Duration::from_secs(1)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_watchdog_interval_respects_usec_and_pid() {
        assert_eq!(
            parse_watchdog_interval(Some("60000000"), None, 42),
            Some(Duration::from_secs(30))
        );
        assert_eq!(
            parse_watchdog_interval(Some("60000000"), Some("42"), 42),
            Some(Duration::from_secs(30))
        );
        // Foreign WATCHDOG_PID must be ignored.
        assert_eq!(
            parse_watchdog_interval(Some("60000000"), Some("999"), 42),
            None
        );
        // Zero / missing disables watchdog.
        assert_eq!(parse_watchdog_interval(Some("0"), None, 42), None);
        assert_eq!(parse_watchdog_interval(None, None, 42), None);
        // Tiny values clamp to 1 second.
        assert_eq!(
            parse_watchdog_interval(Some("500000"), None, 42),
            Some(Duration::from_secs(1))
        );
    }

    #[cfg(unix)]
    #[test]
    fn notify_to_delivers_datagram_over_unix_socket() {
        use std::os::unix::net::UnixDatagram;

        let dir = tempfile::tempdir().unwrap();
        let sock_path = dir.path().join("notify.sock");
        let receiver = UnixDatagram::bind(&sock_path).unwrap();
        receiver
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();

        assert!(notify_to(sock_path.as_os_str(), "READY=1\nSTATUS=Serving").unwrap());
        let mut buf = [0u8; 128];
        let n = receiver.recv(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"READY=1\nSTATUS=Serving");

        assert!(notify_to(sock_path.as_os_str(), "WATCHDOG=1").unwrap());
        let n = receiver.recv(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"WATCHDOG=1");
    }
}
