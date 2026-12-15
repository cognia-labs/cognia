//! Tauri command surface for the WASM plugin host. Mirrors the TS-side
//! IPC client in `lib/plugin/core/wasm-loader.ts`.
//!
//! - `plugin_wasm_load`        — compile + register a `type === "wasm"` plugin
//! - `plugin_wasm_activate`    — instantiate + call `init`, then retain the instance
//! - `plugin_wasm_deactivate`  — drop the retained live instance
//! - `plugin_wasm_call`        — invoke a guest export on the retained instance
//! - `plugin_wasm_unload`      — remove the compiled component (+ instance)
//! - `plugin_wasm_list`        — enumerate loaded plugins (debug UI)
//! - `plugin_wasm_logs`        — drain one plugin's guest log lines (Dev Session)
//!
//! `activate` stashes the live post-`init` `Store` + `Instance` in
//! `WasmPluginState::activated`; `call` reuses it (behind a per-plugin async
//! `Mutex`) so guest state set up in `init` persists and re-entry skips
//! re-instantiation. A call for a plugin that was never activated falls back to
//! a fresh throw-away store (no retained state) so ad-hoc exports still work.

use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
#[cfg(feature = "tauri-host")]
use tauri::State;

use super::super::PluginRuntimeState;
use super::bridge::{CancelReason, WasmRendererResponse};
use super::capabilities::logger::{WasmLogDrain, WasmLogSink};
use super::host::{
    ActivateOutcome, ActivatedPlugin, WasmManifestSlice, WasmPluginHost, WasmPluginSnapshot,
};
use super::store::{CapabilitySet, HostState};
use super::wit::since_v0_2;
use super::WasmPluginState;

/// Epoch checks yield back to the async executor; the outer wall-clock timer
/// owns the deadline. A host import must be able to lower its TIMEOUT response
/// without immediately trapping in canonical ABI allocation.
fn prepare_async_store(store: &mut wasmtime::Store<HostState>) {
    store.set_epoch_deadline(1);
    store.epoch_deadline_async_yield_and_update(1);
}

struct PendingActivation {
    state: WasmPluginState,
    plugin_id: String,
    generation: String,
    cancellation: super::capabilities::process::ProcessCancellation,
}

struct RetainedCallGuard {
    state: WasmPluginState,
    plugin_id: String,
    instance: Arc<tokio::sync::Mutex<ActivatedPlugin>>,
    cancellation: super::capabilities::process::ProcessCancellation,
    completed: bool,
}

fn remove_instance_if_current<T>(
    entries: &parking_lot::RwLock<std::collections::HashMap<String, Arc<T>>>,
    plugin_id: &str,
    expected: &Arc<T>,
) -> bool {
    let mut entries = entries.write();
    if entries
        .get(plugin_id)
        .is_some_and(|current| Arc::ptr_eq(current, expected))
    {
        entries.remove(plugin_id);
        true
    } else {
        false
    }
}

impl Drop for RetainedCallGuard {
    fn drop(&mut self) {
        if !self.completed {
            self.cancellation.cancel();
            remove_instance_if_current(&self.state.activated, &self.plugin_id, &self.instance);
        }
    }
}

impl Drop for PendingActivation {
    fn drop(&mut self) {
        let mut loaded = self.state.loaded.write();
        if let Some(entry) = loaded
            .get_mut(&self.plugin_id)
            .filter(|entry| entry.generation == self.generation)
        {
            entry
                .pending_activations
                .retain(|pending| !pending.same_execution(&self.cancellation));
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WasmLoadResult {
    pub plugin_api_version: String,
    pub generation: String,
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_wasm_load(
    state: State<'_, WasmPluginState>,
    runtime: State<'_, PluginRuntimeState>,
    plugin_id: String,
    manifest_json: String,
    plugin_path: String,
) -> Result<WasmLoadResult, String> {
    plugin_wasm_load_for_state(
        state.inner(),
        runtime.inner(),
        plugin_id,
        manifest_json,
        plugin_path,
    )
    .await
}

/// Host-neutral WASM load entry point shared by Tauri and `cognia-server`.
pub async fn plugin_wasm_load_for_state(
    state: &WasmPluginState,
    runtime: &PluginRuntimeState,
    plugin_id: String,
    manifest_json: String,
    plugin_path: String,
) -> Result<WasmLoadResult, String> {
    let manifest: WasmManifestSlice =
        serde_json::from_str(&manifest_json).map_err(|e| format!("manifest parse: {e}"))?;
    if manifest.id != plugin_id {
        return Err(format!(
            "plugin_id mismatch: command={plugin_id} manifest.id={}",
            manifest.id
        ));
    }
    let expected_root = runtime.plugin_dir(&plugin_id);
    let claimed_root = PathBuf::from(plugin_path);
    let wasm_state = state.clone();
    let plugin_api_version = tokio::task::spawn_blocking(move || {
        let plugin_root =
            crate::contained_path::validate_claimed_plugin_root(&expected_root, &claimed_root)?;
        WasmPluginHost::load(&wasm_state, manifest, plugin_root)
    })
    .await
    .map_err(|error| format!("WASM load task panicked: {error}"))??;
    let generation = state
        .loaded
        .read()
        .get(&plugin_id)
        .map(|entry| entry.generation.clone())
        .ok_or_else(|| format!("plugin disappeared after load: {plugin_id}"))?;
    Ok(WasmLoadResult {
        plugin_api_version,
        generation,
    })
}

fn granted_permissions(runtime: &PluginRuntimeState, plugin_id: &str) -> Vec<String> {
    runtime
        .permissions
        .read()
        .get(plugin_id)
        .map(|grants| {
            grants
                .iter()
                .filter(|grant| !crate::grant_expired(grant))
                .map(|g| g.permission.clone())
                .collect()
        })
        .unwrap_or_default()
}

/// The plugin's declared `shellCommands` allowlist, mirrored into the runtime
/// by `plugin_set_shell_allowlist` on enable. Reused verbatim by the WASM
/// `process.exec` gate so it matches the TS-plugin `shell:execute` gate.
fn granted_shell_commands(runtime: &PluginRuntimeState, plugin_id: &str) -> Vec<String> {
    runtime
        .shell_allowlist
        .read()
        .get(plugin_id)
        .cloned()
        .unwrap_or_default()
}

type CogniaPluginPre = since_v0_2::CogniaPluginPre<HostState>;

/// Snapshot what a fresh store for `plugin_id` needs out of the loaded-plugin
/// maps, refusing a stale generation. No lock is held once it returns.
fn loaded_instance_parts(
    state: &WasmPluginState,
    plugin_id: &str,
    generation: &str,
) -> Result<
    (
        WasmManifestSlice,
        Arc<CogniaPluginPre>,
        super::capabilities::process::ProcessCancellation,
    ),
    String,
> {
    let map = state.loaded.read();
    let entry = map
        .get(plugin_id)
        .ok_or_else(|| format!("plugin not loaded: {plugin_id}"))?;
    if entry.generation != generation {
        return Err(format!("stale WASM generation for {plugin_id}"));
    }
    // A trap, an interrupted call or deactivation invalidates this execution.
    // Only a successful activation can replace its cancellation token.
    if entry.process_cancel.is_cancelled() {
        return Err(format!(
            "WASM instance unavailable for {plugin_id}; reactivate the plugin"
        ));
    }
    let plugin_pre = state
        .pres
        .read()
        .get(plugin_id)
        .cloned()
        .ok_or_else(|| format!("plugin not instantiable (no pre): {plugin_id}"))?;
    Ok((
        entry.manifest.clone(),
        plugin_pre,
        entry.process_cancel.clone(),
    ))
}

/// Only this subdirectory is preopened. Replacement and rollback move the
/// package tree, while ordinary uninstall removes the owning host-state tree.
pub(crate) fn wasm_data_dir(
    runtime: &PluginRuntimeState,
    plugin_id: &str,
) -> Result<PathBuf, String> {
    crate::validate_plugin_id_path_component(plugin_id).map_err(|e| e.to_string())?;
    let owner = runtime.plugin_host_state_dir(plugin_id);
    let data = owner.join("wasm-data");
    for directory in [&runtime.plugin_state_dir, &owner] {
        match std::fs::create_dir(directory) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(format!("create WASM data directory: {error}")),
        }
        crate::contained_path::resolve_existing_plugin_dir(directory, ".")?;
    }
    if !data.try_exists().map_err(|e| e.to_string())? {
        let package = runtime.plugin_dir(plugin_id);
        let prior = package.join("data");
        if prior.try_exists().map_err(|e| e.to_string())? {
            crate::contained_path::resolve_existing_plugin_dir(&package, ".")?;
            crate::contained_path::resolve_existing_plugin_dir(&package, "data")?;
            std::fs::rename(prior, &data).map_err(|e| format!("preserve WASM files: {e}"))?;
        } else {
            std::fs::create_dir_all(&data)
                .map_err(|e| format!("create WASM data directory: {e}"))?;
        }
    }
    crate::contained_path::resolve_existing_plugin_dir(&data, ".")?;
    Ok(data)
}

/// Build a store scoped to the plugin's current grants, instantiate the
/// component and run the guest's `init` with `config_json`, bounded by the
/// store's call timeout and by `process_cancel`. Shared by activation and by
/// the rebuild of a retained instance whose mounts no longer match its grants.
#[allow(clippy::too_many_arguments)]
async fn build_initialized_instance(
    state: &WasmPluginState,
    runtime: &PluginRuntimeState,
    plugin_id: &str,
    manifest: &WasmManifestSlice,
    plugin_pre: &CogniaPluginPre,
    config_json: &str,
    process_cancel: &super::capabilities::process::ProcessCancellation,
    generation: &str,
) -> Result<(wasmtime::Store<HostState>, since_v0_2::CogniaPlugin), String> {
    let perms = granted_permissions(runtime, plugin_id);
    let shell_allow = granted_shell_commands(runtime, plugin_id);
    let data_dir = wasm_data_dir(runtime, plugin_id)?;
    let services = WasmPluginHost::host_services(state);
    let mut store = WasmPluginHost::build_activation_store(
        manifest,
        &data_dir,
        &perms,
        &shell_allow,
        services,
    )?;

    store.data_mut().process_cancel = process_cancel.clone();
    store.data_mut().process_grants = Some(super::capabilities::process::LiveProcessGrants::new(
        runtime, plugin_id,
    ));
    store.data_mut().log_sink = Some(WasmLogSink::new(state.logs.clone(), generation.to_string()));
    prepare_async_store(&mut store);
    let timeout_ms = store.data().call_timeout_ms;
    let initialize = tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), async {
        let bindings = plugin_pre
            .instantiate_async(&mut store)
            .await
            .map_err(|e| format!("instantiate component: {e}"))?;
        bindings
            .call_init(&mut store, config_json.as_bytes())
            .await
            .map_err(|e| format!("guest init host error: {e}"))?
            .map_err(|e| format!("guest init returned error: {e}"))?;
        Ok::<_, String>(bindings)
    });
    let bindings = tokio::select! {
        biased;
        _ = process_cancel.cancelled() => return Err("CANCELLED: WASM activation was stopped".into()),
        result = initialize => result.map_err(|_| "TIMEOUT: WASM activation exceeded its deadline".to_string())??,
    };
    Ok((store, bindings))
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_wasm_activate(
    state: State<'_, WasmPluginState>,
    runtime: State<'_, PluginRuntimeState>,
    plugin_id: String,
    config_json: String,
    generation: String,
) -> Result<ActivateOutcome, String> {
    plugin_wasm_activate_generation_for_state(
        state.inner(),
        runtime.inner(),
        plugin_id,
        config_json,
        generation,
    )
    .await
}

/// Host-neutral activation entry point shared by Tauri and `cognia-server`.
pub async fn plugin_wasm_activate_for_state(
    state: &WasmPluginState,
    runtime: &PluginRuntimeState,
    plugin_id: String,
    config_json: String,
) -> Result<ActivateOutcome, String> {
    let generation = state
        .loaded
        .read()
        .get(&plugin_id)
        .map(|entry| entry.generation.clone())
        .ok_or_else(|| format!("plugin not loaded: {plugin_id}"))?;
    plugin_wasm_activate_generation_for_state(state, runtime, plugin_id, config_json, generation)
        .await
}

pub async fn plugin_wasm_activate_generation_for_state(
    state: &WasmPluginState,
    runtime: &PluginRuntimeState,
    plugin_id: String,
    config_json: String,
    generation: String,
) -> Result<ActivateOutcome, String> {
    // Snapshot what we need out of the loaded-plugin maps without holding
    // their locks across the `.await` below. The typed pre-instantiation
    // handle (built once at load) carries the linker + import resolution, so
    // per call we only build a fresh permission-scoped Store and instantiate.
    let (manifest, plugin_api_version, plugin_pre, process_cancel) = {
        let mut map = state.loaded.write();
        let entry = map
            .get_mut(&plugin_id)
            .ok_or_else(|| format!("plugin not loaded: {plugin_id}"))?;
        if entry.generation != generation {
            return Err(format!("stale WASM generation for {plugin_id}"));
        }
        let plugin_pre = state
            .pres
            .read()
            .get(&plugin_id)
            .cloned()
            .ok_or_else(|| format!("plugin not instantiable (no pre): {plugin_id}"))?;
        let pending = super::capabilities::process::ProcessCancellation::default();
        // Supersede earlier pending initializations without stopping the
        // working instance until this candidate successfully commits.
        for previous in &entry.pending_activations {
            previous.cancel();
        }
        entry.pending_activations.push(pending.clone());
        (
            entry.manifest.clone(),
            entry.plugin_api_version.clone(),
            plugin_pre,
            pending,
        )
    };

    let _pending = PendingActivation {
        state: state.clone(),
        plugin_id: plugin_id.clone(),
        generation: generation.clone(),
        cancellation: process_cancel.clone(),
    };
    let (store, bindings) = build_initialized_instance(
        state,
        runtime,
        &plugin_id,
        &manifest,
        &plugin_pre,
        &config_json,
        &process_cancel,
        &generation,
    )
    .await?;

    // Retain the live post-init instance so subsequent calls reuse it (state set
    // up in `init` persists) instead of re-instantiating a fresh, un-init'd
    // store. Replaces any prior activation for this id (re-activate = reset).
    let call_timeout_ms = store.data().call_timeout_ms;
    let mut loaded = state.loaded.write();
    if loaded
        .get(&plugin_id)
        .is_none_or(|entry| entry.generation != generation)
    {
        return Err(format!("stale WASM generation for {plugin_id}"));
    }
    if process_cancel.is_cancelled() {
        return Err("CANCELLED: plugin was stopped during activation".into());
    }
    let entry = loaded.get_mut(&plugin_id).expect("generation was checked");
    entry.commit_activation(&process_cancel);
    state.activated.write().insert(
        plugin_id.clone(),
        Arc::new(tokio::sync::Mutex::new(ActivatedPlugin {
            generation,
            store,
            bindings,
            call_timeout_ms,
            config_json,
        })),
    );

    Ok(ActivateOutcome {
        exports: vec![
            "init".into(),
            "on-event".into(),
            "tool-execute".into(),
            "workflow-node-execute".into(),
        ],
        plugin_api_version,
    })
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_wasm_deactivate(
    state: State<'_, WasmPluginState>,
    plugin_id: String,
    generation: String,
) -> Result<bool, String> {
    plugin_wasm_deactivate_generation_for_state(state.inner(), plugin_id, generation).await
}

/// Host-neutral deactivation entry point shared by Tauri and `cognia-server`.
pub async fn plugin_wasm_deactivate_for_state(
    state: &WasmPluginState,
    plugin_id: String,
) -> Result<bool, String> {
    let generation = state
        .loaded
        .read()
        .get(&plugin_id)
        .map(|entry| entry.generation.clone())
        .ok_or_else(|| format!("plugin not loaded: {plugin_id}"))?;
    plugin_wasm_deactivate_generation_for_state(state, plugin_id, generation).await
}

pub async fn plugin_wasm_deactivate_generation_for_state(
    state: &WasmPluginState,
    plugin_id: String,
    generation: String,
) -> Result<bool, String> {
    // Never acquire the instance mutex before signalling cancellation: the
    // running host import holds it while waiting for a process or renderer.
    let loaded = state.loaded.write();
    let entry = loaded
        .get(&plugin_id)
        .filter(|entry| entry.generation == generation)
        .ok_or_else(|| format!("stale WASM generation for {plugin_id}"))?;
    entry.process_cancel.cancel();
    for pending in &entry.pending_activations {
        pending.cancel();
    }
    let activated = state.activated.read().get(&plugin_id).cloned();
    // Cancel first, THEN drop. An in-flight bridge round trip holds the
    // instance's async mutex for up to 30 s; without this the store stays alive
    // (and the guest stays blocked) long after the user disabled the plugin.
    // Epoch interruption does not help — a host import awaiting the renderer is
    // not executing wasm.
    if let Some(bridge) = WasmPluginHost::renderer_bridge(state) {
        bridge.cancel_plugin(&plugin_id, CancelReason::Deactivate);
    }
    // Drop the live instance (frees the Store / guest memory); the compiled
    // component stays loaded so a later activate is cheap. Returns whether the
    // plugin is still loaded (mirrors the prior contract).
    if let Some(current) = activated {
        remove_instance_if_current(&state.activated, &plugin_id, &current);
    }
    Ok(true)
}

/// Classified dispatch failure. A `Trap` is a host-side wasmtime fault (trap or
/// epoch-deadline timeout) that leaves the `Store`'s guest memory in an
/// indeterminate, half-executed state — the retained instance must be evicted
/// before any reuse. A `Guest` error is a normal `Result::Err` the guest
/// returned: the `Store` is still consistent and the instance is safe to keep.
enum DispatchError {
    Trap(String),
    Guest(String),
}

impl DispatchError {
    fn into_message(self) -> String {
        match self {
            DispatchError::Trap(m) | DispatchError::Guest(m) => m,
        }
    }

    /// Whether this failure left the retained `Store` in an unusable state and
    /// the activated instance must be evicted before the next call.
    fn poisons_store(&self) -> bool {
        matches!(self, DispatchError::Trap(_))
    }
}

/// Dispatch one export against a live instance. Shared by the retained-instance
/// path and the un-activated fallback so the export match lives in one place.
async fn dispatch_export(
    bindings: &since_v0_2::CogniaPlugin,
    store: &mut wasmtime::Store<HostState>,
    export_name: &str,
    payload_bytes: &[u8],
) -> Result<Vec<u8>, DispatchError> {
    match export_name {
        "init" => {
            // `init` is routable through plugin_wasm_call for ad-hoc re-init;
            // its unit return maps to empty output.
            bindings
                .call_init(store, payload_bytes)
                .await
                .map_err(|e| DispatchError::Trap(format!("guest init: {e}")))?
                .map_err(|e| DispatchError::Guest(format!("guest init err: {e}")))?;
            Ok(Vec::new())
        }
        "on-event" => bindings
            .call_on_event(store, "event", payload_bytes)
            .await
            .map_err(|e| DispatchError::Trap(format!("guest on-event: {e}")))?
            .map_err(|e| DispatchError::Guest(format!("guest on-event err: {e}"))),
        "tool-execute" => {
            let (name, args) = tool_input(payload_bytes).map_err(DispatchError::Guest)?;
            bindings
                .call_tool_execute(store, &name, &args)
                .await
                .map_err(|e| DispatchError::Trap(format!("guest tool-execute: {e}")))?
                .map_err(|e| DispatchError::Guest(format!("guest tool-execute err: {e}")))
        }
        "workflow-node-execute" => bindings
            .call_workflow_node_execute(store, &extract_kind(payload_bytes), payload_bytes)
            .await
            .map_err(|e| DispatchError::Trap(format!("guest workflow-node-execute: {e}")))?
            .map_err(|e| DispatchError::Guest(format!("guest workflow-node-execute err: {e}"))),
        // A bad export name never ran guest code — treat as a plain (non-poisoning) error.
        other => Err(DispatchError::Guest(format!("unknown export: {other}"))),
    }
}

/// UTF-8 JSON back to TS if possible, else an escape-encoded length marker so a
/// non-text guest payload still surfaces a diagnostic. The TS wrapper attempts
/// JSON.parse and falls back to the raw string.
fn encode_output(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| {
        let raw = e.into_bytes();
        format!("\"<binary {} bytes>\"", raw.len())
    })
}

#[derive(serde::Deserialize)]
pub struct WasmExecution {
    id: String,
    #[serde(default)]
    cancel: bool,
}

type ExecutionKey = (String, String, String);
type ExecutionToken = super::capabilities::process::ProcessCancellation;

#[derive(Default)]
pub struct WasmExecutions(
    parking_lot::Mutex<std::collections::HashMap<ExecutionKey, ExecutionToken>>,
);

struct PendingExecution<'a> {
    calls: &'a WasmExecutions,
    key: ExecutionKey,
}

impl Drop for PendingExecution<'_> {
    fn drop(&mut self) {
        self.calls.0.lock().remove(&self.key);
    }
}

impl WasmExecutions {
    async fn run(
        &self,
        key: ExecutionKey,
        cancel: bool,
        call: impl std::future::Future<Output = Result<String, String>>,
    ) -> Result<String, String> {
        let token = {
            let mut entries = self.0.lock();
            if cancel {
                if let Some(token) = entries.get(&key) {
                    token.cancel();
                }
                return Ok("null".into());
            }
            if entries.contains_key(&key) {
                return Err("duplicate WASM execution id".into());
            }
            let token = ExecutionToken::default();
            entries.insert(key.clone(), token.clone());
            token
        };
        let _pending = PendingExecution { calls: self, key };
        // Dropping an active call runs RetainedCallGuard just like a trap;
        // dropping a queued call leaves the active instance alone.
        tokio::select! {
            biased;
            _ = token.cancelled() => Err("WASM workflow cancelled".into()),
            result = call => result,
        }
    }
}

pub async fn plugin_wasm_execute_for_state(
    state: &WasmPluginState,
    runtime: &PluginRuntimeState,
    plugin_id: String,
    export_name: String,
    payload_json: String,
    generation: String,
    execution: Option<WasmExecution>,
) -> Result<String, String> {
    let key = execution.map(|execution| {
        (
            (plugin_id.clone(), generation.clone(), execution.id),
            execution.cancel,
        )
    });
    let call = plugin_wasm_call_generation_for_state(
        state,
        runtime,
        plugin_id,
        export_name,
        payload_json,
        generation,
    );
    match key {
        Some((key, cancel)) => state.executions.run(key, cancel, call).await,
        None => call.await,
    }
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_wasm_call(
    state: State<'_, WasmPluginState>,
    runtime: State<'_, PluginRuntimeState>,
    plugin_id: String,
    export_name: String,
    payload_json: String,
    generation: String,
    execution: Option<WasmExecution>,
) -> Result<String, String> {
    plugin_wasm_execute_for_state(
        state.inner(),
        runtime.inner(),
        plugin_id,
        export_name,
        payload_json,
        generation,
        execution,
    )
    .await
}

/// Host-neutral guest-call entry point shared by Tauri and `cognia-server`.
pub async fn plugin_wasm_call_for_state(
    state: &WasmPluginState,
    runtime: &PluginRuntimeState,
    plugin_id: String,
    export_name: String,
    payload_json: String,
) -> Result<String, String> {
    let generation = state
        .loaded
        .read()
        .get(&plugin_id)
        .map(|entry| entry.generation.clone())
        .ok_or_else(|| format!("plugin not loaded: {plugin_id}"))?;
    plugin_wasm_call_generation_for_state(
        state,
        runtime,
        plugin_id,
        export_name,
        payload_json,
        generation,
    )
    .await
}

pub async fn plugin_wasm_call_generation_for_state(
    state: &WasmPluginState,
    runtime: &PluginRuntimeState,
    plugin_id: String,
    export_name: String,
    payload_json: String,
    generation: String,
) -> Result<String, String> {
    if export_name.trim().is_empty() {
        return Err("export_name is empty".into());
    }
    let payload_bytes = payload_json.into_bytes();

    // Fast path: reuse the retained post-init instance. Clone the Arc so the
    // registry RwLock isn't held across the await; the per-plugin async Mutex
    // then serialises calls into this instance (wasmtime needs &mut Store).
    // Bound lock acquisition by the plugin's call timeout so queued concurrent
    // callers fail promptly instead of waiting behind an unbounded chain.
    let retained = state.activated.read().get(&plugin_id).cloned();
    if let Some(activated) = retained {
        let lock_timeout_ms = state
            .loaded
            .read()
            .get(&plugin_id)
            .and_then(|loaded| loaded.manifest.wasm.call_timeout_ms)
            .unwrap_or(super::store::DEFAULT_CALL_TIMEOUT_MS)
            .clamp(1, super::store::DEFAULT_CALL_TIMEOUT_MS);
        let result = {
            let mut guard = tokio::time::timeout(
                std::time::Duration::from_millis(lock_timeout_ms),
                activated.lock(),
            )
            .await
            .map_err(|_| {
                format!(
                    "WASM plugin {plugin_id} busy: timed out after {lock_timeout_ms}ms waiting for instance lock"
                )
            })?;
            let ap = &mut *guard;
            if ap.generation != generation {
                return Err(format!("stale WASM generation for {plugin_id}"));
            }
            if !state
                .activated
                .read()
                .get(&plugin_id)
                .is_some_and(|current| Arc::ptr_eq(current, &activated))
            {
                return Err(format!("WASM activation changed for {plugin_id}"));
            }
            let mut running = RetainedCallGuard {
                state: state.clone(),
                plugin_id: plugin_id.clone(),
                instance: activated.clone(),
                cancellation: ap.store.data().process_cancel.clone(),
                completed: false,
            };
            let current: CapabilitySet = granted_permissions(runtime, &plugin_id)
                .into_iter()
                .collect();
            if ap.store.data().extra_mounts_match(&current) {
                ap.store.data_mut().capabilities = current;
            } else {
                // A `filesystem:write` grant was revoked, expired or added
                // since this store was built, and WASI fixed its extra mounts'
                // mode then. Rebuild the instance under the current grants and
                // re-run `init` with the activation's config before the call;
                // a call already running finished on the old store. If the
                // rebuild fails, the early return drops `running` uncompleted,
                // which evicts the stale instance instead of reusing it.
                let (manifest, plugin_pre, _) =
                    loaded_instance_parts(state, &plugin_id, &generation)?;
                let cancellation = ap.store.data().process_cancel.clone();
                let (store, bindings) = build_initialized_instance(
                    state,
                    runtime,
                    &plugin_id,
                    &manifest,
                    &plugin_pre,
                    &ap.config_json,
                    &cancellation,
                    &generation,
                )
                .await
                .map_err(|e| format!("rebuild WASM instance after a permission change: {e}"))?;
                ap.call_timeout_ms = store.data().call_timeout_ms;
                ap.store = store;
                ap.bindings = bindings;
            }
            ap.store.data_mut().shell_allowlist = granted_shell_commands(runtime, &plugin_id);
            prepare_async_store(&mut ap.store);
            let result = tokio::time::timeout(
                std::time::Duration::from_millis(ap.call_timeout_ms),
                dispatch_export(&ap.bindings, &mut ap.store, &export_name, &payload_bytes),
            )
            .await
            .unwrap_or_else(|_| {
                Err(DispatchError::Trap(
                    "TIMEOUT: WASM call exceeded its deadline".into(),
                ))
            });
            // On a trap the guard cancels and evicts before releasing the
            // instance mutex, so even a queued caller cannot reuse this store.
            running.completed = !matches!(&result, Err(error) if error.poisons_store());
            result
        };
        return result
            .map(encode_output)
            .map_err(DispatchError::into_message);
    }

    // Fallback: the plugin was never activated (no retained state). Build a
    // throw-away store + instance for this one call from the cached pre. This
    // does NOT run `init`, so a stateful guest should be activated first; kept
    // for ad-hoc exports.
    let (manifest, plugin_pre, process_cancel) =
        loaded_instance_parts(state, &plugin_id, &generation)?;

    let perms = granted_permissions(runtime, &plugin_id);
    let shell_allow = granted_shell_commands(runtime, &plugin_id);
    let data_dir = wasm_data_dir(runtime, &plugin_id)?;
    let services = WasmPluginHost::host_services(state);
    let mut store = WasmPluginHost::build_activation_store(
        &manifest,
        &data_dir,
        &perms,
        &shell_allow,
        services,
    )?;

    store.data_mut().process_cancel = process_cancel.clone();
    store.data_mut().process_grants = Some(super::capabilities::process::LiveProcessGrants::new(
        runtime, &plugin_id,
    ));
    store.data_mut().log_sink = Some(WasmLogSink::new(state.logs.clone(), generation.clone()));
    prepare_async_store(&mut store);
    let timeout_ms = store.data().call_timeout_ms;
    tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), async {
        let bindings = plugin_pre
            .instantiate_async(&mut store)
            .await
            .map_err(|e| format!("instantiate component: {e}"))?;
        let bytes = dispatch_export(&bindings, &mut store, &export_name, &payload_bytes)
            .await
            .map_err(DispatchError::into_message)?;
        Ok(encode_output(bytes))
    })
    .await
    .map_err(|_| "TIMEOUT: WASM call exceeded its deadline".to_string())?
}

/// Split the host dispatch envelope into the two WIT parameters.
fn tool_input(payload: &[u8]) -> Result<(String, Vec<u8>), String> {
    #[derive(serde::Deserialize)]
    struct ToolInput {
        kind: String,
        args: serde_json::Map<String, serde_json::Value>,
    }
    let input: ToolInput =
        serde_json::from_slice(payload).map_err(|e| format!("invalid WASM tool input: {e}"))?;
    if input.kind.trim().is_empty() {
        return Err("WASM tool name is empty".into());
    }
    let args = serde_json::to_vec(&input.args).map_err(|e| e.to_string())?;
    Ok((input.kind, args))
}

/// Extract a `"kind": "..."` field from a JSON payload byte slice for the
/// workflow-node-execute export. Falls back to the empty
/// string when parsing fails, in which case the guest decides how to
/// dispatch.
fn extract_kind(payload: &[u8]) -> String {
    serde_json::from_slice::<serde_json::Value>(payload)
        .ok()
        .and_then(|v| v.get("kind").and_then(|k| k.as_str().map(str::to_string)))
        .unwrap_or_default()
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_wasm_unload(
    state: State<'_, WasmPluginState>,
    plugin_id: String,
    generation: String,
) -> Result<bool, String> {
    plugin_wasm_unload_generation_for_state(state.inner(), plugin_id, generation).await
}

/// Host-neutral unload entry point shared by Tauri and `cognia-server`.
pub async fn plugin_wasm_unload_for_state(
    state: &WasmPluginState,
    plugin_id: String,
) -> Result<bool, String> {
    let generation = state
        .loaded
        .read()
        .get(&plugin_id)
        .map(|entry| entry.generation.clone());
    let Some(generation) = generation else {
        return Ok(false);
    };
    plugin_wasm_unload_generation_for_state(state, plugin_id, generation).await
}

pub async fn plugin_wasm_unload_generation_for_state(
    state: &WasmPluginState,
    plugin_id: String,
    generation: String,
) -> Result<bool, String> {
    WasmPluginHost::unload_generation(state, &plugin_id, &generation)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_wasm_renderer_response(
    state: State<'_, WasmPluginState>,
    response: WasmRendererResponse,
) -> Result<(), String> {
    plugin_wasm_renderer_response_for_state(state.inner(), response).await
}

/// Host-neutral bridge-response entry point.
///
/// A host with no renderer bridge installed simply drops the frame: that is the
/// headless posture, not an error, and returning `Err` would make the renderer
/// retry something that can never succeed. Unknown, duplicate, late, and
/// identity-mismatched frames are all handled inside
/// [`WasmRendererBridge::resolve`].
pub async fn plugin_wasm_renderer_response_for_state(
    state: &WasmPluginState,
    response: WasmRendererResponse,
) -> Result<(), String> {
    if let Some(bridge) = WasmPluginHost::renderer_bridge(state) {
        bridge.resolve(response);
    }
    Ok(())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_wasm_list(
    state: State<'_, WasmPluginState>,
) -> Result<Vec<WasmPluginSnapshot>, String> {
    plugin_wasm_list_for_state(state.inner()).await
}

/// Host-neutral snapshot entry point shared by Tauri and `cognia-server`.
pub async fn plugin_wasm_list_for_state(
    state: &WasmPluginState,
) -> Result<Vec<WasmPluginSnapshot>, String> {
    Ok(WasmPluginHost::snapshot(state))
}

/// Drain one plugin's guest log lines for the plugin Dev Session.
///
/// Desktop-local (a `local-only` command in the companion contract): the
/// renderer that reads it is the one that also receives each line as a
/// `plugin-wasm://log` event, and calls this to backfill what it has not seen,
/// so `afterSequence` is the highest sequence it holds of `generation`.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_wasm_logs(
    state: State<'_, WasmPluginState>,
    plugin_id: String,
    generation: Option<String>,
    after_sequence: Option<u64>,
) -> Result<WasmLogDrain, String> {
    plugin_wasm_logs_for_state(state.inner(), plugin_id, generation, after_sequence)
}

/// Host-neutral twin of [`plugin_wasm_logs`].
pub fn plugin_wasm_logs_for_state(
    state: &WasmPluginState,
    plugin_id: String,
    generation: Option<String>,
    after_sequence: Option<u64>,
) -> Result<WasmLogDrain, String> {
    if plugin_id.trim().is_empty() {
        return Err("plugin_id is empty".into());
    }
    Ok(state
        .logs
        .drain(&plugin_id, generation.as_deref(), after_sequence))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn workflow_cancel_is_scoped_to_the_execution_and_generation() {
        use std::future::Future;
        let calls = WasmExecutions::default();
        let key =
            |generation: &str, id: &str| ("demo".to_owned(), generation.to_owned(), id.to_owned());
        let mut running = std::pin::pin!(calls.run(key("a", "1"), false, std::future::pending()));
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(running.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        for (generation, id) in [("b", "1"), ("a", "2")] {
            calls
                .run(key(generation, id), true, std::future::pending())
                .await
                .unwrap();
        }
        assert!(!calls.0.lock().get(&key("a", "1")).unwrap().is_cancelled());
        calls
            .run(key("a", "1"), true, std::future::pending())
            .await
            .unwrap();
        assert_eq!(running.await.unwrap_err(), "WASM workflow cancelled");
        assert!(calls.0.lock().is_empty());
    }

    #[test]
    fn stale_cleanup_preserves_a_replacement_instance() {
        let old = Arc::new(());
        let replacement = Arc::new(());
        let entries = parking_lot::RwLock::new(std::collections::HashMap::from([(
            "plugin".to_string(),
            replacement.clone(),
        )]));
        assert!(!remove_instance_if_current(&entries, "plugin", &old));
        assert!(Arc::ptr_eq(
            entries.read().get("plugin").unwrap(),
            &replacement
        ));
        assert!(remove_instance_if_current(&entries, "plugin", &replacement));
        assert!(entries.read().is_empty());
    }

    #[test]
    fn a_rebuild_refuses_a_stale_generation_or_a_plugin_without_a_pre() {
        use super::super::host::LoadedPlugin;
        let state = WasmPluginState::default();
        let manifest: WasmManifestSlice = serde_json::from_value(serde_json::json!({
            "id":"rebuild", "version":"1.0.0", "wasmMain":"plugin.wasm",
            "wasm":{"apiVersion":"0.2.0", "fs": {"preopens": ["/tmp"]}}
        }))
        .unwrap();
        let refusal = |generation: &str| match loaded_instance_parts(&state, "rebuild", generation)
        {
            Ok(_) => panic!("expected {generation} to be refused"),
            Err(error) => error,
        };
        assert!(refusal("g1").contains("not loaded"));
        state.loaded.write().insert(
            "rebuild".into(),
            LoadedPlugin {
                generation: "g1".into(),
                process_cancel: Default::default(),
                pending_activations: vec![],
                manifest,
                plugin_path: PathBuf::new(),
                component: wasmtime::component::Component::from_binary(
                    super::super::engine::engine(),
                    b"\0asm\x0d\0\x01\0",
                )
                .unwrap(),
                plugin_api_version: "0.2.0".into(),
            },
        );
        assert!(refusal("g0").contains("stale WASM generation"));
        // The synthetic component has no typed pre: the rebuild cannot
        // instantiate it, so the caller evicts instead of reusing the store.
        assert!(refusal("g1").contains("no pre"));
        state.loaded.read()["rebuild"].process_cancel.cancel();
        assert!(refusal("g1").contains("reactivate"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stopping_a_generation_cancels_its_process_but_stale_stops_do_not() {
        use super::super::capabilities::process::{execute, ExecOptions};
        use super::super::host::LoadedPlugin;
        for unload in [false, true] {
            let state = WasmPluginState::default();
            let manifest: WasmManifestSlice = serde_json::from_value(serde_json::json!({
                "id":"process-stop", "version":"1.0.0", "wasmMain":"plugin.wasm",
                "wasm":{"apiVersion":"0.2.0"}
            }))
            .unwrap();
            let cancellation = super::super::capabilities::process::ProcessCancellation::default();
            state.loaded.write().insert(
                "process-stop".into(),
                LoadedPlugin {
                    generation: "current".into(),
                    process_cancel: cancellation.clone(),
                    pending_activations: vec![],
                    manifest,
                    plugin_path: PathBuf::new(),
                    component: wasmtime::component::Component::from_binary(
                        super::super::engine::engine(),
                        b"\0asm\x0d\0\x01\0",
                    )
                    .unwrap(),
                    plugin_api_version: "0.2.0".into(),
                },
            );
            let stale = if unload {
                plugin_wasm_unload_generation_for_state(
                    &state,
                    "process-stop".into(),
                    "stale".into(),
                )
                .await
            } else {
                plugin_wasm_deactivate_generation_for_state(
                    &state,
                    "process-stop".into(),
                    "stale".into(),
                )
                .await
            };
            assert!(stale.unwrap_err().contains("stale"));
            assert!(
                !cancellation.is_cancelled(),
                "stale teardown cannot stop the current generation"
            );
            let mut host = super::super::store::test_host_state("process-stop", &["process:spawn"]);
            host.shell_allowlist = vec!["sleep".into()];
            host.process_cancel = cancellation.clone();
            let task = tokio::spawn(async move {
                execute(
                    &mut host,
                    "/bin/sleep".into(),
                    vec!["10".into()],
                    ExecOptions::default(),
                    Some(vec![]),
                )
                .await
            });
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            if unload {
                plugin_wasm_unload_generation_for_state(
                    &state,
                    "process-stop".into(),
                    "current".into(),
                )
                .await
                .unwrap();
            } else {
                plugin_wasm_deactivate_generation_for_state(
                    &state,
                    "process-stop".into(),
                    "current".into(),
                )
                .await
                .unwrap();
            }
            assert!(cancellation.is_cancelled());
            let error = tokio::time::timeout(std::time::Duration::from_secs(2), task)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err();
            assert!(error.starts_with("CANCELLED:"));
        }
    }

    #[test]
    fn tool_dispatch_preserves_business_kind_and_refuses_a_missing_envelope() {
        let (name, args) = tool_input(br#"{"kind":"format","args":{"kind":"rust"}}"#).unwrap();
        assert_eq!(name, "format");
        assert_eq!(args, br#"{"kind":"rust"}"#);
        assert!(tool_input(br#"{"kind":"format"}"#).is_err());
        assert!(tool_input(br#"{"kind":"","args":{}}"#).is_err());
    }

    #[test]
    fn extract_kind_returns_kind_field() {
        assert_eq!(extract_kind(br#"{"kind":"format-rust"}"#), "format-rust");
    }

    #[test]
    fn extract_kind_returns_empty_when_missing() {
        assert_eq!(extract_kind(b"{}"), "");
        assert_eq!(extract_kind(b"not json"), "");
    }

    #[test]
    fn logs_drain_returns_the_current_generation_only() {
        let state = WasmPluginState::default();
        state.logs.begin_generation("demo", "g1");
        state.logs.record(
            "demo",
            "g1",
            super::super::capabilities::logger::WasmLogLevel::Info,
            "",
            "from g1",
        );
        state.logs.begin_generation("demo", "g2");
        state.logs.record(
            "demo",
            "g2",
            super::super::capabilities::logger::WasmLogLevel::Info,
            "",
            "from g2",
        );
        let drain = plugin_wasm_logs_for_state(&state, "demo".into(), None, None).unwrap();
        assert_eq!(drain.generation.as_deref(), Some("g2"));
        assert_eq!(drain.entries.len(), 1);
        assert_eq!(drain.entries[0].message, "from g2");
        let json = serde_json::to_value(&drain).unwrap();
        assert_eq!(json["entries"][0]["sequence"], 1);
        assert_eq!(json["entries"][0]["timestampMs"].is_i64(), true);
    }

    #[test]
    fn logs_drain_rejects_an_empty_plugin_id() {
        let state = WasmPluginState::default();
        assert!(plugin_wasm_logs_for_state(&state, " ".into(), None, None).is_err());
    }

    #[test]
    fn installed_host_services_receive_each_log_line_as_an_event() {
        use super::super::services::test_support::{
            RecordingWasmBridgeTransport, RecordingWasmHostServices,
        };
        let state = WasmPluginState::default();
        let transport = Arc::new(RecordingWasmBridgeTransport::new());
        WasmPluginHost::install_host_services(
            &state,
            Arc::new(RecordingWasmHostServices::empty().with_log_events(transport.clone())),
        );
        state.logs.begin_generation("demo", "g1");
        state.logs.record(
            "demo",
            "g1",
            super::super::capabilities::logger::WasmLogLevel::Warn,
            "",
            "pushed",
        );
        let frames =
            transport.frames_for(super::super::capabilities::logger::LOG_EVENT);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["message"], "pushed");
    }

    #[tokio::test]
    async fn list_starts_empty() {
        let state = WasmPluginState::default();
        let snap = WasmPluginHost::snapshot(&state);
        assert!(snap.is_empty());
    }

    #[tokio::test]
    async fn unload_unknown_returns_false() {
        let state = WasmPluginState::default();
        assert!(!WasmPluginHost::unload(&state, "ghost"));
    }

    #[test]
    fn dispatch_error_only_trap_poisons_the_store() {
        // A host trap/timeout leaves the Store poisoned → the retained instance
        // must be evicted. A guest-returned error keeps the Store consistent.
        assert!(DispatchError::Trap("trapped".into()).poisons_store());
        assert!(!DispatchError::Guest("boom".into()).poisons_store());
        assert_eq!(DispatchError::Trap("t".into()).into_message(), "t");
        assert_eq!(DispatchError::Guest("g".into()).into_message(), "g");
    }
}
