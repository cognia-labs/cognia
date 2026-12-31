//! The language-server hosts of paired devices.
//!
//! A device has a host of its own: it never shares documents or pending
//! callbacks with extensions, the local system host, or another device. A device
//! does not say when it has finished, so a host ends once it was not used for a
//! while, and the least recently used one makes room when a new device finds the
//! table full.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use parking_lot::{Mutex, RwLock};

use super::commands::{request_sidecar, spawn_lsp_host, VscodeCommandError};
use super::host::Sidecar;
use super::{VscodeEventSink, VscodeExtensionState, VscodeSidecarManagedInfo};

/// Tenant and device.
type Key = (String, String);

#[derive(Debug, Clone, Copy)]
struct Limits {
    hosts: usize,
    idle: Duration,
    /// How often to look for idle hosts.
    sweep: Duration,
}

const LIMITS: Limits = Limits {
    hosts: 8,
    idle: Duration::from_secs(30 * 60),
    sweep: Duration::from_secs(60),
};

struct DeviceLspHost {
    sidecar: Arc<Sidecar>,
    events: Arc<RwLock<VscodeEventSink>>,
}

#[derive(Default)]
struct Slot {
    /// Nanoseconds since the table was made. Only changed while the table is
    /// locked, so a host found to be idle cannot come into use any more.
    last_used: AtomicU64,
    /// Held while the host starts, so that a device starts only one.
    host: tokio::sync::Mutex<Option<DeviceLspHost>>,
}

impl Slot {
    /// Whether its host has ended by itself. False while it is still to be
    /// started.
    fn has_ended(&self) -> bool {
        self.host
            .try_lock()
            .is_ok_and(|host| host.as_ref().is_some_and(|host| !is_running(host)))
    }

    /// End the host. A start that is under way comes to its end first.
    async fn end(&self) -> bool {
        match self.host.lock().await.take() {
            Some(host) => host.sidecar.kill().await,
            None => false,
        }
    }
}

fn is_running(host: &DeviceLspHost) -> bool {
    host.sidecar.exit().is_none()
}

#[derive(Default)]
struct Table {
    slots: HashMap<Key, Arc<Slot>>,
    /// A task looks for idle hosts. It ends with the last slot.
    swept: bool,
}

pub(super) struct DeviceLspHosts {
    table: Mutex<Table>,
    since: Instant,
    limits: Limits,
}

impl Default for DeviceLspHosts {
    fn default() -> Self {
        Self::with_limits(LIMITS)
    }
}

impl DeviceLspHosts {
    fn with_limits(limits: Limits) -> Self {
        Self {
            table: Mutex::default(),
            since: Instant::now(),
            limits,
        }
    }

    fn now(&self) -> u64 {
        self.since.elapsed().as_nanos() as u64
    }

    /// The slot of `key`, which counts as a use of it.
    fn slot(&self, key: &Key) -> Option<Arc<Slot>> {
        let table = self.table.lock();
        let slot = table.slots.get(key)?;
        slot.last_used.store(self.now(), Ordering::Relaxed);
        Some(Arc::clone(slot))
    }

    /// The slot of `key`, made if there is none, and the one that had to leave
    /// for it.
    fn slot_or_new(self: &Arc<Self>, key: &Key) -> (Arc<Slot>, Option<Arc<Slot>>) {
        let mut table = self.table.lock();
        let now = self.now();
        if let Some(slot) = table.slots.get(key) {
            slot.last_used.store(now, Ordering::Relaxed);
            return (Arc::clone(slot), None);
        }
        let mut evicted = None;
        if table.slots.len() >= self.limits.hosts {
            let oldest = table
                .slots
                .iter()
                .min_by_key(|(_, slot)| (!slot.has_ended(), slot.last_used.load(Ordering::Relaxed)))
                .map(|(key, _)| key.clone());
            evicted = oldest.and_then(|oldest| table.slots.remove(&oldest));
        }
        let slot = Arc::new(Slot {
            last_used: AtomicU64::new(now),
            ..Slot::default()
        });
        table.slots.insert(key.clone(), Arc::clone(&slot));
        if !table.swept {
            table.swept = true;
            tokio::spawn(sweep(Arc::downgrade(self), self.limits.sweep));
        }
        (slot, evicted)
    }

    fn holds(&self, key: &Key, slot: &Arc<Slot>) -> bool {
        let table = self.table.lock();
        table
            .slots
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, slot))
    }

    fn remove(&self, key: &Key) -> Option<Arc<Slot>> {
        self.table.lock().slots.remove(key)
    }

    /// Take out what is idle or has ended. False when nothing is left to look at.
    fn take_idle(&self, idle: &mut Vec<Arc<Slot>>) -> bool {
        let mut table = self.table.lock();
        let now = self.now();
        let limit = self.limits.idle.as_nanos() as u64;
        table.slots.retain(|_, slot| {
            let unused = now.saturating_sub(slot.last_used.load(Ordering::Relaxed));
            let keep = unused <= limit && !slot.has_ended();
            if !keep {
                idle.push(Arc::clone(slot));
            }
            keep
        });
        table.swept = !table.slots.is_empty();
        table.swept
    }

    pub async fn stop(&self, tenant_id: &str, device_id: &str) -> bool {
        match self.remove(&(tenant_id.to_owned(), device_id.to_owned())) {
            Some(slot) => slot.end().await,
            None => false,
        }
    }

    /// Forget every host. The caller ends them.
    pub fn clear(&self) {
        self.table.lock().slots.clear();
    }

    /// The hosts that are not being started or stopped right now.
    pub fn managed_snapshot(&self) -> Vec<VscodeSidecarManagedInfo> {
        let table = self.table.lock();
        table
            .slots
            .iter()
            .filter_map(|((tenant_id, device_id), slot)| {
                let host = slot.host.try_lock().ok()?;
                Some(VscodeSidecarManagedInfo {
                    id: format!("vscode-lsp:{tenant_id}:{device_id}"),
                    kind: "vscode-lsp",
                    label: tenant_id.clone(),
                    pid: host.as_ref()?.sidecar.pid,
                    detail: Some(device_id.clone()),
                    stop_unconfirmed: false,
                })
            })
            .collect()
    }
}

/// Ends idle hosts until none are left. It does not keep the table alive.
async fn sweep(hosts: Weak<DeviceLspHosts>, every: Duration) {
    loop {
        tokio::time::sleep(every).await;
        let mut idle = Vec::new();
        let more = match hosts.upgrade() {
            Some(hosts) => hosts.take_idle(&mut idle),
            None => return,
        };
        join_all(idle.iter().map(|slot| slot.end())).await;
        if !more {
            return;
        }
    }
}

/// Start the caller's private system host. The Companion dispatcher supplies
/// both the authenticated device identity and the device-targeted sink.
pub async fn ensure_device_lsp_host(
    state: &VscodeExtensionState,
    tenant_id: &str,
    device_id: &str,
    event_sink: VscodeEventSink,
) -> Result<(), VscodeCommandError> {
    let hosts = &state.device_lsp_hosts;
    let key = (tenant_id.to_owned(), device_id.to_owned());
    loop {
        let (slot, evicted) = hosts.slot_or_new(&key);
        if let Some(evicted) = evicted {
            evicted.end().await;
        }
        let mut host = slot.host.lock().await;
        // Stopped or evicted while this waited. Whoever did that has ended the
        // host or will find none, so this needs a new slot.
        if !hosts.holds(&key, &slot) {
            continue;
        }
        if let Some(current) = host.as_ref().filter(|host| is_running(host)) {
            *current.events.write() = event_sink;
            return Ok(());
        }
        let events = Arc::new(RwLock::new(event_sink));
        let forward = Arc::clone(&events);
        let started = spawn_lsp_host(
            state,
            Arc::new(move |event, frame| {
                let sink = forward.read().clone();
                sink(event, frame);
            }),
        )
        .await;
        return match started {
            Ok(sidecar) => {
                *host = Some(DeviceLspHost { sidecar, events });
                Ok(())
            }
            Err(error) => {
                if hosts.holds(&key, &slot) {
                    hosts.remove(&key);
                }
                Err(error)
            }
        };
    }
}

pub async fn invoke_device_lsp_host(
    state: &VscodeExtensionState,
    tenant_id: &str,
    device_id: &str,
    method: &str,
    payload: serde_json::Value,
) -> Result<String, VscodeCommandError> {
    let not_loaded = || VscodeCommandError::new("not_loaded", "device LSP host not loaded");
    let slot = state
        .device_lsp_hosts
        .slot(&(tenant_id.to_owned(), device_id.to_owned()))
        .ok_or_else(not_loaded)?;
    let sidecar = {
        let host = slot.host.lock().await;
        let running = host.as_ref().filter(|host| is_running(host));
        Arc::clone(&running.ok_or_else(not_loaded)?.sidecar)
    };
    request_sidecar(sidecar.as_ref(), method, payload)
        .await
        .map(|result| result.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Answers every request with its own pid.
    const HOST: &str = r#"
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const { id } = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: process.pid }) + "\n");
});
rl.on("close", () => process.exit(0));
"#;

    struct Devices {
        state: VscodeExtensionState,
        _dir: tempfile::TempDir,
    }

    impl Devices {
        fn new(limits: Limits) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let script = dir.path().join("host.cjs");
            std::fs::write(&script, HOST).unwrap();
            let mut state = VscodeExtensionState::new(dir.path().join("vscode-extensions"));
            state.device_lsp_hosts = Arc::new(DeviceLspHosts::with_limits(limits));
            state.configure_host(script, Some("node".into()), Arc::new(|_, _| {}));
            Self { state, _dir: dir }
        }

        async fn ensure(&self, device: &str) {
            ensure_device_lsp_host(&self.state, "tenant", device, Arc::new(|_, _| {}))
                .await
                .unwrap();
        }

        /// The pid of the host that answers `device`, or the error code.
        async fn ask(&self, device: &str) -> Result<u32, String> {
            let payload = serde_json::json!({});
            invoke_device_lsp_host(&self.state, "tenant", device, "lsp:status", payload)
                .await
                .map(|pid| pid.parse().unwrap())
                .map_err(|error| error.code)
        }

        fn devices(&self) -> Vec<String> {
            let hosts = self.state.managed_snapshot();
            let mut devices: Vec<String> = hosts.into_iter().flat_map(|host| host.detail).collect();
            devices.sort();
            devices
        }
    }

    fn at_most(hosts: usize) -> Limits {
        Limits { hosts, ..LIMITS }
    }

    #[tokio::test]
    async fn a_device_that_comes_back_pushes_nobody_out() {
        let devices = Devices::new(at_most(2));
        devices.ensure("a").await;
        devices.ensure("b").await;
        let before = (devices.ask("a").await, devices.ask("b").await);
        devices.ensure("a").await;
        devices.ensure("b").await;
        assert_eq!((devices.ask("a").await, devices.ask("b").await), before);
        assert!(before.0.is_ok() && before.0 != before.1);
    }

    #[tokio::test]
    async fn a_new_device_takes_the_place_of_the_one_not_used_the_longest() {
        let devices = Devices::new(at_most(2));
        devices.ensure("a").await;
        devices.ensure("b").await;
        let a = devices.ask("a").await.unwrap();
        devices.ensure("c").await;
        assert_eq!(devices.devices(), ["a", "c"]);
        assert_eq!(devices.state.running_hosts(), 2, "the old host has ended");
        assert_eq!(devices.ask("a").await, Ok(a));
        assert_eq!(devices.ask("b").await, Err("not_loaded".into()));
    }

    #[tokio::test]
    async fn devices_that_arrive_together_keep_to_the_limit_and_share_no_start() {
        let devices = Devices::new(at_most(2));
        let arrivals = ["a", "a", "b", "b", "c", "c", "d", "d"];
        join_all(arrivals.map(|device| devices.ensure(device))).await;
        assert_eq!(devices.devices().len(), 2);
        assert_eq!(devices.state.running_hosts(), 2);
    }

    #[tokio::test]
    async fn an_idle_host_ends_without_another_call_and_starts_again_when_needed() {
        let devices = Devices::new(Limits {
            idle: Duration::from_millis(400),
            sweep: Duration::from_millis(50),
            ..LIMITS
        });
        for _ in 0..2 {
            devices.ensure("a").await;
            // Use keeps it alive for longer than the limit.
            for _ in 0..8 {
                tokio::time::sleep(Duration::from_millis(100)).await;
                assert!(devices.ask("a").await.is_ok());
            }
            let deadline = Instant::now() + Duration::from_secs(10);
            while devices.state.running_hosts() > 0 {
                assert!(Instant::now() < deadline, "the idle host still runs");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(devices.ask("a").await, Err("not_loaded".into()));
        }
    }

    #[tokio::test]
    async fn a_host_that_ended_by_itself_is_replaced() {
        let devices = Devices::new(at_most(2));
        devices.ensure("a").await;
        let pid = devices.ask("a").await.unwrap();
        #[cfg(unix)]
        // SAFETY: the host was started by this test and still runs.
        unsafe {
            libc::kill(pid as i32, libc::SIGKILL);
        }
        #[cfg(windows)]
        cognia_core::process_probe::terminate_windows_process_tree(pid);
        while devices.state.running_hosts() > 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(devices.ask("a").await, Err("not_loaded".into()));
        devices.ensure("a").await;
        assert!(devices.ask("a").await.is_ok_and(|now| now != pid));
    }
}
