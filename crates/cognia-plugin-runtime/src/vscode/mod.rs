//! VS Code extension host (Rust side).
//!
//! Spawns the Node sidecar (`sidecar/vscode-ext-host/dist/host.js`) per
//! extension, tells it which sensitive Node modules the extension's
//! permissions allow (`commands.rs:granted_node_modules`; the sidecar's
//! require hook enforces them), and routes JSON-RPC frames between the
//! renderer and the sidecar.
//!
//! Module layout mirrors `src-tauri/src/plugin_api/wasm/`:
//!
//! - [`host`]              — sidecar lifecycle (spawn / kill / health).
//! - [`installer`]         — `.vsix` extraction + checksum.
//! - [`openvsx_download`]  — Open VSX `.vsix` fetch + SHA-256 verification.
//! - [`commands`]          — `tauri::generate_handler!` entry points.
//!
//! `ExtensionRuntime` is published by the Tauri state but not yet read
//! back — the renderer queries runtime telemetry through the Dexie
//! `vscodeExtensionRuntime` table (schema v31). This module reserves the
//! shape so the Phase M3 wiring can write into it without a schema bump.
#![allow(dead_code)]

pub mod commands;
pub mod host;
pub mod installer;
pub mod memento;
pub mod openvsx_download;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};

pub type VscodeEventSink = Arc<dyn Fn(String, String) + Send + Sync + 'static>;

/// Where `.vsix` installs unpack, relative to the data root's `cognia/`.
pub const EXTENSIONS_DIR: &str = "vscode-extensions";
/// Where each extension's storage, Memento and log live, apart from its
/// install so they survive an update or a reinstall.
pub const EXTENSION_STATE_DIR: &str = "vscode-extension-state";

/// The VS Code extension install root for a host whose plugins live in
/// `plugin_install_dir`: its sibling `vscode-extensions`, on every host (the
/// desktop and the headless companion build it this one way).
pub fn extension_install_dir_for(plugin_install_dir: &Path) -> PathBuf {
    plugin_install_dir
        .parent()
        .unwrap_or(plugin_install_dir)
        .join(EXTENSIONS_DIR)
}

/// The state root beside an extension install root.
pub fn extension_state_root_for(extension_install_dir: &Path) -> PathBuf {
    extension_install_dir
        .parent()
        .unwrap_or(extension_install_dir)
        .join(EXTENSION_STATE_DIR)
}

/// One extension's storage directories for one activation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtensionStoragePaths {
    /// `globalStorageUri`.
    pub global: PathBuf,
    /// `storageUri`: per workspace folder, absent with none open.
    pub workspace: Option<PathBuf>,
    /// `logUri`.
    pub log: PathBuf,
}

impl ExtensionStoragePaths {
    pub fn global_memento(&self) -> PathBuf {
        self.global.join("state.json")
    }
    pub fn workspace_memento(&self) -> Option<PathBuf> {
        self.workspace.as_ref().map(|dir| dir.join("state.json"))
    }
}

/// A short, stable directory name for a workspace folder URI.
pub fn workspace_storage_key(workspace_root: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(workspace_root.as_bytes());
    hex::encode(&digest[..12])
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtensionRuntime {
    pub extension_id: String,
    pub generation: String,
    pub sidecar_pid: u32,
    pub last_activated_at: Option<i64>,
    pub last_error: Option<String>,
    pub registered_commands: Vec<String>,
    pub registered_webview_views: Vec<String>,
    pub registered_language_providers: Vec<String>,
}

/// Live process metadata for one running VS Code extension or device-LSP sidecar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VscodeSidecarManagedInfo {
    /// Namespaced id routed by the managed-process registry (`vscode:<id>` or
    /// `vscode-lsp:<device>:<workspace>`).
    pub id: String,
    /// Display label prefix (`vscode` or `vscode-lsp`).
    pub kind: &'static str,
    pub label: String,
    pub pid: u32,
    pub detail: Option<String>,
}

pub struct VscodeExtensionState {
    /// One spawned sidecar per loaded extension.
    pub sidecars: Arc<RwLock<HashMap<String, Arc<host::Sidecar>>>>,
    /// Paired-device LSP hosts never share documents or pending callbacks with
    /// extensions, the local system host, or another device.
    device_lsp_hosts: RwLock<HashMap<(String, String), DeviceLspSlot>>,
    pub runtimes: Arc<RwLock<HashMap<String, ExtensionRuntime>>>,
    pub extension_install_dir: PathBuf,
    /// Server-owned host executable configuration. The desktop wrapper fills
    /// this from the Tauri resource resolver; cognia-server fills it from its
    /// packaged brain layout. Plugin manifests never choose either path.
    pub sidecar_script: RwLock<Option<PathBuf>>,
    pub node_binary: RwLock<Option<String>>,
    /// Host-neutral event bridge for sidecar-initiated JSON-RPC frames.
    pub event_sink: RwLock<Option<VscodeEventSink>>,
    /// What `plugin_vscode_download_vsix` verified about each file it staged,
    /// by path, until the install consumes it. Kept here rather than taken
    /// from the renderer, which could otherwise claim any staged file signed.
    staged_downloads: RwLock<HashMap<PathBuf, StagedDownload>>,
    /// One lock per extension's state directory; see [`Self::state_lease`].
    state_leases: parking_lot::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// One lock per extension; see [`Self::load_turn`].
    load_turns: parking_lot::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Every host process, from its start; see [`Self::spawn_host`].
    hosts: parking_lot::Mutex<HostProcesses>,
}

#[derive(Default)]
struct HostProcesses {
    alive: Vec<std::sync::Weak<host::Sidecar>>,
    /// The app is exiting and starts no more hosts.
    stopped: bool,
}

type DeviceLspSlot = Arc<tokio::sync::Mutex<Option<DeviceLspHost>>>;

struct DeviceLspHost {
    sidecar: Arc<host::Sidecar>,
    events: Arc<RwLock<VscodeEventSink>>,
    last_used_ms: std::sync::atomic::AtomicU64,
}

pub(crate) const MAX_DEVICE_LSP_HOSTS: usize = 8;
pub(crate) const DEVICE_LSP_IDLE_TTL_MS: u64 = 30 * 60 * 1000;

pub(crate) fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// A staged `.vsix` as its download verified it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedDownload {
    pub sha256_hex: String,
    pub signature: openvsx_download::VsixSignature,
}

impl VscodeExtensionState {
    pub fn new(install_dir: PathBuf) -> Self {
        Self {
            sidecars: Arc::new(RwLock::new(HashMap::new())),
            device_lsp_hosts: RwLock::new(HashMap::new()),
            runtimes: Arc::new(RwLock::new(HashMap::new())),
            extension_install_dir: install_dir,
            sidecar_script: RwLock::new(None),
            node_binary: RwLock::new(None),
            event_sink: RwLock::new(None),
            staged_downloads: RwLock::new(HashMap::new()),
            state_leases: parking_lot::Mutex::new(HashMap::new()),
            load_turns: parking_lot::Mutex::new(HashMap::new()),
            hosts: parking_lot::Mutex::default(),
        }
    }

    /// Start a host process. The only way to start one: the exit of the app
    /// has to end it from now on, before any table lists it.
    pub(crate) async fn spawn_host(
        &self,
        request: host::SpawnRequest,
    ) -> Result<Arc<host::Sidecar>, host::SidecarError> {
        let sidecar = Arc::new(host::Sidecar::spawn(request).await?);
        let stopped = {
            let mut hosts = self.hosts.lock();
            hosts.alive.retain(|host| host.strong_count() > 0);
            hosts.alive.push(Arc::downgrade(&sidecar));
            hosts.stopped
        };
        if stopped {
            sidecar.kill().await;
            return Err(host::SidecarError::SpawnFailed(
                "the app is exiting".to_string(),
            ));
        }
        Ok(sidecar)
    }

    #[cfg(test)]
    pub(crate) fn running_hosts(&self) -> usize {
        self.hosts
            .lock()
            .alive
            .iter()
            .filter_map(std::sync::Weak::upgrade)
            .filter(|host| host.exit().is_none())
            .count()
    }

    /// Wait for exclusive use of an extension's state directory. An activation
    /// holds it from reading the Mementos until their last write is on disk,
    /// which can be after its process ended; an uninstall holds it to delete.
    /// A running generation keeps it, so the wait is limited to `wait`.
    pub async fn state_lease(
        &self,
        extension_id: &str,
        wait: Duration,
    ) -> Result<memento::StateLease, tokio::time::error::Elapsed> {
        let lease = Arc::clone(
            self.state_leases
                .lock()
                .entry(extension_id.to_string())
                .or_default(),
        );
        tokio::time::timeout(wait, lease.lock_owned()).await
    }

    /// Wait for the turn to change which host runs an extension. A load holds it
    /// from checking the files until its host is in `sidecars`; whoever removes
    /// the files or ends every host holds it too, so no host appears behind it.
    /// Take it before [`Self::state_lease`].
    pub async fn load_turn(&self, extension_id: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let turn = Arc::clone(
            self.load_turns
                .lock()
                .entry(extension_id.to_string())
                .or_default(),
        );
        turn.lock_owned().await
    }

    /// Extensions whose turn is taken now: their host may not be in `sidecars` yet.
    pub(crate) fn taken_load_turns(&self) -> Vec<String> {
        self.load_turns
            .lock()
            .iter()
            .filter(|(_, turn)| turn.try_lock().is_err())
            .map(|(id, _)| id.clone())
            .collect()
    }

    /// Remember what the download verified about a file it staged.
    pub fn remember_staged_download(&self, downloaded: &openvsx_download::DownloadedVsix) {
        self.staged_downloads.write().insert(
            PathBuf::from(&downloaded.temp_path),
            StagedDownload {
                sha256_hex: downloaded.sha256_hex.clone(),
                signature: downloaded.signature,
            },
        );
    }

    /// What the download verified about the staged file at `path`, forgotten
    /// as it is read: each staged file installs once.
    pub fn take_staged_download(&self, path: &Path) -> Option<StagedDownload> {
        self.staged_downloads.write().remove(path)
    }

    pub fn configure_host(
        &self,
        sidecar_script: PathBuf,
        node_binary: Option<String>,
        event_sink: VscodeEventSink,
    ) {
        *self.sidecar_script.write() = Some(sidecar_script);
        *self.node_binary.write() = node_binary;
        *self.event_sink.write() = Some(event_sink);
    }

    pub fn emit_rpc_frame(&self, event_name: String, raw_frame: String) {
        if let Some(sink) = self.event_sink.read().as_ref().cloned() {
            sink(event_name, raw_frame);
        }
    }

    pub fn extension_dir(&self, extension_id: &str) -> PathBuf {
        self.extension_install_dir
            .join(super::sanitize_plugin_id(extension_id))
    }

    /// `<data>/cognia/vscode-extension-state/<id>`.
    pub fn state_dir(&self, extension_id: &str) -> PathBuf {
        extension_state_root_for(&self.extension_install_dir)
            .join(super::sanitize_plugin_id(extension_id))
    }

    /// The storage directories for one activation, created on disk.
    pub fn storage_paths(
        &self,
        extension_id: &str,
        workspace_root: Option<&str>,
    ) -> std::io::Result<ExtensionStoragePaths> {
        let root = self.state_dir(extension_id);
        let paths = ExtensionStoragePaths {
            global: root.join("global"),
            workspace: workspace_root
                .filter(|root| !root.is_empty())
                .map(|workspace| {
                    root.join("workspace")
                        .join(workspace_storage_key(workspace))
                }),
            log: root.join("log"),
        };
        std::fs::create_dir_all(&paths.global)?;
        std::fs::create_dir_all(&paths.log)?;
        if let Some(workspace) = &paths.workspace {
            std::fs::create_dir_all(workspace)?;
        }
        Ok(paths)
    }

    /// Non-blocking snapshot of all live VS Code extension sidecars and
    /// paired-device LSP sidecars for the managed-process registry.
    pub fn managed_snapshot(&self) -> Vec<VscodeSidecarManagedInfo> {
        let mut out = Vec::new();
        for (extension_id, sidecar) in self.sidecars.read().iter() {
            out.push(VscodeSidecarManagedInfo {
                id: format!("vscode:{extension_id}"),
                kind: "vscode",
                label: extension_id.clone(),
                pid: sidecar.pid,
                detail: Some(extension_id.clone()),
            });
        }
        let slots: Vec<((String, String), DeviceLspSlot)> = self
            .device_lsp_hosts
            .read()
            .iter()
            .map(|(k, v)| (k.clone(), Arc::clone(v)))
            .collect();
        for ((device_id, workspace_root), slot) in slots {
            if let Ok(guard) = slot.try_lock() {
                if let Some(host) = guard.as_ref() {
                    out.push(VscodeSidecarManagedInfo {
                        id: format!("vscode-lsp:{device_id}:{workspace_root}"),
                        kind: "vscode-lsp",
                        label: device_id.clone(),
                        pid: host.sidecar.pid,
                        detail: Some(workspace_root),
                    });
                }
            }
        }
        out
    }

    /// Kill a single managed VS Code sidecar by its registry id (`vscode:<id>`
    /// or `vscode-lsp:<device>:<workspace>`). Returns `true` if one was stopped.
    pub async fn stop_managed_sidecar(&self, managed_id: &str) -> bool {
        if let Some(ext_id) = managed_id.strip_prefix("vscode:") {
            let sidecar = self.sidecars.write().remove(ext_id);
            self.runtimes.write().remove(ext_id);
            if let Some(sidecar) = sidecar {
                sidecar.kill().await;
                return true;
            }
            return false;
        }
        if let Some(rest) = managed_id.strip_prefix("vscode-lsp:") {
            if let Some((device_id, workspace_root)) = rest.split_once(':') {
                let key = (device_id.to_string(), workspace_root.to_string());
                let slot = self.device_lsp_hosts.write().remove(&key);
                if let Some(slot) = slot {
                    let host = slot.lock().await.take();
                    if let Some(host) = host {
                        host.sidecar.kill().await;
                        return true;
                    }
                }
            }
        }
        false
    }

    /// End every host process for good (app exit), also one that is still
    /// loading its extension.
    pub async fn stop_all_sidecars(&self) {
        let hosts: Vec<Arc<host::Sidecar>> = {
            let mut hosts = self.hosts.lock();
            hosts.stopped = true;
            hosts
                .alive
                .iter()
                .filter_map(std::sync::Weak::upgrade)
                .collect()
        };
        self.sidecars.write().clear();
        self.runtimes.write().clear();
        self.device_lsp_hosts.write().clear();
        futures_util::future::join_all(hosts.iter().map(|host| host.kill())).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_state_starts_empty() {
        let state = VscodeExtensionState::new(PathBuf::from("/tmp"));
        assert!(state.sidecars.read().is_empty());
        assert!(state.runtimes.read().is_empty());
        assert!(state.sidecar_script.read().is_none());
        assert!(state.event_sink.read().is_none());
    }

    #[test]
    fn state_lives_beside_the_install_root_and_is_per_workspace() {
        let data = tempfile::tempdir().unwrap();
        let plugins = data.path().join("cognia").join("plugins");
        let installs = extension_install_dir_for(&plugins);
        assert_eq!(installs, data.path().join("cognia").join(EXTENSIONS_DIR));
        let state = VscodeExtensionState::new(installs);
        let first = state
            .storage_paths("acme.tools", Some("file:///work/a"))
            .unwrap();
        let second = state
            .storage_paths("acme.tools", Some("file:///work/b"))
            .unwrap();
        assert_eq!(
            first.global,
            data.path()
                .join("cognia")
                .join(EXTENSION_STATE_DIR)
                .join("acme.tools")
                .join("global")
        );
        assert!(first.global.is_dir() && first.log.is_dir());
        assert_ne!(first.workspace, second.workspace);
        assert!(first.workspace.as_ref().unwrap().is_dir());
        assert_eq!(
            state.storage_paths("acme.tools", None).unwrap().workspace,
            None
        );
        assert_eq!(
            state
                .storage_paths("acme.tools", Some(""))
                .unwrap()
                .workspace,
            None
        );
    }

    #[tokio::test]
    async fn waiting_for_a_held_state_lease_ends_with_an_error() {
        let state = VscodeExtensionState::new(PathBuf::from("/tmp"));
        let wait = Duration::from_millis(50);
        let held = state.state_lease("acme.tools", wait).await.unwrap();
        assert!(state.state_lease("acme.tools", wait).await.is_err());
        assert!(state.state_lease("acme.other", wait).await.is_ok());
        drop(held);
        assert!(state.state_lease("acme.tools", wait).await.is_ok());
    }

    #[test]
    fn extension_dir_is_sanitized() {
        let state = VscodeExtensionState::new(PathBuf::from("/tmp"));
        let dir = state.extension_dir("../boom");
        assert_eq!(dir.file_name().unwrap(), ".._boom");
    }

    #[test]
    fn configured_event_sink_receives_namespaced_raw_frames() {
        let state = VscodeExtensionState::new(PathBuf::from("/tmp"));
        let received = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let received_for_sink = Arc::clone(&received);
        state.configure_host(
            PathBuf::from("/opt/cognia/vscode-ext-host/dist/host.js"),
            Some("node22".to_string()),
            Arc::new(move |event, frame| received_for_sink.lock().push((event, frame))),
        );
        state.emit_rpc_frame(
            "vscode://rpc/demo_ext".into(),
            "{\"jsonrpc\":\"2.0\"}".into(),
        );

        assert_eq!(
            received.lock().as_slice(),
            &[(
                "vscode://rpc/demo_ext".to_string(),
                "{\"jsonrpc\":\"2.0\"}".to_string()
            )]
        );
        assert_eq!(state.node_binary.read().as_deref(), Some("node22"));
    }

    #[tokio::test]
    async fn managed_snapshot_and_stop_are_noop_when_empty() {
        let state = VscodeExtensionState::new(PathBuf::from("/tmp"));
        assert!(state.managed_snapshot().is_empty());
        assert!(!state.stop_managed_sidecar("vscode:missing").await);
        assert!(!state.stop_managed_sidecar("vscode-lsp:dev1:/work").await);
        state.stop_all_sidecars().await;
        assert!(state.managed_snapshot().is_empty());
    }
}
