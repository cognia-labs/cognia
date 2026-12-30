//! Plugin API — Rust-side handlers for the `plugin_*` Tauri commands invoked
//! by `lib/plugin/**` on the frontend.
//!
//! Closes the desktop-runtime gap documented in ADR 0016. The TS-side
//! `PluginManager` is the canonical "in-memory + IndexedDB" authority for
//! plugin metadata; this module is the "filesystem-side authority" that
//! persists install dirs, runtime state files, and the permission ledger
//! under `<app_data>/cognia/plugins/<plugin_id>/`.
//!
//! # Module layout
//!
//! - [`error`] — `PluginError` + `Result<T>`.
//! - [`lifecycle`] — load / enable / disable / unload / install / uninstall /
//!   get_all / runtime_snapshot / set_state / get_state.
//! - [`permissions`] — grant / list / revoke.
//! - [`api_bridge`] — generic `plugin_api_invoke` / `plugin_api_batch_invoke`
//!   pass-through.
//! - [`media_entry`] — sniffed, size-capped plugin media (local entries and
//!   user-requested remote HTTPS items) returned as base64 for `blob:` URLs.
//! - [`commands`] — re-exports for `tauri::generate_handler!`.
//!
//! # State model
//!
//! `PluginRuntimeState` is registered exactly once via `.manage()` in
//! `lib.rs` before the `.invoke_handler` call. Shared mutable maps use
//! `parking_lot::RwLock<HashMap<…>>` — no `dashmap` dep is needed because
//! the plugin runtime is low-frequency (sub-100 Hz).

pub mod api_bridge;
mod archive_limits;
pub mod backup;
pub mod cli_exec;
pub mod cogpack_transfer;
pub mod command_hooks;
pub mod commands;
pub mod config_env;
mod contained_path;
pub mod context_menu;
mod contract;
pub mod dev_reload;
pub mod devtools;
pub mod endpoints;
pub mod error;
pub mod executions;
pub mod fs_watcher;
pub mod generated_files;
pub mod github;
pub mod lifecycle;
pub mod local_package;
pub mod managed_ide_dev;
pub mod marketplace;
pub mod media_entry;
pub mod node_runtime;
/// OS notifications through the Tauri plugin; `tauri-host` only (ADR-0196).
#[cfg(feature = "tauri-host")]
pub mod notification;
pub mod permissions;
mod plugin_data;
mod plugin_db;
pub mod plugin_tree;
pub mod persistent_processes;
pub mod process_ops;
pub mod python;
pub mod scan;
pub mod shortcut_ops;
pub mod signature;
pub mod tray_items;
pub mod vscode;
pub mod wasm;
/// Plugin-owned webview windows; `tauri-host` only (ADR-0196).
#[cfg(feature = "tauri-host")]
pub mod window_ops;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};

pub use error::{PluginError, Result};

/// Folder of host-owned state inside the plugin install directory.
pub(crate) const HOST_STATE_DIR: &str = ".host-state";

/// Least-privilege network rule mirrored from `manifest.networkAccess.rules`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkAccessRule {
    pub domain: String,
    pub methods: Vec<String>,
    pub paths: Vec<String>,
    /// Admitted URL schemes. HTTPS only when omitted.
    #[serde(default)]
    pub protocols: Option<Vec<String>>,
    /// Admitted destination ports. The scheme's standard port when omitted.
    #[serde(default)]
    pub ports: Option<Vec<u16>>,
}

impl NetworkAccessRule {
    /// Same defaults as `evaluateNetworkRequest`
    /// (`lib/plugin/security/network-allowlist.ts`).
    fn admits_origin(&self, scheme: &str, port: u16) -> bool {
        let scheme_admitted = match &self.protocols {
            Some(protocols) => protocols.iter().any(|p| p.eq_ignore_ascii_case(scheme)),
            None => scheme == "https",
        };
        scheme_admitted
            && match &self.ports {
                Some(ports) => ports.contains(&port),
                None => port == if scheme == "https" { 443 } else { 80 },
            }
    }
}

/// Snapshot of one plugin returned by `plugin_runtime_snapshot` and listed by
/// `plugin_get_all`. Kept minimal on purpose — TS owns rich metadata.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginRuntimeSnapshot {
    pub plugin_id: String,
    pub version: String,
    pub status: String,
    pub last_error: Option<String>,
    pub loaded_at: Option<String>,
    pub install_path: String,
}

/// Cached result of one `collect_command_hooks` pass
/// (`crates/cognia-plugin-runtime/src/command_hooks.rs`). `signature` fingerprints the enabled
/// ledger plus each manifest's resolved path, mtime, and length — an
/// enable/disable flip, install, or manifest rewrite changes it and forces a
/// recollect; other dispatches reuse `plugins` without touching disk.
#[derive(Debug, Clone)]
pub struct CachedCommandHooks {
    pub signature: String,
    /// Each contributing plugin's id and bound `commandHooks` block.
    pub plugins: Vec<(String, serde_json::Map<String, serde_json::Value>)>,
}

/// One persisted permission entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionGrant {
    pub plugin_id: String,
    pub permission: String,
    pub granted_by: String,
    pub granted_at: String,
    pub expires_at: Option<String>,
}

/// In-memory record for one plugin.
#[derive(Debug, Clone)]
pub struct PluginRecord {
    pub snapshot: PluginRuntimeSnapshot,
    /// Free-form runtime state blob managed via `plugin_set_state` /
    /// `plugin_get_state`. Mirrored to disk lazily on every set.
    pub runtime_state: serde_json::Value,
}

pub enum NodePluginProcessState {
    Launching {
        generation: uuid::Uuid,
        action_gate: Arc<tokio::sync::RwLock<()>>,
    },
    Running {
        generation: uuid::Uuid,
        child: Arc<tokio::sync::Mutex<tokio::process::Child>>,
        action_gate: Arc<tokio::sync::RwLock<()>>,
    },
}

/// Tauri-managed state for the plugin runtime. Cloning a field's `Arc` is
/// cheap; the lock granularity is per-field so map traversal doesn't block
/// permission grants and vice-versa.
#[derive(Clone)]
pub struct PluginRuntimeState {
    pub plugins: Arc<RwLock<HashMap<String, PluginRecord>>>,
    pub permissions: Arc<RwLock<HashMap<String, Vec<PermissionGrant>>>>,
    /// LocalProfile currently authenticated by the native account boundary.
    /// Permission ledgers are unreachable while this is `None`.
    active_account: Arc<RwLock<Option<String>>>,
    /// Per-plugin network egress allowlist for `network:fetch`/`download`/
    /// `upload`, declared in `manifest.networkAccess.allowedDomains`. A plugin
    /// with no entry is denied; `["*"]` is the explicit unrestricted-host
    /// declaration and `["none"]`/empty denies all network.
    pub network_allowlist: Arc<RwLock<HashMap<String, Vec<String>>>>,
    /// Optional method/path rules. No map entry preserves legacy domain-only
    /// behavior; a present empty list denies every request.
    pub network_rules: Arc<RwLock<HashMap<String, Vec<NetworkAccessRule>>>>,
    /// Access to ports of the plugin's own persistent processes. They need no
    /// entry in the domain allowlist: see `persistent_processes`.
    pub network_process_rules:
        Arc<RwLock<HashMap<String, Vec<persistent_processes::ProcessAccessRule>>>>,
    /// `manifest.persistentProcesses`, mirrored at load. A plugin without an
    /// entry can start none.
    pub(crate) persistent_declarations: Arc<
        RwLock<
            HashMap<
                String,
                std::collections::BTreeMap<String, persistent_processes::MirroredDeclaration>,
            >,
        >,
    >,
    /// `manifest.endpoints`, mirrored at load. See `endpoints`.
    pub(crate) endpoint_declarations: Arc<
        RwLock<HashMap<String, std::collections::BTreeMap<String, endpoints::MirroredEndpoint>>>,
    >,
    /// Held while an endpoint file is read, changed and written back.
    pub(crate) endpoint_writes: Arc<Mutex<()>>,
    /// Actions that the user confirmed and that still run, by run id.
    pub(crate) endpoint_actions: Arc<Mutex<HashMap<String, endpoints::ConfirmedAction>>>,
    pub(crate) cancellable_calls: endpoints::Calls,
    pub plugin_install_dir: PathBuf,
    /// Host-owned metadata stored outside every individual plugin directory.
    /// Plugin filesystem grants are never allowed to overlap this tree.
    pub plugin_state_dir: PathBuf,
    /// Filesystem watchers keyed by `watch_id`. Holding a watcher in this
    /// map is what keeps it alive — dropping it cancels the watch.
    pub fs_watchers: Arc<RwLock<HashMap<String, fs_watcher::FsWatchHandle>>>,
    /// Registered shortcuts keyed by `<plugin_id>:<shortcut>`.
    pub shortcuts: Arc<RwLock<HashMap<String, shortcut_ops::ShortcutRecord>>>,
    /// Registered context-menu items keyed by `<plugin_id>:<item.id>`.
    pub context_menus: Arc<RwLock<HashMap<String, context_menu::ContextMenuRecord>>>,
    /// Registered tray items keyed by `<plugin_id>:<item.id>`. Mirrors the
    /// context-menu pattern; the renderer merges these into the tray menu
    /// under "All Commands ▶ Plugins".
    pub tray_items: Arc<RwLock<HashMap<String, tray_items::TrayItemRecord>>>,
    /// Managed shell handles are separate from the legacy PID-only Tauri endpoint.
    pub(crate) shell_processes: Arc<RwLock<HashMap<String, process_ops::ShellProcess>>>,
    /// Tracked spawned process IDs keyed by `process_id`.
    pub processes: Arc<RwLock<HashMap<String, process_ops::ProcessRecord>>>,
    /// Verified bundled Node plugin launch state keyed by plugin id. The renderer only
    /// receives an opaque lifecycle proxy and never imports Node APIs.
    pub node_plugin_processes: Arc<Mutex<HashMap<String, NodePluginProcessState>>>,
    /// Lazily-opened per-plugin SQLite connections for non-transactional
    /// `ctx.db.*` operations, keyed by plugin id. The inner `Mutex` serialises
    /// access so the connection (which is `!Sync`) can live in shared state.
    pub db_connections: Arc<plugin_db::ConnectionCache>,
    db_openers: Arc<Mutex<plugin_db::Openers>>,
    /// Open `ctx.db.transaction()` sessions, each on its own connection so
    /// that transactions and ordinary queries never collide. Dropping an entry
    /// rolls the transaction back.
    pub(crate) db_transactions: Arc<RwLock<plugin_db::Transactions>>,
    /// Host-owned managed IDE state uses a separate cache and database from
    /// arbitrary plugin SQL, keyed by plugin id and cleared at account teardown.
    pub(crate) managed_ide_connections: Arc<plugin_db::ConnectionCache>,
    /// Per-plugin allowlist of shell commands (program names) the plugin
    /// declared in its manifest `shellCommands`. DENY-by-default: a plugin with
    /// no entry — or an empty list — may execute NO command. This is the
    /// declarative half of the shell capability gate (the user-consent +
    /// `shell:execute` permission is the other half).
    pub shell_allowlist: Arc<RwLock<HashMap<String, Vec<String>>>>,
    /// Per-plugin declared custom external URL schemes (from `manifest.allowedExternalSchemes`).
    /// `https` is always allowed; non-https schemes require explicit manifest declaration and
    /// must not appear in the forbidden scheme denylist.
    pub external_url_schemes: Arc<RwLock<HashMap<String, Vec<String>>>>,
    /// Memoized `collect_command_hooks` merge product used by the hooks
    /// pipeline (`crates/cognia-plugin-runtime/src/command_hooks.rs`). Without it every hook
    /// dispatch would read + parse every enabled plugin manifest off disk.
    /// Self-invalidating: the cached signature covers the enabled ledger and
    /// each manifest's mtime+len, so ledger or file changes recompute
    /// automatically — no explicit invalidation wiring required.
    pub command_hooks_cache: Arc<RwLock<Option<CachedCommandHooks>>>,
    pub(crate) installed_manifest_cache:
        Arc<RwLock<HashMap<String, command_hooks::CachedInstalledManifest>>>,
}

/// True when `program` matches an entry in `allowlist` by file stem.
/// DENY-by-default: an empty allowlist or empty program name yields `false`.
/// Matches on the file stem so a declared `git` tolerates `git` / `git.exe` /
/// an absolute path ending in `git`, but never an undeclared command. Shared
/// by the TS-plugin shell gate (`PluginRuntimeState::shell_command_allowed`)
/// and the WASM `process.exec` gate (`wasm::capabilities::process`) so both
/// enforce identical semantics from a single source of truth.
pub(crate) fn program_in_allowlist(allowlist: &[String], program: &str) -> bool {
    let stem = |s: &str| {
        std::path::Path::new(s.trim())
            .file_stem()
            .and_then(|x| x.to_str())
            .unwrap_or(s)
            .to_ascii_lowercase()
    };
    let prog = stem(program);
    if prog.is_empty() {
        return false;
    }
    allowlist
        .iter()
        .any(|c| !c.trim().is_empty() && stem(c) == prog)
}

impl PluginRuntimeState {
    /// Construct a fresh runtime state. `install_dir` is created lazily on
    /// first write — we don't fail construction if the parent doesn't yet
    /// exist (the parent is `<app_data>/cognia` which `dirs::data_dir()` may
    /// also report as `None` on stripped platforms).
    pub fn new(install_dir: PathBuf) -> Self {
        let plugin_state_dir = install_dir.join(HOST_STATE_DIR);
        let state = Self {
            plugins: Arc::new(RwLock::new(HashMap::new())),
            permissions: Arc::new(RwLock::new(HashMap::new())),
            active_account: Arc::new(RwLock::new(None)),
            network_allowlist: Arc::new(RwLock::new(HashMap::new())),
            network_rules: Arc::new(RwLock::new(HashMap::new())),
            network_process_rules: Arc::new(RwLock::new(HashMap::new())),
            persistent_declarations: Arc::new(RwLock::new(HashMap::new())),
            endpoint_declarations: Arc::new(RwLock::new(HashMap::new())),
            endpoint_writes: Arc::new(Mutex::new(())),
            endpoint_actions: Arc::new(Mutex::new(HashMap::new())),
            cancellable_calls: Arc::new(Mutex::new(HashMap::new())),
            plugin_install_dir: install_dir,
            plugin_state_dir,
            fs_watchers: Arc::new(RwLock::new(HashMap::new())),
            shortcuts: Arc::new(RwLock::new(HashMap::new())),
            context_menus: Arc::new(RwLock::new(HashMap::new())),
            tray_items: Arc::new(RwLock::new(HashMap::new())),
            shell_processes: Arc::new(RwLock::new(HashMap::new())),
            processes: Arc::new(RwLock::new(HashMap::new())),
            node_plugin_processes: Arc::new(Mutex::new(HashMap::new())),
            db_connections: Arc::default(),
            db_openers: Arc::default(),
            db_transactions: Arc::new(RwLock::new(HashMap::new())),
            managed_ide_connections: Arc::default(),
            shell_allowlist: Arc::new(RwLock::new(HashMap::new())),
            external_url_schemes: Arc::new(RwLock::new(HashMap::new())),
            command_hooks_cache: Arc::new(RwLock::new(None)),
            installed_manifest_cache: Arc::new(RwLock::new(HashMap::new())),
        };
        backup::recover_restore_transactions_for_state(&state);
        let recovery = marketplace::recover_update_transactions_for_state(&state);
        if recovery.recovered_transactions > 0 || recovery.discarded_transactions > 0 {
            log::info!(
                "recovered {} and discarded {} interrupted plugin update transactions",
                recovery.recovered_transactions,
                recovery.discarded_transactions
            );
        }
        for failure in recovery.failures {
            log::error!("{failure}");
        }
        state
    }

    /// Select the only LocalProfile whose plugin grants may be read. Changing
    /// profiles drops the in-memory cache before any ledger lookup can occur.
    pub fn activate_account(&self, local_account_id: &str) -> Result<()> {
        let local_account_id = validate_plugin_id_path_component(local_account_id)?;
        let mut active = self.active_account.write();
        if active.as_deref() != Some(local_account_id.as_str()) {
            self.permissions.write().clear();
            self.shell_processes.write().clear();
            self.clear_databases();
            endpoints::release_actions(self);
            *active = Some(local_account_id);
        }
        Ok(())
    }

    pub fn clear_account(&self) {
        let mut active = self.active_account.write();
        self.permissions.write().clear();
        self.shell_processes.write().clear();
        self.clear_databases();
        endpoints::release_actions(self);
        *active = None;
    }

    pub(crate) fn active_account_id(&self) -> Result<String> {
        self.active_account
            .read()
            .clone()
            .ok_or_else(|| PluginError::Internal("plugin account is locked or unbound".into()))
    }

    /// Replace a plugin's declared shell-command allowlist (from its manifest
    /// `shellCommands`). Called by `plugin_set_shell_allowlist` at load.
    pub fn set_shell_allowlist(&self, plugin_id: &str, commands: Vec<String>) {
        let mut allowed = self.shell_allowlist.write();
        self.shell_processes.write().retain(|_, child| {
            child.plugin_id != plugin_id || program_in_allowlist(&commands, &child.program)
        });
        allowed.insert(plugin_id.to_string(), commands);
    }

    /// True when `program` is in the plugin's declared shell-command allowlist.
    /// DENY-by-default. Matches on the command's file stem so a plugin that
    /// declares `git` tolerates `git` / `git.exe` / an absolute path ending in
    /// `git`, but never a command the manifest never declared.
    pub fn shell_command_allowed(&self, plugin_id: &str, program: &str) -> bool {
        self.shell_allowlist
            .read()
            .get(plugin_id)
            .is_some_and(|cmds| program_in_allowlist(cmds, program))
    }

    /// Replace a plugin's declared `allowedExternalSchemes` allowlist.
    pub fn set_external_url_schemes(&self, plugin_id: &str, schemes: Vec<String>) {
        self.external_url_schemes
            .write()
            .insert(plugin_id.to_string(), schemes);
    }

    /// Clear a plugin's cached `allowedExternalSchemes`.
    pub fn clear_external_url_schemes(&self, plugin_id: &str) {
        self.external_url_schemes.write().remove(plugin_id);
    }

    /// Resolve a plugin's declared `allowedExternalSchemes`, consulting the
    /// in-memory cache first, then disk manifests across canonical host plugin
    /// directories in `scan.rs` precedence order (`plugin.json` before `manifest.json`).
    pub fn allowed_external_schemes_with_extra_dirs(
        &self,
        plugin_id: &str,
        extra_plugin_roots: &[PathBuf],
    ) -> Vec<String> {
        if let Some(schemes) = self.external_url_schemes.read().get(plugin_id) {
            return schemes.clone();
        }
        let read_manifest_from_dir = |dir: &std::path::Path| -> Option<serde_json::Value> {
            for filename in ["plugin.json", "manifest.json"] {
                let path = dir.join(filename);
                if let Ok(bytes) = std::fs::read(&path) {
                    if let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                        if parsed.get("id").and_then(|v| v.as_str()) == Some(plugin_id) {
                            return Some(parsed);
                        }
                    }
                }
            }
            None
        };
        let sanitized = sanitize_plugin_id(plugin_id);
        let mut candidate_dirs: Vec<PathBuf> = Vec::new();
        if let Some(install_path) = self
            .plugins
            .read()
            .get(plugin_id)
            .map(|r| PathBuf::from(&r.snapshot.install_path))
        {
            candidate_dirs.push(install_path);
        }
        candidate_dirs.push(self.plugin_dir(plugin_id));
        for root in extra_plugin_roots {
            candidate_dirs.push(root.join(plugin_id));
            if sanitized != plugin_id {
                candidate_dirs.push(root.join(&sanitized));
            }
        }
        if let Some(home) = dirs::home_dir() {
            let cli_plugins = home.join(".cognia").join("plugins");
            candidate_dirs.push(cli_plugins.join(plugin_id));
            if sanitized != plugin_id {
                candidate_dirs.push(cli_plugins.join(&sanitized));
            }
        }
        if let Ok(cognia_home) = std::env::var("COGNIA_HOME") {
            let ch = PathBuf::from(cognia_home.trim());
            if !ch.as_os_str().is_empty() {
                for base in [ch.join("plugins"), ch.join(".cognia").join("plugins")] {
                    candidate_dirs.push(base.join(plugin_id));
                    if sanitized != plugin_id {
                        candidate_dirs.push(base.join(&sanitized));
                    }
                }
            }
        }
        if let Ok(data_dir) = std::env::var("COGNIA_DATA_DIR") {
            let dd = PathBuf::from(data_dir.trim());
            if !dd.as_os_str().is_empty() {
                let base = dd.join(".cognia").join("plugins");
                candidate_dirs.push(base.join(plugin_id));
                if sanitized != plugin_id {
                    candidate_dirs.push(base.join(&sanitized));
                }
            }
        }

        let manifest = candidate_dirs
            .iter()
            .find_map(|dir| read_manifest_from_dir(dir))
            .or_else(|| crate::command_hooks::installed_manifest(self, plugin_id));
        manifest
            .and_then(|m| {
                m.get("allowedExternalSchemes")
                    .and_then(|value| value.as_array())
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| item.as_str().map(str::to_string))
                            .collect()
                    })
            })
            .unwrap_or_default()
    }

    /// Reclaim every host-side resource owned by `plugin_id` (watchers, DB
    /// connections, shortcuts, context menus, tray items, and tracked
    /// processes). Invoked on disable, unload, and uninstall so OS handles and
    /// SQLite connections never leak across plugin restarts.
    pub fn cleanup_plugin_resources(&self, plugin_id: &str) {
        self.shell_allowlist.write().remove(plugin_id);
        process_ops::kill_plugin_processes_for_state(self, plugin_id);
        self.fs_watchers
            .write()
            .retain(|_, handle| handle.plugin_id != plugin_id);
        self.close_databases(plugin_id);
        self.shortcuts
            .write()
            .retain(|_, record| record.plugin_id != plugin_id);
        self.context_menus
            .write()
            .retain(|_, record| record.plugin_id != plugin_id);
        self.tray_items
            .write()
            .retain(|_, record| record.plugin_id != plugin_id);
        self.external_url_schemes.write().remove(plugin_id);
        endpoints::release_plugin(self, plugin_id);
    }

    fn clear_databases(&self) {
        self.db_openers.lock().clear();
        self.db_connections.write().clear();
        self.db_transactions.write().clear();
        self.managed_ide_connections.write().clear();
    }

    /// Close every host connection to `plugin_id`'s databases. Whoever replaces
    /// or deletes the files calls this first: a connection left open would keep
    /// writing to files that are no longer the plugin's.
    pub(crate) fn close_databases(&self, plugin_id: &str) {
        let mut openers = self.db_openers.lock();
        openers.remove(plugin_id);
        self.db_connections.write().remove(plugin_id);
        self.end_db_transactions(plugin_id);
        self.managed_ide_connections.write().remove(plugin_id);
    }

    /// Roll back every transaction `plugin_id` holds open.
    pub(crate) fn end_db_transactions(&self, plugin_id: &str) {
        self.db_transactions
            .write()
            .retain(|(owner, _), _| owner != plugin_id);
    }

    /// Install directory for one plugin. `pub` (not `pub(crate)`) because the
    /// app-side cli_bridge install/uninstall handlers resolve target dirs
    /// through it (ADR-0067 extraction widened this from crate-private).
    pub fn plugin_dir(&self, plugin_id: &str) -> PathBuf {
        self.plugin_install_dir.join(sanitize_plugin_id(plugin_id))
    }

    pub(crate) fn plugin_host_state_dir(&self, plugin_id: &str) -> PathBuf {
        self.plugin_state_dir.join(sanitize_plugin_id(plugin_id))
    }

    /// True when the plugin holds a live (non-expired) grant for
    /// `permission`. Checks the in-memory ledger first and falls back to
    /// the host-owned permission ledger on cold-start, caching the result —
    /// mirroring `plugin_permission_list`. Used as the defense-in-depth
    /// gate by the `plugin_python_*` execution commands.
    pub fn has_permission(&self, plugin_id: &str, permission: &str) -> bool {
        self.with_permission_grants(plugin_id, |grants| has_live_grant(grants, permission))
            .unwrap_or(false)
    }

    pub(crate) fn with_permission_grants<T>(
        &self,
        plugin_id: &str,
        read: impl FnOnce(&[PermissionGrant]) -> T,
    ) -> Result<T> {
        let account = self.active_account.read();
        let account_id = account
            .as_deref()
            .ok_or_else(|| PluginError::Internal("plugin account is locked or unbound".into()))?;
        if let Some(grants) = self.permissions.read().get(plugin_id) {
            return Ok(read(grants));
        }
        let loaded = permissions::read_ledger_for_account(self, plugin_id, account_id)?;
        // A grant or revocation committed while the ledger was being read wins.
        let mut cache = self.permissions.write();
        if loaded.is_empty() {
            return Ok(read(cache.get(plugin_id).map_or(&[], Vec::as_slice)));
        }
        Ok(read(cache.entry(plugin_id.to_owned()).or_insert(loaded)))
    }

    /// Replace a plugin's declared network egress allowlist (from its manifest
    /// `networkAccess.allowedDomains`). Called by `plugin_set_network_allowlist`
    /// at load.
    pub fn set_network_allowlist(&self, plugin_id: &str, domains: Vec<String>) {
        self.network_allowlist
            .write()
            .insert(plugin_id.to_string(), domains);
    }

    /// Replace a plugin's request rules from its manifest.
    pub fn set_network_rules(&self, plugin_id: &str, rules: Vec<NetworkAccessRule>) {
        let mut policies = self.network_rules.write();
        if rules.is_empty() {
            policies.remove(plugin_id);
        } else {
            policies.insert(plugin_id.to_string(), rules);
        }
    }

    /// Replace a plugin's access to its own persistent processes.
    pub fn set_network_process_rules(
        &self,
        plugin_id: &str,
        rules: Vec<persistent_processes::ProcessAccessRule>,
    ) {
        self.network_process_rules
            .write()
            .insert(plugin_id.to_string(), rules);
    }

    /// True when `host` is permitted for `plugin_id`. A plugin that DECLARED no
    /// allowlist (no map entry) is DENIED by default (fail-closed) — a
    /// `network:fetch` grant with no `networkAccess.allowedDomains` no longer
    /// implies unrestricted egress. A plugin that declared an allowlist is
    /// clamped: `["*"]` allows any host; `["none"]` or an empty list denies
    /// all; otherwise `host` must equal, or be a subdomain of, an entry. An
    /// empty host is always denied (fail-closed).
    pub fn network_host_allowed(&self, plugin_id: &str, host: &str) -> bool {
        let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
        if host.is_empty() {
            return false;
        }
        let map = self.network_allowlist.read();
        let Some(list) = map.get(plugin_id) else {
            return false; // no declaration → deny (fail-closed)
        };
        if list.iter().any(|e| e.trim() == "*") {
            return true;
        }
        list.iter().any(|entry| {
            let entry = entry.trim().trim_start_matches('.').to_ascii_lowercase();
            !entry.is_empty()
                && entry != "none"
                && (host == entry || host.ends_with(&format!(".{entry}")))
        })
    }

    /// Enforce the domain allowlist and, when declared, the request rules:
    /// method, path, scheme and port. Redirects are only checked here, so a
    /// rule for one local port must not open the others.
    pub fn network_request_allowed(&self, plugin_id: &str, url: &url::Url, method: &str) -> bool {
        if persistent_processes::request_allowed(self, plugin_id, url, method) {
            return true;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        if !self.network_host_allowed(plugin_id, host) {
            return false;
        }
        let rules = self.network_rules.read();
        let Some(rules) = rules.get(plugin_id) else {
            return true;
        };
        let Some(port) = url.port_or_known_default() else {
            return false;
        };
        let path = url.path();
        let method = method.trim().to_ascii_uppercase();
        rules.iter().any(|rule| {
            host_matches_rule(host, &rule.domain)
                && rule.admits_origin(url.scheme(), port)
                && rule
                    .methods
                    .iter()
                    .any(|candidate| candidate.trim().to_ascii_uppercase() == method)
                && rule
                    .paths
                    .iter()
                    .any(|pattern| wildcard_path_matches(path, pattern))
        })
    }
}

/// Native account-boundary teardown. This is deliberately independent of the
/// renderer's plugin manager so a direct IPC lock cannot preserve a runtime.
pub async fn teardown_account_runtimes(
    plugins: &PluginRuntimeState,
    python: &python::PythonRuntimeState,
    wasm: &wasm::WasmPluginState,
    vscode: &vscode::VscodeExtensionState,
) -> Result<()> {
    use tokio::time::{timeout, Duration};

    // Revoke authorization before awaiting any child process.
    plugins.clear_account();
    let mut failures = Vec::new();

    if timeout(
        Duration::from_secs(5),
        lifecycle::stop_all_node_plugins(plugins),
    )
    .await
    .is_err()
    {
        failures.push("Node plugin teardown timed out".to_owned());
    }

    for plugin_id in python::commands::plugin_python_list_for_state(python) {
        match timeout(
            Duration::from_secs(5),
            python::commands::plugin_python_unload_for_state(python, &plugin_id),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(error)) => failures.push(format!("Python plugin {plugin_id}: {error}")),
            Err(_) => failures.push(format!("Python plugin {plugin_id} teardown timed out")),
        }
    }

    for snapshot in wasm::WasmPluginHost::snapshot(wasm) {
        wasm::WasmPluginHost::unload(wasm, &snapshot.plugin_id);
    }

    for plugin_id in vscode::commands::plugin_vscode_list_for_state(vscode) {
        match timeout(
            Duration::from_secs(5),
            vscode::commands::plugin_unload_vscode_for_state(vscode, plugin_id.clone()),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(error)) => failures.push(format!("VS Code plugin {plugin_id}: {error:?}")),
            Err(_) => failures.push(format!("VS Code plugin {plugin_id} teardown timed out")),
        }
    }

    process_ops::kill_all_tracked_processes_for_state(plugins);
    persistent_processes::release_accounts().await;
    plugins.persistent_declarations.write().clear();
    endpoints::release_all(plugins);
    plugins.network_process_rules.write().clear();
    plugins.fs_watchers.write().clear();
    plugins.shortcuts.write().clear();
    plugins.context_menus.write().clear();
    plugins.tray_items.write().clear();
    plugins.network_allowlist.write().clear();
    plugins.network_rules.write().clear();
    plugins.shell_allowlist.write().clear();
    plugins.external_url_schemes.write().clear();
    plugins.plugins.write().clear();

    if failures.is_empty() {
        Ok(())
    } else {
        Err(PluginError::Internal(format!(
            "plugin account teardown incomplete; restart required: {}",
            failures.join("; ")
        )))
    }
}

fn host_matches_rule(host: &str, domain: &str) -> bool {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let domain = domain.trim().trim_start_matches('.').to_ascii_lowercase();
    !host.is_empty()
        && (domain == "*"
            || (!domain.is_empty()
                && domain != "none"
                && (host == domain || host.ends_with(&format!(".{domain}")))))
}

fn wildcard_path_matches(path: &str, pattern: &str) -> bool {
    if pattern == "*" {
        return true;
    }
    let parts: Vec<&str> = pattern.split('*').collect();
    let mut cursor = 0usize;
    for (index, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        let Some(offset) = path[cursor..].find(part) else {
            return false;
        };
        if index == 0 && !pattern.starts_with('*') && offset != 0 {
            return false;
        }
        cursor += offset + part.len();
    }
    pattern.ends_with('*') || cursor == path.len()
}

/// A missing expiry is live. Past or malformed timestamps fail closed; grant
/// revocation does not depend on this predicate, so corrupted ledgers never
/// need to be treated as authorized.
fn grant_expired(grant: &PermissionGrant) -> bool {
    match grant.expires_at.as_deref() {
        None => false,
        Some(raw) => chrono::DateTime::parse_from_rfc3339(raw)
            .map(|expiry| expiry < chrono::Utc::now())
            .unwrap_or(true),
    }
}

fn has_live_grant(grants: &[PermissionGrant], permission: &str) -> bool {
    grants
        .iter()
        .any(|g| g.permission == permission && !grant_expired(g))
}

/// Allow only `[A-Za-z0-9._-]` in path components. Defense-in-depth against
/// `../`-style traversal in plugin IDs sourced from manifests.
///
/// NOTE: this rewrites rather than rejects, and it deliberately preserves `.`
/// — so it does **not** stop `""` / `"."` from composing into `"."` or `".."`.
/// Callers that build a filesystem path out of untrusted manifest fields must
/// use [`sanitize_plugin_id_strict`] instead.
pub(crate) fn sanitize_plugin_id(plugin_id: &str) -> String {
    plugin_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub(crate) fn validate_plugin_id_path_component(plugin_id: &str) -> Result<String> {
    if plugin_id.is_empty() {
        return Err(PluginError::InvalidArgument(
            "plugin id must be non-empty".into(),
        ));
    }
    if plugin_id.len() > 128 {
        return Err(PluginError::InvalidArgument(
            "plugin id must be at most 128 bytes".into(),
        ));
    }
    let bytes = plugin_id.as_bytes();
    let boundary_is_valid = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    if !boundary_is_valid(bytes[0])
        || !boundary_is_valid(bytes[bytes.len() - 1])
        || !bytes.iter().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        })
    {
        return Err(PluginError::InvalidArgument(
            "plugin id must match ^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$".into(),
        ));
    }
    Ok(plugin_id.to_string())
}

/// Maximum length of a single id component (`publisher` or `name`).
const MAX_ID_COMPONENT_LEN: usize = 64;

/// Rejection reason from [`sanitize_plugin_id_strict`].
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum PluginIdError {
    #[error("`{component}` must not be empty")]
    Empty { component: &'static str },
    #[error("`{component}` value {value:?} is longer than 64 characters")]
    TooLong {
        component: &'static str,
        value: String,
    },
}

/// Safe counterpart of [`sanitize_plugin_id`] for a **single** id component
/// (`publisher` or `name`), for use wherever an untrusted manifest field
/// becomes a filesystem path.
///
/// This is the Rust twin of `safeIdComponent` in
/// `lib/plugin/vscode-shim/extension-id.ts`. Both derive the id from the same
/// untrusted `package.json` fields, and the id is both a Dexie key and a
/// directory name — if the rules drift, the row and the directory stop
/// describing the same extension. Keep them in lockstep.
///
/// Why this exists: [`sanitize_plugin_id`] rewrites hostile characters to `_`
/// but **keeps `.`**, and callers only checked that `publisher` / `name` were
/// JSON *strings* — `""` passes that. So `publisher: ""`, `name: "."` composed
/// into the id `".."`, and `install_root.join("..")` resolved outside the
/// extension root ahead of a recursive delete.
///
/// The change from [`sanitize_plugin_id`] is deliberately narrow: escape `.`
/// along with everything else outside `[A-Za-z0-9_-]`, and reject an empty
/// component. Emptiness must be an error rather than an escape, because
/// escaping `""` yields `""` and `""` + `""` composes into `"."`. With those
/// two rules the composition is safe *by construction* — no component can hold
/// `.`, `/`, or `\`, and none can be empty, so `format!("{publisher}.{name}")`
/// can never be `"."`, `".."`, or more than one path component.
pub(crate) fn sanitize_plugin_id_strict(
    component: &'static str,
    value: &str,
) -> std::result::Result<String, PluginIdError> {
    if value.is_empty() {
        return Err(PluginIdError::Empty { component });
    }
    if value.len() > MAX_ID_COMPONENT_LEN {
        return Err(PluginIdError::TooLong {
            component,
            value: value.to_string(),
        });
    }
    Ok(value
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_strips_separators() {
        assert_eq!(sanitize_plugin_id("../etc/passwd"), ".._etc_passwd");
        assert_eq!(sanitize_plugin_id("ok.plugin-id_1"), "ok.plugin-id_1");
        assert_eq!(sanitize_plugin_id("a/b\\c"), "a_b_c");
    }

    #[test]
    fn plugin_id_path_component_rejects_root_aliases_and_rewrites() {
        for value in [
            "",
            ".",
            "..",
            ".host-state",
            "_marketplace_cache",
            "_backups",
            "../escape",
            "a/b",
            "a\\b",
            "space id",
            "Uppercase",
            "trailing-",
        ] {
            assert!(
                validate_plugin_id_path_component(value).is_err(),
                "{value:?}"
            );
        }
        assert_eq!(
            validate_plugin_id_path_component("publisher.demo-plugin_1").unwrap(),
            "publisher.demo-plugin_1"
        );
    }

    #[test]
    fn strict_accepts_real_publisher_and_name_shapes() {
        for value in [
            "ms-python",
            "python",
            "rust-lang",
            "rust_analyzer",
            "a",
            "vscode9",
        ] {
            assert_eq!(
                sanitize_plugin_id_strict("name", value).unwrap(),
                value,
                "{value} should be accepted"
            );
        }
    }

    #[test]
    fn strict_rejects_empty_publisher_or_name() {
        assert_eq!(
            sanitize_plugin_id_strict("publisher", ""),
            Err(PluginIdError::Empty {
                component: "publisher"
            })
        );
    }

    #[test]
    fn strict_escapes_dots_instead_of_preserving_them() {
        // The one behavioural change from `sanitize_plugin_id`, and the whole
        // reason the escape exists: these are the inputs that used to survive
        // untouched and compose into `.` / `..`.
        assert_eq!(sanitize_plugin_id_strict("name", ".").unwrap(), "-");
        assert_eq!(sanitize_plugin_id_strict("name", "..").unwrap(), "--");
        assert_eq!(sanitize_plugin_id_strict("name", "a.b").unwrap(), "a-b");
    }

    #[test]
    fn strict_escapes_path_separators() {
        assert_eq!(
            sanitize_plugin_id_strict("name", "../etc/passwd").unwrap(),
            "---etc-passwd"
        );
        assert_eq!(sanitize_plugin_id_strict("name", "a\\b").unwrap(), "a-b");
    }

    #[test]
    fn strict_rejects_overlong_component() {
        let long = "a".repeat(65);
        assert!(sanitize_plugin_id_strict("name", &long).is_err());
        assert!(sanitize_plugin_id_strict("name", &"a".repeat(64)).is_ok());
    }

    /// The property the whole fix rests on: whatever a hostile manifest says,
    /// a component that survives can never make the composed id traverse.
    #[test]
    fn strict_composition_can_never_yield_a_relative_path_component() {
        let hostile = [
            "",
            ".",
            "..",
            "...",
            "a.b",
            "../../etc",
            "/abs",
            "a/b",
            "a\\b",
            ".hidden",
        ];
        for publisher in hostile {
            for name in hostile {
                let (Ok(p), Ok(n)) = (
                    sanitize_plugin_id_strict("publisher", publisher),
                    sanitize_plugin_id_strict("name", name),
                ) else {
                    continue; // rejected outright — also safe
                };
                let id = format!("{p}.{n}");
                assert_ne!(id, ".", "{publisher:?} + {name:?}");
                assert_ne!(id, "..", "{publisher:?} + {name:?}");
                assert!(!id.contains('/') && !id.contains('\\'));
                let path = std::path::Path::new(&id);
                assert_eq!(path.components().count(), 1, "{id:?} must be one component");
                assert!(
                    !matches!(
                        path.components().next(),
                        Some(std::path::Component::ParentDir)
                            | Some(std::path::Component::CurDir)
                            | Some(std::path::Component::RootDir)
                    ),
                    "{id:?} must not be a traversing component"
                );
            }
        }
    }

    #[test]
    fn plugin_dir_uses_sanitized_id() {
        let state = PluginRuntimeState::new(PathBuf::from("/tmp"));
        assert_eq!(state.plugin_dir("../boom").file_name().unwrap(), ".._boom");
    }

    #[test]
    fn state_starts_empty() {
        let state = PluginRuntimeState::new(PathBuf::from("/tmp"));
        assert!(state.plugins.read().is_empty());
        assert!(state.permissions.read().is_empty());
        assert!(state.network_allowlist.read().is_empty());
        assert!(state.network_rules.read().is_empty());
    }

    #[tokio::test]
    async fn native_account_teardown_revokes_authority_and_clears_host_registries() {
        let temp = tempfile::tempdir().unwrap();
        let plugins = PluginRuntimeState::new(temp.path().join("plugins"));
        plugins.activate_account("acct_test").unwrap();
        plugins.permissions.write().insert(
            "demo".into(),
            vec![PermissionGrant {
                plugin_id: "demo".into(),
                permission: "python:execute".into(),
                granted_by: "test".into(),
                granted_at: chrono::Utc::now().to_rfc3339(),
                expires_at: None,
            }],
        );
        plugins.set_network_allowlist("demo", vec!["example.com".into()]);
        plugins.set_shell_allowlist("demo", vec!["git".into()]);

        plugins.db_connections.write().insert(
            "demo".into(),
            Arc::new(Mutex::new(rusqlite::Connection::open_in_memory().unwrap())),
        );
        plugins.managed_ide_connections.write().insert(
            "demo".into(),
            Arc::new(Mutex::new(rusqlite::Connection::open_in_memory().unwrap())),
        );

        let python = python::PythonRuntimeState::new(temp.path().join("python"));
        let wasm = wasm::WasmPluginState::default();
        let vscode = vscode::VscodeExtensionState::new(temp.path().join("vscode"));

        teardown_account_runtimes(&plugins, &python, &wasm, &vscode)
            .await
            .unwrap();

        assert!(!plugins.has_permission("demo", "python:execute"));
        assert!(plugins.permissions.read().is_empty());
        assert!(plugins.network_allowlist.read().is_empty());
        assert!(plugins.shell_allowlist.read().is_empty());
        assert!(plugins.db_connections.read().is_empty());
        assert!(plugins.managed_ide_connections.read().is_empty());
        assert!(python::commands::plugin_python_list_for_state(&python).is_empty());
        assert!(wasm::WasmPluginHost::snapshot(&wasm).is_empty());
        assert!(vscode::commands::plugin_vscode_list_for_state(&vscode).is_empty());
    }

    #[test]
    fn network_host_allowed_undeclared_plugin_is_denied() {
        let state = PluginRuntimeState::new(PathBuf::from("/tmp"));
        // A plugin that declared no allowlist cannot reach any host — a
        // `network:fetch` grant alone no longer implies unrestricted egress
        // (fail-closed by default).
        assert!(!state.network_host_allowed("demo", "example.com"));
        assert!(!state.network_host_allowed("demo", "anything.test"));
        // An empty host is never allowed either.
        assert!(!state.network_host_allowed("demo", ""));
    }

    #[test]
    fn network_host_allowed_suffix_matches_subdomains_only() {
        let state = PluginRuntimeState::new(PathBuf::from("/tmp"));
        state.set_network_allowlist("demo", vec!["example.com".into()]);
        assert!(state.network_host_allowed("demo", "example.com"));
        assert!(state.network_host_allowed("demo", "api.example.com"));
        assert!(state.network_host_allowed("demo", "API.Example.Com")); // case-insensitive
        assert!(!state.network_host_allowed("demo", "evil.com"));
        // Must not match a host that merely ends with the string but isn't a subdomain.
        assert!(!state.network_host_allowed("demo", "notexample.com"));
        // The allowlist is per-plugin: another plugin with no declaration is
        // denied by default, not "unaffected".
        assert!(!state.network_host_allowed("other", "evil.com"));
    }

    #[test]
    fn network_host_allowed_wildcard_and_none_sentinels() {
        let state = PluginRuntimeState::new(PathBuf::from("/tmp"));
        state.set_network_allowlist("allowall", vec!["*".into()]);
        assert!(state.network_host_allowed("allowall", "anything.test"));
        state.set_network_allowlist("denyall", vec!["none".into()]);
        assert!(!state.network_host_allowed("denyall", "example.com"));
        // A declared-but-empty list denies all too.
        state.set_network_allowlist("empty", vec![]);
        assert!(!state.network_host_allowed("empty", "example.com"));
    }

    fn request_allowed(state: &PluginRuntimeState, id: &str, method: &str, url: &str) -> bool {
        state.network_request_allowed(id, &url::Url::parse(url).unwrap(), method)
    }

    #[test]
    fn network_request_rules_enforce_method_path_and_domain() {
        let state = PluginRuntimeState::new(PathBuf::from("/tmp"));
        state.set_network_allowlist("demo", vec!["observability.example.com".into()]);
        state.set_network_rules(
            "demo",
            vec![NetworkAccessRule {
                domain: "observability.example.com".into(),
                methods: vec!["GET".into()],
                paths: vec!["/api/logs/*".into(), "/api/metrics".into()],
                protocols: None,
                ports: None,
            }],
        );

        let logs = "https://observability.example.com/api/logs/recent";
        assert!(request_allowed(&state, "demo", "GET", logs));
        assert!(!request_allowed(&state, "demo", "DELETE", logs));
        assert!(!request_allowed(
            &state,
            "demo",
            "GET",
            "https://observability.example.com/api/admin"
        ));
        assert!(!request_allowed(
            &state,
            "demo",
            "GET",
            "https://evil.example/api/logs/recent"
        ));
        // An omitted scheme and port mean HTTPS on 443, as the manifest says.
        assert!(!request_allowed(
            &state,
            "demo",
            "GET",
            "http://observability.example.com/api/logs/recent"
        ));
        assert!(!request_allowed(
            &state,
            "demo",
            "GET",
            "https://observability.example.com:8443/api/logs/recent"
        ));
    }

    #[test]
    fn network_request_rules_enforce_declared_scheme_and_ports() {
        let state = PluginRuntimeState::new(PathBuf::from("/tmp"));
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        // The wire shape the renderer pushes, so a dropped field fails here.
        let rules = serde_json::from_value(serde_json::json!([{
            "domain": "127.0.0.1",
            "methods": ["GET"],
            "paths": ["/helper/*"],
            "protocols": ["http"],
            "ports": [3200, 3201]
        }]))
        .unwrap();
        state.set_network_rules("demo", rules);

        assert!(request_allowed(
            &state,
            "demo",
            "GET",
            "http://127.0.0.1:3200/helper/a"
        ));
        assert!(request_allowed(
            &state,
            "demo",
            "GET",
            "http://127.0.0.1:3201/helper/a"
        ));
        assert!(!request_allowed(
            &state,
            "demo",
            "GET",
            "http://127.0.0.1:5432/helper/a"
        ));
        assert!(!request_allowed(
            &state,
            "demo",
            "GET",
            "http://127.0.0.1/helper/a"
        ));
        assert!(!request_allowed(
            &state,
            "demo",
            "GET",
            "https://127.0.0.1:3200/helper/a"
        ));
    }

    #[test]
    fn absent_network_rules_preserve_legacy_domain_only_policy() {
        let state = PluginRuntimeState::new(PathBuf::from("/tmp"));
        state.set_network_allowlist("legacy", vec!["api.example.com".into()]);
        assert!(request_allowed(
            &state,
            "legacy",
            "POST",
            "http://api.example.com:8080/any/path"
        ));
    }

    fn make_grant(
        plugin_id: &str,
        permission: &str,
        expires_at: Option<String>,
    ) -> PermissionGrant {
        PermissionGrant {
            plugin_id: plugin_id.into(),
            permission: permission.into(),
            granted_by: "test".into(),
            granted_at: chrono::Utc::now().to_rfc3339(),
            expires_at,
        }
    }

    #[test]
    fn has_permission_false_when_empty() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        assert!(!state.has_permission("demo", "python:execute"));
    }

    #[test]
    fn has_permission_true_after_in_memory_grant() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        state.activate_account("acct_test").unwrap();
        state.permissions.write().insert(
            "demo".into(),
            vec![make_grant("demo", "python:execute", None)],
        );
        assert!(state.has_permission("demo", "python:execute"));
        assert!(!state.has_permission("demo", "filesystem:write"));
    }

    #[test]
    fn has_permission_falls_back_to_disk_ledger() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        state.activate_account("acct_test").unwrap();
        let grants = vec![make_grant("demo", "python:execute", None)];
        let dir = state
            .plugin_state_dir
            .join("accounts")
            .join("acct_test")
            .join("demo");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("permissions.json"),
            serde_json::to_vec(&grants).unwrap(),
        )
        .unwrap();

        assert!(state.has_permission("demo", "python:execute"));
        // Disk read is cached into the in-memory ledger.
        assert!(state.permissions.read().contains_key("demo"));
    }

    #[test]
    fn a_cold_permission_read_publishes_only_to_its_own_account() {
        check_cold_read(|state| state.has_permission("demo", "database:read"));
    }

    #[test]
    fn a_cold_permission_list_publishes_only_to_its_own_account() {
        check_cold_read(|state| {
            let grants = permissions::list_permissions_for_state(state, "demo".into()).unwrap();
            grants.len() == 1 && grants[0].permission == "database:read"
        });
    }

    fn check_cold_read(read: fn(&PluginRuntimeState) -> bool) {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        state.activate_account("acct_test").unwrap();
        permissions::grant_permission_for_state(
            &state,
            "demo".into(),
            "database:read".into(),
            "test".into(),
            None,
            None,
        )
        .unwrap();
        state.permissions.write().clear();
        let (pinned, result) = std::thread::scope(|scope| {
            let held = state.permissions.read();
            let load = scope.spawn(|| read(&state));
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while state.permissions.try_read().is_some() {
                if std::time::Instant::now() >= deadline {
                    drop(held);
                    panic!("cold permission read did not reach cache publication");
                }
                std::thread::yield_now();
            }
            let pinned = state.active_account.try_write().is_none();
            drop(held);
            (pinned, load.join().unwrap())
        });
        assert!(pinned);
        assert!(result);
        state.activate_account("acct_new").unwrap();
        assert!(!state.has_permission("demo", "database:read"));
    }

    #[test]
    fn has_permission_expired_grant_is_false() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        state.activate_account("acct_test").unwrap();
        state.permissions.write().insert(
            "demo".into(),
            vec![make_grant(
                "demo",
                "python:execute",
                Some("2000-01-01T00:00:00Z".into()),
            )],
        );
        assert!(!state.has_permission("demo", "python:execute"));
    }

    #[test]
    fn has_permission_future_expiry_is_true() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        state.activate_account("acct_test").unwrap();
        state.permissions.write().insert(
            "demo".into(),
            vec![make_grant(
                "demo",
                "python:execute",
                Some("2999-01-01T00:00:00Z".into()),
            )],
        );
        assert!(state.has_permission("demo", "python:execute"));
    }

    #[test]
    fn has_permission_unparseable_expiry_fails_closed() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        state.activate_account("acct_test").unwrap();
        state.permissions.write().insert(
            "demo".into(),
            vec![make_grant(
                "demo",
                "python:execute",
                Some("not-a-date".into()),
            )],
        );
        assert!(!state.has_permission("demo", "python:execute"));
    }
}
