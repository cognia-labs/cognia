//! Per-plugin `Store<HostState>` builder.
//!
//! Carries everything one WASM plugin instance needs:
//! - its `WasiCtx` (preopens, env, args),
//! - a `ResourceTable` for WASI resources,
//! - the cognia-side capability gate snapshot,
//! - the plugin id (for log + audit tagging).
//!
//! Memory + table caps are enforced via `StoreLimitsBuilder`. Epoch
//! deadlines are set per-call by `host.rs`, not here.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use wasmtime::{Store, StoreLimits, StoreLimitsBuilder};
use wasmtime_wasi::{FsPerms, ResourceTable, WasiCtx, WasiCtxBuilder, WasiCtxView, WasiView};

use super::engine::engine;
use super::services::WasmHostServices;

/// Default linear-memory cap in MiB. Override via `manifest.wasm.memoryLimitMb`.
pub const DEFAULT_MEMORY_LIMIT_MB: u32 = 64;
pub const DEFAULT_TABLE_ELEMENTS: u32 = 10_000;
/// A component may contain the guest, WASI adapter and canonical ABI shims.
/// This counts core instances inside ONE component, not activated plugins.
pub const MAX_CORE_INSTANCES: usize = 64;
pub const DEFAULT_CALL_TIMEOUT_MS: u64 = 30_000;
/// One epoch tick = 100 ms. 30 s / 100 ms = 300 ticks.
pub const fn deadline_from_timeout_ms(ms: u64) -> u64 {
    let ticks = ms.div_ceil(super::engine::EPOCH_TICK_MS);
    if ticks == 0 {
        1
    } else {
        ticks
    }
}

/// The granted capabilities a plugin instance carries. Each cognia
/// capability handler checks against this set on every call. Membership
/// is the *granted* set, not the *declared* set; a missing entry traps
/// the guest.
#[derive(Debug, Clone, Default)]
pub struct CapabilitySet {
    granted: HashSet<String>,
}

impl FromIterator<String> for CapabilitySet {
    fn from_iter<I: IntoIterator<Item = String>>(iter: I) -> Self {
        Self {
            granted: iter.into_iter().collect(),
        }
    }
}

impl CapabilitySet {
    pub fn allows(&self, capability: &str) -> bool {
        self.granted.contains(capability)
    }

    pub fn add(&mut self, capability: impl Into<String>) {
        self.granted.insert(capability.into());
    }

    pub fn snapshot(&self) -> Vec<String> {
        let mut out: Vec<String> = self.granted.iter().cloned().collect();
        out.sort();
        out
    }
}

/// Tauri-managed state a single WASM plugin instance holds. Owned by its
/// `Store`. Cloning is forbidden (`!Clone`) so the store retains exclusive
/// access.
pub struct HostState {
    pub plugin_id: String,
    pub process_cancel: super::capabilities::process::ProcessCancellation,
    pub process_grants: Option<super::capabilities::process::LiveProcessGrants>,
    pub capabilities: CapabilitySet,
    /// Declared shell-command allowlist (program names) from the plugin's
    /// manifest `shellCommands`, mirrored from `PluginRuntimeState` at
    /// activation. DENY-by-default gate for `process.exec` — parity with the
    /// TS-plugin `shell:execute` gate. Empty ⇒ no program may be spawned.
    pub shell_allowlist: Vec<String>,
    pub call_timeout_ms: u64,
    /// Host surfaces this instance may reach (clipboard, notifications, the
    /// renderer bridge). `None` is the headless posture: every cognia
    /// capability that needs a backend answers `HOST_UNAVAILABLE`, while
    /// logger / secrets / process / WASI keep working. Installed by
    /// `build_activation_store` from `WasmPluginState::services`.
    pub services: Option<Arc<dyn WasmHostServices>>,
    /// Where guest `log` calls are kept for the renderer to drain, tagged with
    /// the generation this instance belongs to. `None` keeps them in tracing
    /// only. Installed by the activation and call paths in `commands.rs`.
    pub log_sink: Option<super::capabilities::logger::WasmLogSink>,
    /// The access mode the extra preopens were mounted with: `Some(true)`
    /// read-write, `Some(false)` read-only, `None` when no extra preopen was
    /// mounted. WASI fixes a mount's mode when the store is built, so a
    /// retained instance whose `filesystem:write` grant changed since must be
    /// rebuilt (see [`HostState::extra_mounts_match`]).
    pub extra_mount_writable: Option<bool>,
    pub limits: StoreLimits,
    pub table: ResourceTable,
    pub wasi: WasiCtx,
}

impl HostState {
    /// Whether the extra preopens were mounted with the mode `capabilities`
    /// grants now. A store without extra mounts always matches.
    pub fn extra_mounts_match(&self, capabilities: &CapabilitySet) -> bool {
        self.extra_mount_writable
            .is_none_or(|writable| writable == capabilities.allows("filesystem:write"))
    }
}

impl WasiView for HostState {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView {
            ctx: &mut self.wasi,
            table: &mut self.table,
        }
    }
}

/// Hard Rust-side upper bounds independent of untrusted manifest declarations.
pub const MAX_MEMORY_LIMIT_MB: u32 = 4096;
pub const MAX_CALL_TIMEOUT_MS: u64 = 600_000;

fn is_forbidden_preopen_path(path: &Path) -> bool {
    let canonical = match path.canonicalize() {
        Ok(p) => p,
        Err(_) => return true,
    };
    // Never allow preopening filesystem root or drive root.
    if canonical.parent().is_none() {
        return true;
    }
    let lower = canonical.to_string_lossy().to_ascii_lowercase();
    for forbidden in [".host-state", "/.ssh", "\\.ssh", "/.aws", "\\.aws", "/.gnupg", "\\.gnupg"] {
        if lower.contains(forbidden) {
            return true;
        }
    }
    if let Some(home) = dirs::home_dir().and_then(|h| h.canonicalize().ok()) {
        if canonical == home {
            return true;
        }
    }
    false
}

/// Construct a fresh `Store<HostState>` ready for component instantiation.
/// `data_dir` is preopened read+write as `/`; the plugin sees it as its
/// filesystem root. Extra preopens are layered on top.
pub fn build_store(
    plugin_id: impl Into<String>,
    data_dir: &Path,
    extra_preopens: &[std::path::PathBuf],
    capabilities: CapabilitySet,
    memory_limit_mb: u32,
    call_timeout_ms: u64,
) -> wasmtime::Result<Store<HostState>> {
    let plugin_id = plugin_id.into();
    let bounded_memory_mb = memory_limit_mb.clamp(1, MAX_MEMORY_LIMIT_MB);
    let bounded_timeout_ms = call_timeout_ms.clamp(1, MAX_CALL_TIMEOUT_MS);
    let mut wasi_builder = WasiCtxBuilder::new();
    wasi_builder
        // Guest stdout/stderr remain closed so plugins cannot bypass the
        // host-owned structured logger or create unmanaged transports.
        // The plugin gets a sanitized $PATH-free env; we pass nothing.
        .args(std::slice::from_ref(&plugin_id));

    if !data_dir.exists() {
        std::fs::create_dir_all(data_dir).map_err(|e| {
            wasmtime::Error::msg(format!("create plugin data dir {data_dir:?}: {e}"))
        })?;
    }
    wasi_builder.preopened_dir(data_dir, "/", FsPerms::ReadWrite)?;
    let extra_writable = capabilities.allows("filesystem:write");
    let extra_perms = if extra_writable {
        FsPerms::ReadWrite
    } else {
        FsPerms::ReadOnly
    };
    let mut mounted_extra = false;
    for extra in extra_preopens {
        // Skip non-existent extra preopens silently — the user may have
        // granted a path that no longer exists, and a hard failure here
        // would prevent the plugin from booting entirely.
        if !extra.exists() {
            continue;
        }
        if let Ok(meta) = std::fs::symlink_metadata(extra) {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
        }
        if is_forbidden_preopen_path(extra) {
            log::warn!(
                "[wasm.{plugin_id}] refusing forbidden extra preopen path: {}",
                extra.display()
            );
            continue;
        }
        let guest_path = format!("/extra/{}", sanitize_extra_label(extra));
        wasi_builder.preopened_dir(extra, &guest_path, extra_perms)?;
        mounted_extra = true;
    }

    let memory_bytes = (bounded_memory_mb as usize).saturating_mul(1024 * 1024);
    let limits = StoreLimitsBuilder::new()
        .memory_size(memory_bytes)
        .table_elements(DEFAULT_TABLE_ELEMENTS as usize)
        .instances(MAX_CORE_INSTANCES)
        .tables(4)
        .memories(1)
        .build();

    let mut store = Store::new(
        engine(),
        HostState {
            plugin_id,
            process_cancel: Default::default(),
            process_grants: None,
            capabilities,
            // Empty by default; `build_activation_store` mirrors the plugin's
            // declared `shellCommands` in after construction.
            shell_allowlist: Vec::new(),
            call_timeout_ms: bounded_timeout_ms,
            // Headless-safe default; `build_activation_store` installs the real
            // set when the host has one.
            services: None,
            log_sink: None,
            extra_mount_writable: mounted_extra.then_some(extra_writable),
            limits,
            table: ResourceTable::new(),
            wasi: wasi_builder.build(),
        },
    );
    store.limiter(|s| &mut s.limits);
    store.set_epoch_deadline(deadline_from_timeout_ms(bounded_timeout_ms));
    Ok(store)
}

/// Produce a directory-name-safe label for a preopen, used to form the
/// guest-visible path under `/extra/<label>`. Multiple distinct host paths
/// would collide on the same trailing component but that's acceptable for
/// v0.1 — the user is the one approving the preopen list.
fn sanitize_extra_label(p: &Path) -> String {
    p.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "root".to_string())
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Build a bare `HostState` for unit tests.
///
/// Before v0.2 this struct was rebuilt as a full literal in eight places, so
/// adding a single field meant editing eight files — which is exactly why the
/// v0.1 linker could not be frozen while it still lived in the module tree.
/// Route every test through here instead: the next field addition touches this
/// file and nothing else.
#[cfg(test)]
pub(crate) fn test_host_state(plugin_id: &str, caps: &[&str]) -> HostState {
    test_host_state_with(plugin_id, caps, None, DEFAULT_CALL_TIMEOUT_MS)
}

#[cfg(test)]
pub(crate) fn test_host_state_with(
    plugin_id: &str,
    caps: &[&str],
    services: Option<Arc<dyn WasmHostServices>>,
    call_timeout_ms: u64,
) -> HostState {
    HostState {
        plugin_id: plugin_id.into(),
        process_cancel: Default::default(),
        process_grants: None,
        capabilities: CapabilitySet::from_iter(caps.iter().map(|s| (*s).to_string())),
        shell_allowlist: Vec::new(),
        call_timeout_ms,
        services,
        log_sink: None,
        extra_mount_writable: None,
        limits: StoreLimitsBuilder::new().build(),
        table: ResourceTable::new(),
        wasi: WasiCtxBuilder::new().build(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_host_state_defaults_to_the_headless_posture() {
        let st = test_host_state("demo", &["notification"]);
        assert_eq!(st.plugin_id, "demo");
        assert!(st.capabilities.allows("notification"));
        assert!(st.shell_allowlist.is_empty());
        assert_eq!(st.call_timeout_ms, DEFAULT_CALL_TIMEOUT_MS);
        assert!(
            st.services.is_none(),
            "a bare test state must not silently gain host surfaces"
        );
    }

    #[test]
    fn capability_set_membership_round_trips() {
        let mut caps = CapabilitySet::default();
        assert!(!caps.allows("network:fetch"));
        caps.add("network:fetch");
        caps.add("filesystem:read");
        assert!(caps.allows("network:fetch"));
        assert!(caps.allows("filesystem:read"));
        assert!(!caps.allows("process:spawn"));
        let snap = caps.snapshot();
        assert_eq!(snap, vec!["filesystem:read", "network:fetch"]);
    }

    #[test]
    fn deadline_from_timeout_ms_rounds_up() {
        assert_eq!(deadline_from_timeout_ms(0), 1);
        assert_eq!(deadline_from_timeout_ms(5), 1); // <10ms still gets 1 tick
        assert_eq!(deadline_from_timeout_ms(10), 1);
        assert_eq!(deadline_from_timeout_ms(11), 2);
        assert_eq!(deadline_from_timeout_ms(30_000), 3_000);
    }

    #[test]
    fn sanitize_extra_label_strips_unsafe_chars() {
        use std::path::PathBuf;
        let p = PathBuf::from("/var/tmp/my project!");
        assert_eq!(sanitize_extra_label(&p), "my_project_");
        let blank = PathBuf::from("/");
        assert_eq!(sanitize_extra_label(&blank), "root");
    }

    #[tokio::test]
    async fn build_store_creates_data_dir_and_limits() {
        let tmp = tempfile::tempdir().unwrap();
        let plugin_id = "test.plugin";
        let caps = CapabilitySet::from_iter(["notification".into()]);
        let store = build_store(
            plugin_id,
            tmp.path(),
            &[],
            caps,
            DEFAULT_MEMORY_LIMIT_MB,
            DEFAULT_CALL_TIMEOUT_MS,
        )
        .expect("store builds");
        assert!(store.data().capabilities.allows("notification"));
        assert_eq!(store.data().plugin_id, plugin_id);
        assert_eq!(store.data().call_timeout_ms, DEFAULT_CALL_TIMEOUT_MS);
        // `build_store` is the headless-safe constructor: host surfaces are
        // installed later, by `build_activation_store`, only when one exists.
        assert!(store.data().services.is_none());
    }

    #[tokio::test]
    async fn store_allows_component_modules_without_removing_resource_caps() {
        let tmp = tempfile::tempdir().unwrap();
        let mut store = build_store(
            "component",
            tmp.path(),
            &[],
            CapabilitySet::default(),
            1,
            5000,
        )
        .unwrap();
        let module = wasmtime::Module::new(engine(), b"\0asm\x01\0\0\0").unwrap();
        for _ in 0..MAX_CORE_INSTANCES {
            wasmtime::Instance::new_async(&mut store, &module, &[])
                .await
                .unwrap();
        }
        assert!(wasmtime::Instance::new_async(&mut store, &module, &[])
            .await
            .is_err());
        // The adapter shares guest memory. Keep the single-memory limit and
        // the manifest's byte budget instead of multiplying it per module.
        let memory = wasmtime::Memory::new(&mut store, wasmtime::MemoryType::new(1, None)).unwrap();
        assert!(memory.grow(&mut store, 16).is_err(), "1 MiB cap must hold");
        // Count guest module memories rather than host-created handles.
        let mut memory_store =
            build_store("memory", tmp.path(), &[], CapabilitySet::default(), 1, 5000).unwrap();
        let memory_module =
            wasmtime::Module::new(engine(), b"\0asm\x01\0\0\0\x05\x03\x01\x00\x01").unwrap();
        wasmtime::Instance::new_async(&mut memory_store, &memory_module, &[])
            .await
            .unwrap();
        assert!(
            wasmtime::Instance::new_async(&mut memory_store, &memory_module, &[])
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn build_store_records_the_extra_mount_mode() {
        let data = tempfile::tempdir().unwrap();
        let extra = tempfile::tempdir().unwrap();
        let extras = [extra.path().to_path_buf()];
        let read_only = CapabilitySet::from_iter(["filesystem:read".to_string()]);
        let writable = CapabilitySet::from_iter(["filesystem:write".to_string()]);

        let store =
            build_store("mounts", data.path(), &extras, read_only.clone(), 1, 5000).unwrap();
        assert_eq!(store.data().extra_mount_writable, Some(false));
        assert!(store.data().extra_mounts_match(&read_only));
        // Gaining write access later does not widen the existing mount.
        assert!(!store.data().extra_mounts_match(&writable));

        let store = build_store("mounts", data.path(), &extras, writable.clone(), 1, 5000).unwrap();
        assert_eq!(store.data().extra_mount_writable, Some(true));
        // A revoked or expired write grant leaves a read-write mount stale.
        assert!(!store.data().extra_mounts_match(&read_only));
        assert!(!store.data().extra_mounts_match(&CapabilitySet::default()));

        // No extra mount (none declared, or the path vanished): nothing to rebuild.
        let gone = [data.path().join("missing")];
        let store = build_store("mounts", data.path(), &gone, writable.clone(), 1, 5000).unwrap();
        assert_eq!(store.data().extra_mount_writable, None);
        assert!(store.data().extra_mounts_match(&read_only));
    }

    #[test]
    fn build_store_clamps_limits_and_blocks_forbidden_preopens() {
        let tmp = tempfile::TempDir::new().unwrap();
        let store = build_store(
            "clamped",
            tmp.path(),
            &[],
            CapabilitySet::default(),
            999_999,
            999_999_999,
        )
        .unwrap();
        assert_eq!(store.data().call_timeout_ms, MAX_CALL_TIMEOUT_MS);
        assert!(is_forbidden_preopen_path(Path::new("/")));
        let host_state = tmp.path().join(".host-state");
        std::fs::create_dir_all(&host_state).unwrap();
        assert!(is_forbidden_preopen_path(&host_state));
    }
}
