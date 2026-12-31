//! Cloudflared tunnel launcher (Wave 1.6 + named tunnel extension).
//!
//! Two launch modes:
//! - **Quick** (`launch`): spawns `cloudflared tunnel --url <local>` and parses
//!   the random `*.trycloudflare.com` URL from stderr. Ephemeral — URL changes
//!   on every restart.
//! - **Named** (`launch_named`): spawns `cloudflared tunnel run --token <token>`;
//!   the public hostname is fixed in the Cloudflare dashboard. Persistent.
//!
//! cloudflared MUST already be installed on the host (`brew install
//! cloudflared` / `winget install cloudflare.cloudflared` / apt). We don't
//! ship the binary; we just orchestrate it.

use cognia_core::process_probe::background_command;
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use regex::Regex;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::watch;

#[derive(Debug, thiserror::Error)]
pub enum TunnelError {
    #[error("cloudflared not found in PATH (install: https://developers.cloudflare.com/cloudflared/install/)")]
    NotInstalled,
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("timed out waiting for tunnel URL")]
    Timeout,
    /// `cloudflared` ended before the tunnel was up: it refused its arguments,
    /// or the tunnel was stopped while it was starting.
    #[error("cloudflared ended before the tunnel was ready")]
    Exited,
    /// The app is exiting and starts no more tunnels.
    #[error("tunnels are shut down")]
    ShutDown,
    /// A quick tunnel is already exposing a *different* local origin.
    ///
    /// One `cloudflared` child per process, two callers that name two
    /// origins (the companion HTTPS listener, the connectors' webhook
    /// receiver): before this variant the second start silently killed the
    /// first, and the surface that started it kept showing a public URL that
    /// now pointed somewhere else. The caller decides whether to replace; the
    /// message keeps a stable `tunnel_busy:` prefix so the renderer can tell
    /// it from every other failure.
    #[error("tunnel_busy: already exposing {local_url} at {public_url}")]
    Busy {
        local_url: String,
        public_url: String,
    },
}

/// Whether `cloudflared` can be launched from this process, and which one.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelProbe {
    pub installed: bool,
    /// Where on `PATH` the binary was found, when it was.
    pub path: Option<String>,
    /// First line of `cloudflared --version`, when it ran.
    pub version: Option<String>,
}

/// Look for the binary the way [`launch`] will: on this process's `PATH`.
///
/// A settings surface used to learn that cloudflared was missing only after
/// the user flipped the switch and the spawn failed; probing first lets it
/// show the install guide instead of a switch that snaps back.
pub fn locate_binary(path_var: Option<&std::ffi::OsStr>) -> Option<std::path::PathBuf> {
    let path_var = path_var?;
    let names: &[&str] = if cfg!(windows) {
        &["cloudflared.exe", "cloudflared"]
    } else {
        &["cloudflared"]
    };
    std::env::split_paths(path_var)
        .filter(|dir| !dir.as_os_str().is_empty())
        .flat_map(|dir| names.iter().map(move |name| dir.join(name)))
        .find(|candidate| candidate.is_file())
}

/// Probe for `cloudflared` and, when present, ask it for its version.
pub async fn probe() -> TunnelProbe {
    probe_with(std::env::var_os("PATH").as_deref()).await
}

/// [`probe`] against an explicit `PATH`.
///
/// The seam exists so tests never write the process-global `PATH`: cargo runs
/// them on parallel threads in one binary, and two tests swapping that
/// variable clobber each other's saved value.
pub async fn probe_with(path_var: Option<&std::ffi::OsStr>) -> TunnelProbe {
    let path = locate_binary(path_var);
    let Some(path) = path else {
        return TunnelProbe {
            installed: false,
            path: None,
            version: None,
        };
    };
    let mut cmd = Command::from(background_command(&path));
    cmd.arg("--version")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let version = match tokio::time::timeout(std::time::Duration::from_secs(5), cmd.output()).await
    {
        Ok(Ok(output)) => {
            let text = String::from_utf8_lossy(&output.stdout);
            let text = if text.trim().is_empty() {
                String::from_utf8_lossy(&output.stderr)
            } else {
                text
            };
            text.lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(str::to_string)
        }
        _ => None,
    };
    TunnelProbe {
        installed: true,
        path: Some(path.to_string_lossy().into_owned()),
        version,
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct TunnelInfo {
    /// Public https://<random>.trycloudflare.com URL.
    pub public_url: String,
    /// Local URL the tunnel forwards to (e.g. https://127.0.0.1:7891).
    pub local_url: String,
}

pub struct TunnelHandle {
    /// `None` once stopped. Dropping the handle also ends the process.
    child: Mutex<Option<Child>>,
    /// Set while the tunnel serves traffic. Closed when `cloudflared` ends.
    info_rx: watch::Receiver<Option<TunnelInfo>>,
}

/// What the managed-process registry needs to show (and stop) a live tunnel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TunnelManagedInfo {
    pub pid: Option<u32>,
    /// Public hostname the tunnel is serving, for the row's detail column.
    pub public_url: Option<String>,
}

impl TunnelHandle {
    pub fn info(&self) -> Option<TunnelInfo> {
        self.child.lock().as_ref()?;
        self.info_rx.borrow().clone()
    }

    /// OS pid of the `cloudflared` child, if it is still held.
    pub fn pid(&self) -> Option<u32> {
        self.child.lock().as_ref().and_then(|c| c.id())
    }

    pub async fn wait_for_url(&self, timeout_secs: u64) -> Result<TunnelInfo, TunnelError> {
        let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(timeout_secs);
        let mut rx = self.info_rx.clone();
        loop {
            if let Some(info) = rx.borrow_and_update().clone() {
                return Ok(info);
            }
            match tokio::time::timeout_at(deadline, rx.changed()).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => return Err(TunnelError::Exited),
                Err(_) => return Err(TunnelError::Timeout),
            }
        }
    }

    pub fn stop(&self) {
        if let Some(mut child) = self.child.lock().take() {
            let _ = child.start_kill();
        }
    }
}

/// Start `cmd` and publish what `ready` reads from its log. The log is read to
/// its end, so a full pipe never blocks the process.
fn spawn_tunnel(
    mut cmd: Command,
    ready: impl Fn(&str) -> Option<TunnelInfo> + Send + 'static,
) -> Result<Arc<TunnelHandle>, TunnelError> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let started = cognia_core::process_starts::check().and_then(|()| cmd.spawn());
    let mut child = started.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            TunnelError::NotInstalled
        } else {
            TunnelError::Io(e)
        }
    })?;
    let stderr = child.stderr.take().expect("stderr piped");
    let (tx, info_rx) = watch::channel::<Option<TunnelInfo>>(None);
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            log::debug!("cloudflared: {line}");
            if let Some(info) = ready(&line) {
                let _ = tx.send(Some(info));
            }
        }
        // The process ended by itself or was stopped: it serves nothing now.
        let _ = tx.send(None);
    });
    Ok(Arc::new(TunnelHandle {
        child: Mutex::new(Some(child)),
        info_rx,
    }))
}

/// Launch `cloudflared tunnel --url <local_url>`. Returns a handle once the
/// process is spawned. Call `wait_for_url` to block until the trycloudflare
/// URL appears in stderr.
///
/// Since M2.9 the local companion server terminates HTTPS with a self-signed
/// cert, so `--no-tls-verify` is passed to cloudflared whenever the origin
/// URL is HTTPS. Cloudflare still terminates HTTPS upstream with its own
/// real cert; the flag only affects the local origin hop.
pub async fn launch(local_url: &str) -> Result<Arc<TunnelHandle>, TunnelError> {
    let mut cmd = Command::from(background_command("cloudflared"));
    cmd.arg("tunnel")
        .arg("--no-autoupdate")
        .arg("--url")
        .arg(local_url);
    if local_url.starts_with("https://") {
        cmd.arg("--no-tls-verify");
    }
    let local_url = local_url.to_string();
    let url_re = Regex::new(r"(https://[a-z0-9-]+\.trycloudflare\.com)").unwrap();
    spawn_tunnel(cmd, move |line| {
        url_re.captures(line).map(|found| TunnelInfo {
            public_url: found[1].to_string(),
            local_url: local_url.clone(),
        })
    })
}

/// Launch `cloudflared tunnel run --token <token>`. The connector registers
/// with Cloudflare's edge; the public hostname is fixed in the dashboard.
/// We wait for `Registered tunnel connection` in stderr to confirm liveness,
/// then return a handle with the user-provided `public_url` as the hostname.
pub async fn launch_named(token: &str, public_url: &str) -> Result<Arc<TunnelHandle>, TunnelError> {
    let mut cmd = Command::from(background_command("cloudflared"));
    cmd.arg("tunnel")
        .arg("run")
        .arg("--no-autoupdate")
        .arg("--token")
        .arg(token);
    let public_url = public_url.to_string();
    spawn_tunnel(cmd, move |line| {
        line.contains("Registered tunnel connection")
            .then(|| TunnelInfo {
                public_url: public_url.clone(),
                local_url: String::new(), // not used for named tunnels
            })
    })
}

/// Default slot used by the Companion HTTPS remote-access listener.
pub const COMPANION_TUNNEL_SLOT: &str = "companion";
/// Independent slot used by the Connectors webhook receiver so starting it
/// never terminates or collides with the Companion tunnel.
pub const CONNECTORS_TUNNEL_SLOT: &str = "connectors";

/// How long a start waits for `cloudflared` to report a working tunnel.
const READY_TIMEOUT_SECS: u64 = 20;

fn normalize_slot(slot: Option<&str>) -> &str {
    match slot.map(str::trim).filter(|s| !s.is_empty()) {
        Some(CONNECTORS_TUNNEL_SLOT) => CONNECTORS_TUNNEL_SLOT,
        _ => COMPANION_TUNNEL_SLOT,
    }
}

/// Tauri-managed wrapper so tunnel lifecycles follow the companion server's
/// start/stop. Each named slot (`companion`, `connectors`) owns its own
/// independent `cloudflared` child so remote access and webhook ingress never
/// clobber one another.
pub struct TunnelState {
    /// Every tunnel this process holds, from the moment its process starts:
    /// one that is still starting can be stopped like a running one.
    slots: Mutex<HashMap<String, Arc<TunnelHandle>>>,
    /// Held through a start, so two starts never race for one slot.
    companion_start: tokio::sync::Mutex<()>,
    connectors_start: tokio::sync::Mutex<()>,
    shut_down: AtomicBool,
    /// Cached named config for the default Companion slot so `current()` can
    /// report the public URL even when the tunnel process was started by a
    /// previous session.
    named_config: Mutex<Option<super::tunnel_config::NamedTunnelConfig>>,
}

impl TunnelState {
    pub fn new() -> Self {
        Self {
            slots: Mutex::new(HashMap::new()),
            companion_start: tokio::sync::Mutex::new(()),
            connectors_start: tokio::sync::Mutex::new(()),
            shut_down: AtomicBool::new(false),
            named_config: Mutex::new(None),
        }
    }

    async fn start_turn(&self, slot: &str) -> tokio::sync::MutexGuard<'_, ()> {
        match slot {
            CONNECTORS_TUNNEL_SLOT => self.connectors_start.lock().await,
            _ => self.companion_start.lock().await,
        }
    }

    /// Hold `handle` in `slot` and wait until it serves traffic. Unless it
    /// does, it is stopped and leaves the slot, also when the wait is dropped.
    async fn wait_until_ready(
        &self,
        slot: &str,
        handle: Arc<TunnelHandle>,
        timeout_secs: u64,
    ) -> Result<TunnelInfo, TunnelError> {
        struct Starting<'a> {
            state: &'a TunnelState,
            slot: &'a str,
            handle: Arc<TunnelHandle>,
            ready: bool,
        }
        impl Drop for Starting<'_> {
            fn drop(&mut self) {
                if self.ready {
                    return;
                }
                self.handle.stop();
                let mut slots = self.state.slots.lock();
                if slots
                    .get(self.slot)
                    .is_some_and(|held| Arc::ptr_eq(held, &self.handle))
                {
                    slots.remove(self.slot);
                }
            }
        }
        let mut starting = Starting {
            state: self,
            slot,
            handle: Arc::clone(&handle),
            ready: false,
        };
        {
            let mut slots = self.slots.lock();
            if self.shut_down.load(Ordering::Acquire) {
                drop(slots);
                return Err(TunnelError::ShutDown);
            }
            slots.insert(slot.to_string(), Arc::clone(&handle));
        }
        let info = handle.wait_for_url(timeout_secs).await?;
        starting.ready = true;
        Ok(info)
    }

    /// Start a Quick Tunnel (`cloudflared tunnel --url`) in the default
    /// Companion slot.
    pub async fn start(&self, local_url: &str, replace: bool) -> Result<TunnelInfo, TunnelError> {
        self.start_for_slot(COMPANION_TUNNEL_SLOT, local_url, replace)
            .await
    }

    /// Start a Quick Tunnel (`cloudflared tunnel --url`) in a specific slot
    /// (`companion` or `connectors`).
    ///
    /// Idempotent for the origin already being exposed in the same slot; a
    /// different origin in the *same* slot requires `replace = true`, while
    /// distinct slots run independent `cloudflared` children in parallel.
    pub async fn start_for_slot(
        &self,
        slot: &str,
        local_url: &str,
        replace: bool,
    ) -> Result<TunnelInfo, TunnelError> {
        let slot = normalize_slot(Some(slot));
        let _turn = self.start_turn(slot).await;
        if let Some(current) = self.current_for_slot(slot) {
            if current.local_url == local_url {
                return Ok(current);
            }
            if !replace {
                return Err(TunnelError::Busy {
                    local_url: current.local_url,
                    public_url: current.public_url,
                });
            }
        }
        self.stop_slot(slot);
        let handle = launch(local_url).await?;
        self.wait_until_ready(slot, handle, READY_TIMEOUT_SECS)
            .await
    }

    /// Start a Named Tunnel (`cloudflared tunnel run --token`) in the default
    /// Companion slot.
    pub async fn start_named(
        &self,
        token: &str,
        config: &super::tunnel_config::NamedTunnelConfig,
    ) -> Result<TunnelInfo, TunnelError> {
        self.start_named_for_slot(COMPANION_TUNNEL_SLOT, token, config)
            .await
    }

    /// Start a Named Tunnel in a specific slot.
    pub async fn start_named_for_slot(
        &self,
        slot: &str,
        token: &str,
        config: &super::tunnel_config::NamedTunnelConfig,
    ) -> Result<TunnelInfo, TunnelError> {
        let slot = normalize_slot(Some(slot));
        let _turn = self.start_turn(slot).await;
        self.stop_slot(slot);
        let handle = launch_named(token, &config.hostname).await?;
        let info = self
            .wait_until_ready(slot, handle, READY_TIMEOUT_SECS)
            .await?;
        if slot == COMPANION_TUNNEL_SLOT {
            *self.named_config.lock() = Some(config.clone());
        }
        Ok(info)
    }

    /// Stop the default Companion tunnel slot.
    pub fn stop(&self) {
        self.stop_slot(COMPANION_TUNNEL_SLOT);
    }

    /// Stop one specific tunnel slot.
    pub fn stop_slot(&self, slot: &str) {
        let slot = normalize_slot(Some(slot));
        if let Some(handle) = self.slots.lock().remove(slot) {
            handle.stop();
        }
    }

    /// Stop every tunnel for good: the app is exiting.
    pub fn shutdown(&self) {
        self.shut_down.store(true, Ordering::Release);
        self.stop_all();
    }

    /// Stop every tunnel slot, including one that is still starting.
    pub fn stop_all(&self) {
        let handles: Vec<Arc<TunnelHandle>> = self.slots.lock().drain().map(|(_, h)| h).collect();
        for handle in handles {
            handle.stop();
        }
    }

    /// Active tunnel info for the default Companion slot.
    pub fn current(&self) -> Option<TunnelInfo> {
        self.current_for_slot(COMPANION_TUNNEL_SLOT)
    }

    /// Active tunnel info for a specific slot.
    pub fn current_for_slot(&self, slot: &str) -> Option<TunnelInfo> {
        let slot = normalize_slot(Some(slot));
        self.slots.lock().get(slot).and_then(|h| h.info())
    }

    /// Snapshot for the managed-process registry (default Companion slot,
    /// falling back to any other live slot so managed-process views stay honest).
    pub fn managed_snapshot(&self) -> Option<TunnelManagedInfo> {
        let guard = self.slots.lock();
        let handle = guard
            .get(COMPANION_TUNNEL_SLOT)
            .or_else(|| guard.values().next())?;
        let pid = handle.pid()?;
        Some(TunnelManagedInfo {
            pid: Some(pid),
            public_url: handle.info().map(|i| i.public_url),
        })
    }

    /// Snapshots for all live tunnel slots.
    pub fn managed_snapshots(&self) -> Vec<(String, TunnelManagedInfo)> {
        let guard = self.slots.lock();
        guard
            .iter()
            .filter_map(|(slot, handle)| {
                let pid = handle.pid()?;
                Some((
                    slot.clone(),
                    TunnelManagedInfo {
                        pid: Some(pid),
                        public_url: handle.info().map(|i| i.public_url),
                    },
                ))
            })
            .collect()
    }

    /// Set the cached named config (used when loading persisted config at
    /// boot so `current()` reports the hostname without re-starting).
    pub fn set_named_config(&self, config: super::tunnel_config::NamedTunnelConfig) {
        *self.named_config.lock() = Some(config);
    }

    /// Public URL from the named config cache, if any.
    pub fn named_public_url(&self) -> Option<String> {
        self.named_config
            .lock()
            .as_ref()
            .map(|c| c.hostname.clone())
    }

    /// Whether a tunnel is currently being managed in the default slot.
    #[cfg(test)]
    pub fn is_running(&self) -> bool {
        self.slots.lock().contains_key(COMPANION_TUNNEL_SLOT)
    }
}

impl Default for TunnelState {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_snapshot_is_none_without_a_running_tunnel() {
        // The registry must not show a tunnel row (and offer a Kill button)
        // when no cloudflared child exists.
        let s = TunnelState::new();
        assert_eq!(s.managed_snapshot(), None);
        // Stopping an idle tunnel stays a no-op.
        s.stop();
        assert_eq!(s.managed_snapshot(), None);
    }

    #[test]
    fn state_starts_idle() {
        let s = TunnelState::new();
        assert!(!s.is_running());
        assert!(s.current().is_none());
    }

    #[test]
    fn locate_binary_walks_path_and_ignores_empty_entries() {
        let dir = tempfile::tempdir().expect("tempdir");
        let name = if cfg!(windows) {
            "cloudflared.exe"
        } else {
            "cloudflared"
        };
        let binary = dir.path().join(name);
        std::fs::write(&binary, b"#!/bin/sh\n").expect("write");
        let mut path_var = std::ffi::OsString::new();
        path_var.push("");
        path_var.push(if cfg!(windows) { ";" } else { ":" });
        path_var.push(dir.path());
        assert_eq!(locate_binary(Some(&path_var)), Some(binary));
        assert_eq!(locate_binary(Some(std::ffi::OsStr::new(""))), None);
        assert_eq!(locate_binary(None), None);
    }

    #[tokio::test]
    async fn probe_reports_not_installed_on_an_empty_path() {
        // The `PATH` is handed in, never swapped on the process: this suite
        // shares one process with every other test in the crate.
        assert_eq!(
            probe_with(Some(std::ffi::OsStr::new(""))).await,
            TunnelProbe {
                installed: false,
                path: None,
                version: None
            }
        );
        assert_eq!(
            probe_with(None).await,
            TunnelProbe {
                installed: false,
                path: None,
                version: None
            }
        );
    }

    #[test]
    fn busy_error_carries_a_stable_prefix_the_renderer_can_match() {
        let error = TunnelError::Busy {
            local_url: "http://127.0.0.1:7891".into(),
            public_url: "https://a.trycloudflare.com".into(),
        };
        let text = error.to_string();
        assert!(text.starts_with("tunnel_busy: "), "{text}");
        assert!(text.contains("http://127.0.0.1:7891"));
        assert!(text.contains("https://a.trycloudflare.com"));
    }

    /// A stand-in for `cloudflared`: runs `script` and reads `up <origin>`.
    #[cfg(unix)]
    fn stand_in(script: &str) -> Arc<TunnelHandle> {
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", script]);
        spawn_tunnel(cmd, |line| {
            line.strip_prefix("up ").map(|origin| TunnelInfo {
                public_url: "https://a.trycloudflare.com".into(),
                local_url: origin.into(),
            })
        })
        .unwrap()
    }

    #[cfg(unix)]
    async fn wait_until_gone(pid: u32) {
        // SAFETY: signal zero only asks whether the process exists.
        while unsafe { libc::kill(pid as i32, 0) } == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn start_refuses_a_second_origin_unless_replacing() {
        let state = TunnelState::new();
        let handle = stand_in("echo 'up http://127.0.0.1:7891' >&2; exec sleep 30");
        state
            .wait_until_ready(COMPANION_TUNNEL_SLOT, handle, 10)
            .await
            .unwrap();

        // Same origin: idempotent, no relaunch.
        let same = state
            .start("http://127.0.0.1:7891", false)
            .await
            .expect("same origin");
        assert_eq!(same.public_url, "https://a.trycloudflare.com");

        // Different origin, no replace, in the same slot: refused, and the first tunnel survives.
        match state.start("https://127.0.0.1:27890", false).await {
            Err(TunnelError::Busy {
                local_url,
                public_url,
            }) => {
                assert_eq!(local_url, "http://127.0.0.1:7891");
                assert_eq!(public_url, "https://a.trycloudflare.com");
            }
            other => panic!("expected Busy, got {other:?}"),
        }
        assert!(state.is_running());

        // An independent Connectors slot holds its own handle without conflicting with Companion.
        let connectors = stand_in("echo 'up http://127.0.0.1:27891' >&2; exec sleep 30");
        state
            .wait_until_ready(CONNECTORS_TUNNEL_SLOT, connectors, 10)
            .await
            .unwrap();
        let origin = |slot| state.current_for_slot(slot).map(|info| info.local_url);
        assert_eq!(
            origin(COMPANION_TUNNEL_SLOT).as_deref(),
            Some("http://127.0.0.1:7891")
        );
        assert_eq!(
            origin(CONNECTORS_TUNNEL_SLOT).as_deref(),
            Some("http://127.0.0.1:27891")
        );
        state.stop_slot(CONNECTORS_TUNNEL_SLOT);
        assert!(origin(CONNECTORS_TUNNEL_SLOT).is_none());
        assert!(origin(COMPANION_TUNNEL_SLOT).is_some());
        state.stop_all();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_that_times_out_leaves_no_process() {
        let state = TunnelState::new();
        let handle = stand_in("exec sleep 30");
        let pid = handle.pid().unwrap();
        let result = state
            .wait_until_ready(COMPANION_TUNNEL_SLOT, handle, 0)
            .await;
        assert!(matches!(result, Err(TunnelError::Timeout)), "{result:?}");
        assert!(!state.is_running());
        tokio::time::timeout(std::time::Duration::from_secs(5), wait_until_gone(pid))
            .await
            .unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_abandoned_start_leaves_no_process() {
        let state = TunnelState::new();
        let handle = stand_in("exec sleep 30");
        let pid = handle.pid().unwrap();
        let start = state.wait_until_ready(COMPANION_TUNNEL_SLOT, handle, 30);
        let abandoned = tokio::time::timeout(std::time::Duration::from_millis(20), start).await;
        assert!(abandoned.is_err());
        assert!(!state.is_running());
        tokio::time::timeout(std::time::Duration::from_secs(5), wait_until_gone(pid))
            .await
            .unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exiting_the_app_ends_a_start_in_any_slot_and_refuses_the_next() {
        let state = Arc::new(TunnelState::new());
        let handle = stand_in("exec sleep 30");
        let pid = handle.pid().unwrap();
        let starting = tokio::spawn({
            let state = state.clone();
            async move {
                state
                    .wait_until_ready(CONNECTORS_TUNNEL_SLOT, handle, 30)
                    .await
            }
        });
        while state.managed_snapshots().is_empty() {
            tokio::task::yield_now().await;
        }
        state.shutdown();
        let ended = starting.await.unwrap();
        assert!(matches!(ended, Err(TunnelError::Exited)), "{ended:?}");
        wait_until_gone(pid).await;

        let late = stand_in("exec sleep 30");
        let late_pid = late.pid().unwrap();
        let refused = state
            .wait_until_ready(COMPANION_TUNNEL_SLOT, late, 30)
            .await;
        assert!(matches!(refused, Err(TunnelError::ShutDown)), "{refused:?}");
        wait_until_gone(late_pid).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_process_that_exits_early_fails_the_start_at_once() {
        let started = std::time::Instant::now();
        let result = stand_in("echo 'token is not valid' >&2; exit 1")
            .wait_for_url(30)
            .await;
        assert!(matches!(result, Err(TunnelError::Exited)), "{result:?}");
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_tunnel_whose_process_ended_is_no_longer_reported() {
        let handle = stand_in("echo 'up http://127.0.0.1:1' >&2; read -r _ || sleep 0.2");
        handle.wait_for_url(10).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while handle.info().is_some() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_missing_binary_reads_as_not_installed() {
        let cmd = Command::new("/nonexistent/cloudflared");
        assert!(matches!(
            spawn_tunnel(cmd, |_| None),
            Err(TunnelError::NotInstalled)
        ));
    }
}
