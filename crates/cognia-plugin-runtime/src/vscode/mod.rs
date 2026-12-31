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
//! - [`outbox`]            — frames that wait for a sidecar to read them.
//! - [`processes`]         — what a sidecar started, ended after it.
//! - [`device_lsp`]        — the language-server hosts of paired devices.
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
pub mod device_lsp;
pub mod host;
pub mod installer;
pub mod memento;
pub mod openvsx_download;
mod outbox;
mod processes;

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

/// Prefix of the managed id of a process that an ended host has left running.
const LEFT_PROCESS_PREFIX: &str = "vscode:process:";

/// Live process metadata for one running VS Code extension or device-LSP
/// sidecar, or for a process one of them has left running.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VscodeSidecarManagedInfo {
    /// Namespaced id routed by the managed-process registry (`vscode:<id>`,
    /// `vscode:process:<pid>` or `vscode-lsp:<tenant>:<device>`).
    pub id: String,
    /// Display label prefix (`vscode` or `vscode-lsp`).
    pub kind: &'static str,
    pub label: String,
    pub pid: u32,
    pub detail: Option<String>,
    /// Its host has ended and could not stop it.
    pub stop_unconfirmed: bool,
}

pub struct VscodeExtensionState {
    /// One spawned sidecar per loaded extension.
    pub sidecars: Arc<RwLock<HashMap<String, Arc<host::Sidecar>>>>,
    device_lsp_hosts: Arc<device_lsp::DeviceLspHosts>,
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
    /// What ended hosts have left running.
    left_processes: Arc<processes::LeftProcesses>,
}

#[derive(Default)]
struct HostProcesses {
    running: Vec<host::RunningHost>,
    /// The app is exiting and starts no more hosts.
    stopped: bool,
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
            device_lsp_hosts: Arc::default(),
            runtimes: Arc::new(RwLock::new(HashMap::new())),
            extension_install_dir: install_dir,
            sidecar_script: RwLock::new(None),
            node_binary: RwLock::new(None),
            event_sink: RwLock::new(None),
            staged_downloads: RwLock::new(HashMap::new()),
            state_leases: parking_lot::Mutex::new(HashMap::new()),
            load_turns: parking_lot::Mutex::new(HashMap::new()),
            hosts: parking_lot::Mutex::default(),
            left_processes: Arc::default(),
        }
    }

    /// Start a host process. The only way to start one: the exit of the app
    /// has to end it from now on, before any table lists it.
    pub(crate) async fn spawn_host(
        &self,
        request: host::SpawnRequest,
    ) -> Result<Arc<host::Sidecar>, host::SidecarError> {
        // What the last host of this extension left running would do the same
        // work twice.
        self.left_processes
            .retry(|left| left.extension_id == request.extension_id)
            .await;
        let left = Arc::clone(&self.left_processes);
        let sidecar = Arc::new(host::Sidecar::spawn(request, left).await?);
        let stopped = {
            let mut hosts = self.hosts.lock();
            hosts.running.retain(|host| !host.has_ended());
            hosts.running.push(host::RunningHost::of(&sidecar));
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
        let hosts = self.hosts.lock();
        hosts
            .running
            .iter()
            .filter(|host| !host.has_ended())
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

    /// Non-blocking snapshot of all live VS Code extension sidecars,
    /// paired-device LSP sidecars and processes that could not be stopped, for
    /// the managed-process registry.
    pub fn managed_snapshot(&self) -> Vec<VscodeSidecarManagedInfo> {
        let mut out = Vec::new();
        for (extension_id, sidecar) in self.sidecars.read().iter() {
            out.push(VscodeSidecarManagedInfo {
                id: format!("vscode:{extension_id}"),
                kind: "vscode",
                label: extension_id.clone(),
                pid: sidecar.pid,
                detail: Some(extension_id.clone()),
                stop_unconfirmed: false,
            });
        }
        out.extend(self.device_lsp_hosts.managed_snapshot());
        for left in self.left_processes.list() {
            let pid = left.group.leader().pid;
            out.push(VscodeSidecarManagedInfo {
                id: format!("{LEFT_PROCESS_PREFIX}{pid}"),
                kind: "vscode",
                label: left.extension_id,
                pid,
                detail: None,
                stop_unconfirmed: true,
            });
        }
        out
    }

    /// Stop what one registry id names (see [`VscodeSidecarManagedInfo::id`]).
    /// Returns whether something was stopped and nothing of it runs any more.
    pub async fn stop_managed_sidecar(&self, managed_id: &str) -> bool {
        if let Some(pid) = managed_id.strip_prefix(LEFT_PROCESS_PREFIX) {
            let Ok(pid) = pid.parse::<u32>() else {
                return false;
            };
            return self
                .left_processes
                .retry(|left| left.group.leader().pid == pid)
                .await
                .unwrap_or(false);
        }
        if let Some(ext_id) = managed_id.strip_prefix("vscode:") {
            let sidecar = self.sidecars.write().remove(ext_id);
            self.runtimes.write().remove(ext_id);
            return match sidecar {
                Some(sidecar) => sidecar.kill().await,
                None => false,
            };
        }
        match managed_id
            .strip_prefix("vscode-lsp:")
            .and_then(|rest| rest.split_once(':'))
        {
            Some((tenant_id, device_id)) => self.device_lsp_hosts.stop(tenant_id, device_id).await,
            None => false,
        }
    }

    /// End every host process for good (app exit), also one that is still
    /// loading its extension. Returns whether everything has ended; what has not
    /// is in [`Self::managed_snapshot`].
    pub async fn stop_all_sidecars(&self) -> bool {
        let running = {
            let mut hosts = self.hosts.lock();
            hosts.stopped = true;
            hosts.running.clone()
        };
        // Dropping the last handle of a host tells it to stop too.
        self.sidecars.write().clear();
        self.runtimes.write().clear();
        self.device_lsp_hosts.clear();
        let (left_gone, hosts_gone) = tokio::join!(
            self.left_processes.retry(|_| true),
            futures_util::future::join_all(running.into_iter().map(|host| host.stop())),
        );
        left_gone.unwrap_or(true) && hosts_gone.into_iter().all(|gone| gone)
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

    /// What a host could not stop is listed under an id of its own, and can be
    /// stopped by it, by the next start of the extension, or at the end.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_process_left_running_is_listed_until_it_is_stopped() {
        use cognia_core::process_group::ProcessGroup;

        let state = VscodeExtensionState::new(PathBuf::from("/tmp"));
        let leave_one = || {
            let mut child = std::process::Command::new("/bin/sleep")
                .arg("60")
                .spawn()
                .unwrap();
            let left = processes::LeftProcess {
                extension_id: "acme.tools".into(),
                group: ProcessGroup::led_by(child.id()).unwrap(),
            };
            state.left_processes.note(left, false);
            let id = format!("{LEFT_PROCESS_PREFIX}{}", child.id());
            std::thread::spawn(move || child.wait());
            id
        };

        let id = leave_one();
        let listed = state.managed_snapshot();
        assert_eq!(listed.len(), 1);
        assert_eq!(
            (&listed[0].id, listed[0].label.as_str()),
            (&id, "acme.tools")
        );
        assert!(!state.stop_managed_sidecar("vscode:process:1").await);
        assert!(state.stop_managed_sidecar(&id).await);
        assert!(!state.stop_managed_sidecar(&id).await);

        leave_one();
        let start = state.spawn_host(host::SpawnRequest {
            extension_id: "acme.tools".into(),
            extension_path: "/".into(),
            generation: "next".into(),
            node_binary: None,
            sidecar_script: None,
        });
        assert!(start.await.is_err(), "there is no script");
        assert!(state.managed_snapshot().is_empty());

        leave_one();
        assert!(state.stop_all_sidecars().await);
        assert!(state.managed_snapshot().is_empty());
    }

    #[tokio::test]
    async fn managed_snapshot_and_stop_are_noop_when_empty() {
        let state = VscodeExtensionState::new(PathBuf::from("/tmp"));
        assert!(state.managed_snapshot().is_empty());
        assert!(!state.stop_managed_sidecar("vscode:missing").await);
        assert!(!state.stop_managed_sidecar("vscode-lsp:dev1:/work").await);
        assert!(state.stop_all_sidecars().await);
        assert!(state.managed_snapshot().is_empty());
    }
}
