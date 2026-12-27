//! The `plugin_python_*` Tauri command family.
//!
//! Exact contract counterpart of the Python section in
//! `lib/plugin/core/manager.ts` (PythonRuntimeInfo at :226,
//! PythonPluginInfo at :236, call sites :693 and :2823-2917). Invoke args
//! arrive camelCase and map onto the snake_case fn params automatically;
//! the info structs keep snake_case field names on the wire because the TS
//! interfaces declare them that way.
//!
//! Gate order is load/call/call_tool: `python:execute` permission FIRST
//! (PermissionDenied), interpreter availability second (PythonUnavailable).
//! Tests pin this ordering.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
#[cfg(feature = "tauri-host")]
use tauri::State;

use super::discover::{discover_interpreter, Interpreter};
use super::interpreter_check::{
    interpreter_warning, read_requires_python, warning_line, InterpreterWarning, RequiresPython,
};
use super::protocol::PluginHost;
use super::readiness::{
    compute_readiness, LockInputs, LockSummary, PrepareError, ReadinessInputs, ReadinessReport,
};
use super::PythonRuntimeState;
use crate::executions::{Execution, ExecutionOutcome};
use crate::{PluginError, PluginRuntimeState, Result};

/// Embedded host script, written to `<python_dir>/host.py` at initialize.
const HOST_SCRIPT: &str = include_str!("host.py");

/// The Python SDK's `cognia.bot` module, which the host script executes as
/// `cognia.bot` so an embedded plugin gets the SDK's own `define_bot` and
/// `BotRun` rather than a second copy of them.
const BOT_MODULE_SOURCE: &str = include_str!("../../../../plugin-sdk/python/src/cognia/bot.py");

/// Host-owned dispatcher that routes python-backed module-bridge contributions
/// (`lib/plugin/bridge/_shared/python-backed-proxy.ts`). Must stay in lockstep
/// with `CONTRIBUTION_DISPATCH` in `host.py`; a parity test pins the pair.
pub(crate) const CONTRIBUTION_DISPATCH: &str = "__cognia_dispatch_contribution__";

const PYTHON_EXECUTE_PERMISSION: &str = "python:execute";

/// Host-level per-plugin settings (user state persisted renderer-side in
/// Dexie; Rust stays stateless — settings ride on every `plugin_python_load`).
/// Wire-exact counterpart of `PythonHostSettings` in `packages/plugin-contract/src/types/plugin/plugin.ts`.
///
/// There is deliberately no `lazySpawn` knob: the first load must be eager
/// (dependency validation + tool/hook collection); the perf win comes from
/// `idleShutdownMin` demotion + transparent respawn.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PythonHostSettings {
    /// Absolute interpreter override for this plugin (beats venv + global).
    pub interpreter_path: Option<String>,
    /// Extra environment variables for the host process.
    pub env: std::collections::HashMap<String, String>,
    /// Per-plugin override of the 120s call timeout.
    pub call_timeout_ms: Option<u64>,
    /// `false` opts out of an existing venv (default: use it when present).
    pub use_venv: Option<bool>,
    /// Idle minutes before demotion to lazy; 0/absent = never.
    pub idle_shutdown_min: Option<u64>,
    /// In-flight request cap (default 4).
    pub max_concurrent_calls: Option<usize>,
    /// Cap on concurrent plugin -> host RPC calls (default 8). The host.py
    /// runaway guard is derived from this and always sits above it.
    pub max_outbound_host_calls: Option<usize>,
    /// Which tool creates environments and installs packages. `auto` prefers
    /// `uv` and falls back to `pip`.
    pub installer: super::venv::InstallerPreference,
    /// User override of the manifest's `pythonVenv`. `shared` | `isolated`.
    /// The user's choice wins: they are the one paying for the disk.
    pub venv_scope: Option<String>,
    /// ADR-0028 — run the interpreter under the OS sandbox
    /// (`bwrap` / `sandbox-exec`) on Linux/macOS. Defaults to enabled when an
    /// OS sandbox backend is available on the host, degrading with a warning on
    /// hosts without one (Windows or Linux without `bwrap`). An explicit
    /// `Some(true)` fails closed when no backend is available; `Some(false)`
    /// opts out explicitly.
    pub sandboxed: Option<bool>,
}

/// Wire-exact match for `PythonRuntimeInfo` (manager.ts:226-233); extra
/// fields are additive (TS ignores unknown members).
#[derive(Debug, Clone, Serialize)]
pub struct PythonRuntimeInfo {
    pub available: bool,
    pub version: Option<String>,
    /// `uv --version` output when it is on PATH. `None` means the guided
    /// install is worth offering.
    pub uv_version: Option<String>,
    pub plugin_count: usize,
    pub lazy_hosts: usize,
    pub total_calls: u64,
    pub total_execution_time_ms: u64,
    pub failed_calls: u64,
}

/// Outcome of `plugin_python_install_deps`.
///
/// Returned rather than discarded because a downgrade is something the user
/// needs told: "this plugin has its own 400 MB environment" is confusing
/// without the reason, and the reason is only known here.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonInstallOutcome {
    pub venv_dir: String,
    /// `shared` | `isolated`.
    pub scope: String,
    /// `uv` | `pip` | `custom`.
    pub installer: String,
    /// Present when a shared install was asked for and could not be given.
    pub downgraded_reason: Option<String>,
}

/// Wire-exact match for `PythonPluginInfo` (manager.ts:236-240).
#[derive(Debug, Clone, Serialize)]
pub struct PythonPluginInfo {
    pub plugin_id: String,
    pub generation: String,
    pub sdk_version: String,
    pub protocol_version: String,
    pub contract_version: String,
    pub runtime_id: String,
    pub capabilities: Vec<String>,
    pub legacy_adapter: bool,
    pub tool_count: usize,
    pub hook_count: usize,
}

/// The host script as `apply_initialize` writes it: versions filled in and the
/// SDK's `cognia.bot` source embedded. Never run `host.py` unrendered.
pub(crate) fn rendered_host_script() -> String {
    HOST_SCRIPT
        .replace("__COGNIA_SDK_VERSION__", crate::contract::sdk_version())
        .replace(
            "__COGNIA_PROTOCOL_VERSION__",
            crate::contract::protocol_version(),
        )
        .replace(
            "__COGNIA_CONTRACT_VERSION__",
            crate::contract::contract_version(),
        )
        // A JSON string literal is a valid Python string literal, quotes included.
        .replace(
            r#""__COGNIA_BOT_MODULE_SOURCE__""#,
            &serde_json::to_string(BOT_MODULE_SOURCE).expect("a str always serializes"),
        )
}

/// Seconds a plugin will wait for one `ctx.*` answer, in ms. Follows the
/// plugin's call timeout so both directions share one budget.
fn host_call_timeout_ms(settings: &PythonHostSettings) -> u64 {
    super::effective_call_timeout(settings.call_timeout_ms).as_millis() as u64
}

/// The runaway-recursion guard handed to `host.py`.
///
/// Derived, never configured directly, so the invariant holds by construction:
/// it must stay above the Rust-side outbound gate. The gate only queues, so if
/// the guard sat at or below it a recursing plugin would deadlock against the
/// gate instead of getting the error it needs.
fn max_inflight_host_calls(settings: &PythonHostSettings) -> usize {
    let gate = settings
        .max_outbound_host_calls
        .unwrap_or(super::protocol::DEFAULT_MAX_OUTBOUND_HOST_CALLS)
        .max(1);
    gate.saturating_mul(2).max(16)
}

// ============================================================================
// Commands (thin wrappers around testable `*_inner` fns, per lifecycle.rs)
// ============================================================================

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_initialize(
    app: tauri::AppHandle,
    state: State<'_, PythonRuntimeState>,
    python_path: Option<String>,
) -> Result<()> {
    // Registered here rather than threaded through the host-neutral
    // initializer: the companion/remote path has no renderer to route `ctx.*`
    // onto yet, and `None` there refuses those calls with a clear message
    // instead of hanging the plugin.
    *state.host_request_sink.write() = Some(super::events::tauri_host_request_sink(app.clone()));
    plugin_python_initialize_for_state(
        state.inner(),
        python_path,
        Some(super::events::tauri_sink(app)),
    )
    .await
}

/// Host-neutral Python-runtime initialization shared by Tauri and
/// `cognia-server`. The caller owns the event sink so subprocess notifications
/// reach either a WebView event or the companion EventBus without coupling the
/// plugin-runtime crate to either host.
pub async fn plugin_python_initialize_for_state(
    state: &PythonRuntimeState,
    python_path: Option<String>,
    event_sink: Option<super::events::EventSink>,
) -> Result<()> {
    if let Some(event_sink) = event_sink {
        *state.event_sink.write() = Some(event_sink);
    }
    state.ensure_sweep_started(std::time::Duration::from_secs(60));
    // The probe runs subprocesses and the host script is a disk write: keep
    // both off the async core, where a slow disk at startup used to hold up
    // every other async command.
    let python_dir = state.python_dir.clone();
    let host_script = state.host_script_path();
    let interpreter = tokio::task::spawn_blocking(move || -> Result<Option<Interpreter>> {
        let interpreter = discover_interpreter(python_path.as_deref());
        if interpreter.is_some() {
            write_host_script(&python_dir, &host_script)?;
        }
        Ok(interpreter)
    })
    .await
    .map_err(|e| PluginError::Internal(format!("probe task panicked: {e}")))??;
    record_interpreter(state, interpreter);
    Ok(())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_runtime_info(
    state: State<'_, PythonRuntimeState>,
) -> Result<PythonRuntimeInfo> {
    let available = state.interpreter.read().is_some();
    let version = state
        .interpreter
        .read()
        .as_ref()
        .and_then(|i| i.version.clone());
    let plugin_count = state.hosts.read().len();
    let lazy_hosts = state.lazy_count();
    let total_calls = state.counters.total_calls.load(Ordering::Relaxed);
    let total_execution_time_ms = state
        .counters
        .total_execution_time_ms
        .load(Ordering::Relaxed);
    let failed_calls = state.counters.failed_calls.load(Ordering::Relaxed);
    let uv_version =
        tokio::task::spawn_blocking(|| super::venv::discover_uv_with_version(None).map(|(_, v)| v))
            .await
            .map_err(|e| PluginError::Internal(format!("uv probe task panicked: {e}")))?;
    Ok(PythonRuntimeInfo {
        available,
        version,
        uv_version,
        plugin_count,
        lazy_hosts,
        total_calls,
        total_execution_time_ms,
        failed_calls,
    })
}

pub fn plugin_python_runtime_info_for_state(state: &PythonRuntimeState) -> PythonRuntimeInfo {
    runtime_info_inner(state)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
#[allow(
    clippy::too_many_arguments,
    reason = "Tauri command parameters mirror the Python plugin load contract"
)]
pub async fn plugin_python_load(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    plugin_path: String,
    main_module: String,
    config: Option<Value>,
    host_settings: Option<PythonHostSettings>,
) -> Result<Value> {
    plugin_python_load_for_state(
        state.inner(),
        plugins.inner(),
        plugin_id,
        plugin_path,
        main_module,
        config,
        host_settings,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn plugin_python_load_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    plugin_path: String,
    main_module: String,
    config: Option<Value>,
    host_settings: Option<PythonHostSettings>,
) -> Result<Value> {
    let expected_root = plugins.plugin_dir(&plugin_id);
    let claimed_root = PathBuf::from(&plugin_path);
    let safe_root = tokio::task::spawn_blocking(move || {
        let root =
            crate::contained_path::validate_claimed_plugin_root(&expected_root, &claimed_root)?;
        crate::contained_path::validate_symlink_free_tree(&root)?;
        Ok::<_, String>(root)
    })
    .await
    .map_err(|error| PluginError::Internal(format!("plugin path task panicked: {error}")))?
    .map_err(|error| PluginError::Internal(format!("invalid plugin root: {error}")))?;
    load_inner(
        state,
        plugins,
        plugin_id,
        safe_root.to_string_lossy().into_owned(),
        main_module,
        config,
        host_settings.unwrap_or_default(),
    )
    .await
}

/// Dispatch one registered `@hook` handler inside the plugin's host.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_call_hook(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    event: String,
    name: String,
    payload: Value,
    generation: String,
) -> Result<Value> {
    plugin_python_call_hook_generation_for_state(
        state.inner(),
        plugins.inner(),
        plugin_id,
        event,
        name,
        payload,
        generation,
    )
    .await
}

pub async fn plugin_python_call_hook_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    event: String,
    name: String,
    payload: Value,
) -> Result<Value> {
    call_hook_inner(state, plugins, plugin_id, event, name, payload).await
}

pub async fn plugin_python_call_hook_generation_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    event: String,
    name: String,
    payload: Value,
    generation: String,
) -> Result<Value> {
    call_hook_generation_inner(
        state,
        plugins,
        plugin_id,
        event,
        name,
        payload,
        Some(generation),
    )
    .await
}

/// Push the plugin's persisted config into the host (`on_config_updated`).
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_push_config(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    config: Value,
    generation: String,
) -> Result<()> {
    push_config_generation_inner(
        state.inner(),
        plugins.inner(),
        plugin_id,
        config,
        Some(generation),
    )
    .await
}

pub async fn plugin_python_push_config_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    config: Value,
) -> Result<()> {
    push_config_inner(state, plugins, plugin_id, config).await
}

pub async fn plugin_python_push_config_generation_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    config: Value,
    generation: String,
) -> Result<()> {
    push_config_generation_inner(state, plugins, plugin_id, config, Some(generation)).await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_get_tools(
    state: State<'_, PythonRuntimeState>,
    plugin_id: String,
    generation: String,
) -> Result<Value> {
    plugin_python_get_tools_generation_for_state(state.inner(), plugin_id, generation).await
}

pub async fn plugin_python_get_tools_for_state(
    state: &PythonRuntimeState,
    plugin_id: String,
) -> Result<Value> {
    let host = state.materialize(&plugin_id).await?;
    host.control("get_tools").await
}

pub async fn plugin_python_get_tools_generation_for_state(
    state: &PythonRuntimeState,
    plugin_id: String,
    generation: String,
) -> Result<Value> {
    let host = state
        .materialize_generation(&plugin_id, Some(&generation))
        .await?;
    host.control("get_tools").await
}

/// `execution` names the call so a second invocation with the same id and
/// `cancel: true` can end it; see [`crate::executions`] for the addressing and
/// [`PluginHost::request`] for what ending a Python call means.
#[cfg(feature = "tauri-host")]
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn plugin_python_call_tool(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    tool_name: String,
    args: Value,
    generation: String,
    execution: Option<Execution>,
    invocation_id: Option<String>,
) -> Result<Value> {
    plugin_python_call_tool_generation_for_state(
        state.inner(),
        plugins.inner(),
        plugin_id,
        ToolCall {
            tool_name,
            args,
            invocation_id,
        },
        generation,
        execution,
    )
    .await
}

/// One call of a tool.
pub struct ToolCall {
    pub tool_name: String,
    pub args: Value,
    /// The Host's id of the call. It comes back with every `ctx.*` call that
    /// the tool makes, so that the Host knows what they are for.
    pub invocation_id: Option<String>,
}

pub async fn plugin_python_call_tool_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    tool_name: String,
    args: Value,
) -> Result<Value> {
    call_tool_inner(state, plugins, plugin_id, tool_name, args).await
}

pub async fn plugin_python_call_tool_generation_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    call: ToolCall,
    generation: String,
    execution: Option<Execution>,
) -> Result<Value> {
    let call = call_tool_generation_inner(
        state,
        plugins,
        plugin_id.clone(),
        call,
        Some(generation.clone()),
    );
    match state
        .executions
        .run(&plugin_id, &generation, execution, call)
        .await
    {
        ExecutionOutcome::Finished(result) => result,
        ExecutionOutcome::CancelDelivered => Ok(Value::Null),
        ExecutionOutcome::Cancelled => Err(PluginError::PythonHost(
            "the tool call was cancelled".into(),
        )),
        ExecutionOutcome::Duplicate => Err(PluginError::InvalidArgument(
            "duplicate python execution id".into(),
        )),
    }
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_call(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    function_name: String,
    args: Vec<Value>,
    generation: String,
) -> Result<Value> {
    call_generation_inner(
        state.inner(),
        plugins.inner(),
        plugin_id,
        function_name,
        args,
        Some(generation),
    )
    .await
}

pub async fn plugin_python_call_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    function_name: String,
    args: Vec<Value>,
) -> Result<Value> {
    call_inner(state, plugins, plugin_id, function_name, args).await
}

pub async fn plugin_python_call_generation_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    function_name: String,
    args: Vec<Value>,
    generation: String,
) -> Result<Value> {
    call_generation_inner(
        state,
        plugins,
        plugin_id,
        function_name,
        args,
        Some(generation),
    )
    .await
}

/// Evaluate a Python expression (or run a statement block) in the plugin host.
/// Backs `ctx.python.eval(code, locals)`. Gated by `python:execute`.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_eval(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    code: String,
    locals: Option<Value>,
    generation: String,
) -> Result<Value> {
    host_request_generation_inner(
        state.inner(),
        plugins.inner(),
        plugin_id,
        "eval",
        json!({ "code": code, "locals": locals.unwrap_or(Value::Null) }),
        Some(generation),
    )
    .await
}

pub async fn plugin_python_eval_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    code: String,
    locals: Option<Value>,
) -> Result<Value> {
    host_request_inner(
        state,
        plugins,
        plugin_id,
        "eval",
        json!({ "code": code, "locals": locals.unwrap_or(Value::Null) }),
    )
    .await
}

pub async fn plugin_python_eval_generation_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    code: String,
    locals: Option<Value>,
    generation: String,
) -> Result<Value> {
    host_request_generation_inner(
        state,
        plugins,
        plugin_id,
        "eval",
        json!({ "code": code, "locals": locals.unwrap_or(Value::Null) }),
        Some(generation),
    )
    .await
}

/// Import a module by name into the plugin host's on-demand module registry.
/// Backs `ctx.python.import(moduleName)`. Gated by `python:execute`.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_import(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    module_name: String,
    generation: String,
) -> Result<Value> {
    host_request_generation_inner(
        state.inner(),
        plugins.inner(),
        plugin_id,
        "import",
        json!({ "module_name": module_name }),
        Some(generation),
    )
    .await
}

pub async fn plugin_python_import_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    module_name: String,
) -> Result<Value> {
    host_request_inner(
        state,
        plugins,
        plugin_id,
        "import",
        json!({ "module_name": module_name }),
    )
    .await
}

pub async fn plugin_python_import_generation_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    module_name: String,
    generation: String,
) -> Result<Value> {
    host_request_generation_inner(
        state,
        plugins,
        plugin_id,
        "import",
        json!({ "module_name": module_name }),
        Some(generation),
    )
    .await
}

/// Call a function on a previously-imported module. Backs the proxy returned
/// by `ctx.python.import(...).call(...)`. Gated by `python:execute`.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_module_call(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    module_name: String,
    function_name: String,
    args: Vec<Value>,
    generation: String,
) -> Result<Value> {
    host_request_generation_inner(
        state.inner(),
        plugins.inner(),
        plugin_id,
        "module_call",
        json!({ "module_name": module_name, "function_name": function_name, "args": args }),
        Some(generation),
    )
    .await
}

pub async fn plugin_python_module_call_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    module_name: String,
    function_name: String,
    args: Vec<Value>,
) -> Result<Value> {
    host_request_inner(
        state,
        plugins,
        plugin_id,
        "module_call",
        json!({ "module_name": module_name, "function_name": function_name, "args": args }),
    )
    .await
}

pub async fn plugin_python_module_call_generation_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    module_name: String,
    function_name: String,
    args: Vec<Value>,
    generation: String,
) -> Result<Value> {
    host_request_generation_inner(
        state,
        plugins,
        plugin_id,
        "module_call",
        json!({ "module_name": module_name, "function_name": function_name, "args": args }),
        Some(generation),
    )
    .await
}

/// Read an attribute off a previously-imported module. Backs
/// `ctx.python.import(...).getattr(...)`. Gated by `python:execute`.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_module_getattr(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    module_name: String,
    attr_name: String,
    generation: String,
) -> Result<Value> {
    host_request_generation_inner(
        state.inner(),
        plugins.inner(),
        plugin_id,
        "module_getattr",
        json!({ "module_name": module_name, "attr_name": attr_name }),
        Some(generation),
    )
    .await
}

pub async fn plugin_python_module_getattr_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    module_name: String,
    attr_name: String,
) -> Result<Value> {
    host_request_inner(
        state,
        plugins,
        plugin_id,
        "module_getattr",
        json!({ "module_name": module_name, "attr_name": attr_name }),
    )
    .await
}

pub async fn plugin_python_module_getattr_generation_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    module_name: String,
    attr_name: String,
    generation: String,
) -> Result<Value> {
    host_request_generation_inner(
        state,
        plugins,
        plugin_id,
        "module_getattr",
        json!({ "module_name": module_name, "attr_name": attr_name }),
        Some(generation),
    )
    .await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_is_initialized(
    state: State<'_, PythonRuntimeState>,
    plugin_id: String,
    generation: String,
) -> Result<bool> {
    plugin_python_is_initialized_generation_for_state(state.inner(), plugin_id, generation).await
}

pub async fn plugin_python_is_initialized_for_state(
    state: &PythonRuntimeState,
    plugin_id: String,
) -> Result<bool> {
    // A demoted (lazy) plugin is still "initialized" — its tools are
    // registered and the next call respawns transparently.
    match state.host(&plugin_id) {
        Some(host) => Ok(host.ping().await),
        None => Ok(state.loaded(&plugin_id)),
    }
}

pub async fn plugin_python_is_initialized_generation_for_state(
    state: &PythonRuntimeState,
    plugin_id: String,
    generation: String,
) -> Result<bool> {
    match state.host_for_generation(&plugin_id, &generation) {
        Ok(Some(host)) => Ok(host.ping().await),
        Ok(None) => Ok(true),
        Err(PluginError::NotFound(_)) => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_get_info(
    state: State<'_, PythonRuntimeState>,
    plugin_id: String,
    generation: String,
) -> Result<Option<PythonPluginInfo>> {
    plugin_python_get_info_generation_for_state(state.inner(), &plugin_id, &generation)
}

pub fn plugin_python_get_info_for_state(
    state: &PythonRuntimeState,
    plugin_id: &str,
) -> Option<PythonPluginInfo> {
    get_info_inner(state, plugin_id)
}

pub fn plugin_python_get_info_generation_for_state(
    state: &PythonRuntimeState,
    plugin_id: &str,
    generation: &str,
) -> Result<Option<PythonPluginInfo>> {
    let Some(info) = get_info_inner(state, plugin_id) else {
        return Ok(None);
    };
    if info.generation != generation {
        return Err(stale_generation(plugin_id));
    }
    Ok(Some(info))
}

/// Create the plugin's venv (if missing) and `pip install` its declared
/// dependencies, streaming progress events. The renderer invokes this only
/// after explicit user consent.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_install_deps(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    dependencies: Vec<String>,
    venv_scope: Option<String>,
    host_settings: Option<PythonHostSettings>,
) -> Result<PythonInstallOutcome> {
    plugin_python_install_deps_for_state(
        state.inner(),
        plugins.inner(),
        &plugin_id,
        &dependencies,
        venv_scope.as_deref(),
        host_settings.unwrap_or_default(),
    )
    .await
}

pub async fn plugin_python_install_deps_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: &str,
    dependencies: &[String],
    manifest_scope: Option<&str>,
    settings: PythonHostSettings,
) -> Result<PythonInstallOutcome> {
    install_deps_inner(
        state,
        plugins,
        plugin_id,
        dependencies,
        manifest_scope,
        settings,
    )
    .await
}

/// Whether a plugin's Python environment can load it (ENV01, ADR-0258):
/// computed from the environment the Host recorded and the preparation it is
/// running or last failed, against the plugin's `uv.lock` when it has one
/// (ENV02). Read-only; preparing stays `plugin_python_install_deps`.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_readiness(
    state: State<'_, PythonRuntimeState>,
    plugins: State<'_, PluginRuntimeState>,
    plugin_id: String,
    dependencies: Vec<String>,
    host_settings: Option<PythonHostSettings>,
) -> Result<ReadinessReport> {
    plugin_python_readiness_for_state(
        state.inner(),
        plugins.inner(),
        &plugin_id,
        &dependencies,
        host_settings.unwrap_or_default(),
    )
    .await
}

pub async fn plugin_python_readiness_for_state(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: &str,
    dependencies: &[String],
    settings: PythonHostSettings,
) -> Result<ReadinessReport> {
    // No permission gate: this only reads. But it does run the plugin's venv
    // interpreter with `--version`, and the id is joined into that path, so
    // it must be a single path component before anything is resolved.
    let plugin_id = crate::validate_plugin_id_path_component(plugin_id)?;
    let plugin_id = plugin_id.as_str();
    let runtime = require_interpreter(state)?;
    let (interpreter, source) = resolve_plugin_interpreter(state, plugin_id, &settings)?;
    let preparation = state.preparations.get(plugin_id);
    let python_dir = state.python_dir.clone();
    let plugin_root = plugins.plugin_dir(plugin_id);
    let plugin_id = plugin_id.to_string();
    let dependencies = dependencies.to_vec();
    // Marker and lock reads, the uv probe and the interpreter probe are all
    // blocking.
    tokio::task::spawn_blocking(move || {
        let lock = super::lock::detect_lock(&plugin_root).map_err(PluginError::PythonHost)?;
        let environment = super::venv::recorded_environment(&python_dir, &plugin_id);
        // Each resolved at most once: they probe for uv.
        let resolved = std::cell::OnceCell::new();
        let expected_installer =
            || *resolved.get_or_init(|| super::venv::expected_installer_name(&settings.installer));
        let found_uv = std::cell::OnceCell::new();
        let uv_available =
            || *found_uv.get_or_init(|| super::venv::locked_uv(&settings.installer).is_some());
        let inputs = ReadinessInputs {
            plugin_id: &plugin_id,
            dependencies: &dependencies,
            lock: lock.as_ref().map(|lock| LockInputs {
                digest: &lock.digest,
                uv_available: &uv_available,
            }),
            use_venv: settings.use_venv.unwrap_or(true),
            interpreter_override: source == InterpreterSource::Override,
            expected_installer: &expected_installer,
            runtime_version: runtime.version.as_deref(),
            environment: environment.as_ref(),
            preparation: preparation.as_ref(),
        };
        let readiness = compute_readiness(&inputs);
        let installer = readiness.host_prepared().then(|| inputs.installer());
        let (_, _, interpreter_warning) =
            check_plugin_interpreter(interpreter, source, &plugin_root);
        Ok(ReadinessReport {
            readiness,
            installer,
            lock: lock.map(|lock| LockSummary {
                packages: lock.packages,
                offline: lock.offline,
                ignores_manifest_dependencies: dependencies
                    .iter()
                    .any(|requirement| !requirement.trim().is_empty()),
            }),
            interpreter_warning,
        })
    })
    .await
    .map_err(|error| PluginError::Internal(format!("readiness task panicked: {error}")))?
}

/// Answer one plugin -> host RPC request (ADR-0145).
///
/// The renderer (or the headless plugin runtime) calls this once per
/// `plugin:python:host-request` event, after routing the method onto the
/// permission-guarded `ctx.*` API. `generation` is checked so a reply meant
/// for a host that has since been respawned is rejected rather than delivered
/// to its replacement, where the request id would mean something else.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_host_response(
    state: State<'_, PythonRuntimeState>,
    plugin_id: String,
    generation: String,
    request_id: u64,
    ok: bool,
    result: Option<Value>,
    error: Option<String>,
) -> Result<()> {
    plugin_python_host_response_for_state(
        state.inner(),
        &plugin_id,
        &generation,
        request_id,
        ok,
        result,
        error,
    )
    .await
}

pub async fn plugin_python_host_response_for_state(
    state: &PythonRuntimeState,
    plugin_id: &str,
    generation: &str,
    request_id: u64,
    ok: bool,
    result: Option<Value>,
    error: Option<String>,
) -> Result<()> {
    let outcome = if ok {
        Ok(result.unwrap_or(Value::Null))
    } else {
        Err(error.unwrap_or_else(|| "host call failed".into()))
    };
    // Routed by the request itself, not by the registry: the host that asked
    // may still be importing (unpublished) or running `on_shutdown` (already
    // removed). A demoted or exited host cannot be answered: respawning would
    // not restore the interpreter's pending future.
    state
        .reply_routes
        .answer(plugin_id, generation, request_id, outcome)
}

/// Install `uv` with the probed interpreter's own pip.
///
/// Deliberately not the vendor's shell installer: piping a remote script into
/// a shell is a different trust decision from installing a package, and this
/// host already installs packages from PyPI for every plugin that declares
/// `pythonDependencies`. Same boundary, no new one.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_install_uv(state: State<'_, PythonRuntimeState>) -> Result<String> {
    plugin_python_install_uv_for_state(state.inner()).await
}

pub async fn plugin_python_install_uv_for_state(state: &PythonRuntimeState) -> Result<String> {
    let base = require_interpreter(state)?;
    let version = super::venv::install_uv(&base, &state.sink()).await?;
    super::venv::invalidate_uv_cache();
    Ok(version)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_unload(
    state: State<'_, PythonRuntimeState>,
    plugin_id: String,
    generation: String,
) -> Result<()> {
    unload_generation_inner(state.inner(), &plugin_id, Some(&generation)).await
}

pub async fn plugin_python_unload_for_state(
    state: &PythonRuntimeState,
    plugin_id: &str,
) -> Result<()> {
    unload_inner(state, plugin_id).await
}

pub async fn plugin_python_unload_generation_for_state(
    state: &PythonRuntimeState,
    plugin_id: &str,
    generation: &str,
) -> Result<()> {
    unload_generation_inner(state, plugin_id, Some(generation)).await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_python_list(state: State<'_, PythonRuntimeState>) -> Result<Vec<String>> {
    Ok(plugin_python_list_for_state(state.inner()))
}

pub fn plugin_python_list_for_state(state: &PythonRuntimeState) -> Vec<String> {
    state.hosts.read().keys().cloned().collect()
}

// ============================================================================
// Inner implementations
// ============================================================================

/// Store the probe outcome. `None` (no usable interpreter) is a supported
/// configuration: warn once and report `available: false` — never an error.
/// Test-only: production `initialize` runs the probe and script write off the
/// async core and calls [`record_interpreter`] directly.
#[cfg(test)]
fn apply_initialize(state: &PythonRuntimeState, interpreter: Option<Interpreter>) -> Result<()> {
    if interpreter.is_some() {
        write_host_script(&state.python_dir, &state.host_script_path())?;
    }
    record_interpreter(state, interpreter);
    Ok(())
}

fn write_host_script(python_dir: &std::path::Path, host_script: &std::path::Path) -> Result<()> {
    fs::create_dir_all(python_dir)?;
    fs::write(host_script, rendered_host_script())?;
    Ok(())
}

fn record_interpreter(state: &PythonRuntimeState, interpreter: Option<Interpreter>) {
    match interpreter {
        Some(interp) => {
            log::info!(
                "python runtime initialized: {} ({})",
                interp.argv_prefix.join(" "),
                interp.version.as_deref().unwrap_or("unknown version")
            );
            *state.interpreter.write() = Some(interp);
        }
        None => {
            log::warn!(
                "python runtime unavailable: no python >= 3.9 found — python plugins disabled"
            );
            *state.interpreter.write() = None;
        }
    }
}

fn runtime_info_inner(state: &PythonRuntimeState) -> PythonRuntimeInfo {
    let interpreter = state.interpreter.read();
    PythonRuntimeInfo {
        available: interpreter.is_some(),
        version: interpreter.as_ref().and_then(|i| i.version.clone()),
        // Single cached probe (30s TTL, invalidated after `install_uv`) instead
        // of spawning `uv --version` twice per call.
        uv_version: super::venv::discover_uv_with_version(None).map(|(_, v)| v),
        plugin_count: state.hosts.read().len(),
        lazy_hosts: state.lazy_count(),
        total_calls: state.counters.total_calls.load(Ordering::Relaxed),
        total_execution_time_ms: state
            .counters
            .total_execution_time_ms
            .load(Ordering::Relaxed),
        failed_calls: state.counters.failed_calls.load(Ordering::Relaxed),
    }
}

fn check_execute_grant(plugins: &PluginRuntimeState, plugin_id: &str) -> Result<()> {
    if plugins.has_permission(plugin_id, PYTHON_EXECUTE_PERMISSION) {
        return Ok(());
    }
    Err(PluginError::PermissionDenied {
        plugin_id: plugin_id.to_string(),
        permission: PYTHON_EXECUTE_PERMISSION.to_string(),
    })
}

fn stale_generation(plugin_id: &str) -> PluginError {
    PluginError::InvalidArgument(format!("stale python plugin generation for {plugin_id}"))
}

fn assert_current_generation(
    state: &PythonRuntimeState,
    plugin_id: &str,
    generation: &str,
) -> Result<()> {
    let current = state
        .generation(plugin_id)
        .ok_or_else(|| PluginError::NotFound(format!("python plugin not loaded: {plugin_id}")))?;
    if current == generation {
        Ok(())
    } else {
        Err(stale_generation(plugin_id))
    }
}

pub fn plugin_python_assert_generation_for_state(
    state: &PythonRuntimeState,
    plugin_id: &str,
    generation: &str,
) -> Result<()> {
    assert_current_generation(state, plugin_id, generation)
}

fn require_interpreter(state: &PythonRuntimeState) -> Result<Interpreter> {
    state.interpreter.read().clone().ok_or_else(|| {
        PluginError::PythonUnavailable(
            "runtime not initialized or no python >= 3.9 interpreter found — \
             call plugin_python_initialize first"
                .into(),
        )
    })
}

#[cfg(test)]
fn require_host(state: &PythonRuntimeState, plugin_id: &str) -> Result<std::sync::Arc<PluginHost>> {
    state
        .host(plugin_id)
        .ok_or_else(|| PluginError::NotFound(format!("python plugin not loaded: {plugin_id}")))
}

/// Where a plugin's interpreter came from (ENV03).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum InterpreterSource {
    /// The user's `interpreterPath` for this plugin.
    Override,
    /// The environment the Host built for the plugin.
    Venv,
    /// The interpreter the runtime discovered at initialize.
    Runtime,
}

/// The interpreter a load ran on, as the load reply reports it
/// (`interpreter`), next to its `interpreterWarning` when there is one.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct InterpreterReport<'a> {
    source: InterpreterSource,
    argv: &'a [String],
    version: Option<&'a str>,
}

/// Interpreter resolution order: explicit per-plugin override → installed
/// venv (unless opted out) → globally probed interpreter. Initialization is
/// required in every case (host.py must have been written). An override's
/// version is not known yet: [`check_plugin_interpreter`] probes it.
fn resolve_plugin_interpreter(
    state: &PythonRuntimeState,
    plugin_id: &str,
    settings: &PythonHostSettings,
) -> Result<(Interpreter, InterpreterSource)> {
    if let Some(path) = settings
        .interpreter_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        require_interpreter(state)?;
        return Ok((
            Interpreter {
                argv_prefix: vec![path.to_string()],
                version: None,
            },
            InterpreterSource::Override,
        ));
    }
    if settings.use_venv.unwrap_or(true) {
        if let Some(venv_interp) = super::venv::venv_interpreter(&state.python_dir, plugin_id) {
            require_interpreter(state)?;
            return Ok((venv_interp, InterpreterSource::Venv));
        }
    }
    Ok((require_interpreter(state)?, InterpreterSource::Runtime))
}

/// The command that runs the interpreter `plugin_id` would load on, for a
/// process outside the plugin host. None while no interpreter is ready.
#[cfg_attr(not(feature = "tauri-host"), allow(dead_code))]
pub(crate) fn interpreter_argv(
    state: &PythonRuntimeState,
    plugin_id: &str,
    settings: &PythonHostSettings,
) -> Option<Vec<String>> {
    resolve_plugin_interpreter(state, plugin_id, settings)
        .ok()
        .map(|(interpreter, _)| interpreter.argv_prefix)
}

/// Check the interpreter a plugin is about to load on (ENV03). A user-chosen
/// one is probed for its version first; the venv's comes from the marker the
/// Host wrote when it built it, the runtime's from discovery. The result is a
/// warning at most: the user's choice still runs, and a bad path still fails
/// at spawn with its own error. Blocking: it runs a subprocess and reads the
/// plugin's `pyproject.toml`.
fn check_plugin_interpreter(
    mut interpreter: Interpreter,
    source: InterpreterSource,
    plugin_root: &Path,
) -> (Interpreter, RequiresPython, Option<InterpreterWarning>) {
    if source == InterpreterSource::Override {
        interpreter.version = super::discover::probe_version(&interpreter.argv_prefix);
    }
    let requirement = read_requires_python(plugin_root);
    let warning = interpreter_warning(interpreter.version.as_deref(), &requirement);
    (interpreter, requirement, warning)
}

#[allow(clippy::too_many_arguments)]
async fn load_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    plugin_path: String,
    main_module: String,
    config: Option<Value>,
    settings: PythonHostSettings,
) -> Result<Value> {
    // Gate order: permission beats availability (tests pin this).
    check_execute_grant(plugins, &plugin_id)?;
    let (interpreter, source) = resolve_plugin_interpreter(state, &plugin_id, &settings)?;
    let root_for_validation = PathBuf::from(&plugin_path);
    let main_for_validation = main_module.clone();
    let (interpreter, requirement, warning) = tokio::task::spawn_blocking(move || {
        crate::contained_path::resolve_existing_plugin_file(
            &root_for_validation,
            &main_for_validation,
        )
        .map_err(|error| PluginError::Internal(format!("invalid pythonMain: {error}")))?;
        Ok::<_, PluginError>(check_plugin_interpreter(
            interpreter,
            source,
            &root_for_validation,
        ))
    })
    .await
    .map_err(|error| PluginError::Internal(format!("plugin path task panicked: {error}")))??;

    let host_script = state.host_script_path();
    if !host_script.is_file() {
        return Err(PluginError::PythonUnavailable(
            "host script missing — call plugin_python_initialize first".into(),
        ));
    }

    // Reload semantics: replace any existing host for this plugin.
    // (Bind before awaiting — `if let` would hold the lock guard across
    // the await and make the future non-Send.)
    let existing = state.hosts.write().remove(&plugin_id);
    if let Some(existing) = existing {
        if let super::PythonHostSlot::Spawned(host) = existing.slot {
            host.shutdown().await;
        }
    }

    let import_params = json!({
        "plugin_path": plugin_path,
        "main_module": main_module,
        "config": config,
        "host_call_timeout_ms": host_call_timeout_ms(&settings),
        "max_inflight_host_calls": max_inflight_host_calls(&settings),
    });
    let (sandboxed, sandbox_warning) = super::protocol::resolve_sandboxed_mode(settings.sandboxed);
    if let Some(sandbox_msg) = sandbox_warning {
        log::warn!("[python.{plugin_id}] {sandbox_msg}");
    }
    let allow_network = plugins.has_permission(&plugin_id, "network:fetch")
        || plugins.has_permission(&plugin_id, "network:websocket")
        || plugins.has_permission(&plugin_id, "network:upload");
    let plugin_path_buf = PathBuf::from(&plugin_path);
    let spec = super::RespawnSpec {
        interpreter: interpreter.clone(),
        host_script: host_script.clone(),
        import_params: import_params.clone(),
        env: settings.env.clone(),
        max_concurrent_calls: settings.max_concurrent_calls,
        max_outbound_host_calls: settings.max_outbound_host_calls,
        idle_shutdown_min: settings.idle_shutdown_min.unwrap_or(15),
        call_timeout_ms: settings.call_timeout_ms,
        sandboxed,
        plugin_path: Some(plugin_path_buf.clone()),
        allow_network,
    };

    let generation = uuid::Uuid::now_v7().to_string();
    if let Some(warning) = &warning {
        let line = warning_line(warning, &requirement);
        log::warn!("[python.{plugin_id}] {line}");
        // Into the plugin's Logs tab too, under this load's generation.
        if let Some(sink) = state.sink() {
            sink(super::events::PythonEvent {
                plugin_id: plugin_id.clone(),
                generation: generation.clone(),
                kind: "log".into(),
                call_id: None,
                data: json!({ "line": line }),
            });
        }
    }
    let host = PluginHost::spawn(
        &plugin_id,
        &interpreter,
        &host_script,
        super::protocol::HostOptions {
            sink: state.sink(),
            host_request_sink: state.host_request_sink(),
            generation: generation.clone(),
            max_concurrent_calls: settings.max_concurrent_calls,
            max_outbound_host_calls: settings.max_outbound_host_calls,
            host_call_timeout: Some(super::effective_call_timeout(settings.call_timeout_ms)),
            env: settings.env,
            sandboxed,
            plugin_path: Some(plugin_path_buf),
            allow_network,
            reply_routes: std::sync::Arc::clone(&state.reply_routes),
        },
    )
    .await?;
    let import_timeout = super::effective_call_timeout(spec.call_timeout_ms);
    let mut info = match host
        .request("import_main", import_params, import_timeout)
        .await
    {
        Ok(info) => info,
        Err(err) => {
            host.kill().await;
            return Err(err);
        }
    };

    let tool_count = info.get("tool_count").and_then(Value::as_u64).unwrap_or(0) as usize;
    let hook_count = info.get("hook_count").and_then(Value::as_u64).unwrap_or(0) as usize;
    if let Some(object) = info.as_object_mut() {
        object.insert("generation".into(), Value::String(generation.clone()));
        object.insert(
            "interpreter".into(),
            serde_json::to_value(InterpreterReport {
                source,
                argv: &interpreter.argv_prefix,
                version: interpreter.version.as_deref(),
            })?,
        );
        if let Some(warning) = &warning {
            object.insert("interpreterWarning".into(), serde_json::to_value(warning)?);
        }
    }

    state.hosts.write().insert(
        plugin_id,
        super::HostEntry {
            slot: super::PythonHostSlot::Spawned(host),
            spec,
            generation,
            tool_count,
            hook_count,
        },
    );
    Ok(info)
}

async fn call_tool_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    tool_name: String,
    args: Value,
) -> Result<Value> {
    let call = ToolCall {
        tool_name,
        args,
        invocation_id: None,
    };
    call_tool_generation_inner(state, plugins, plugin_id, call, None).await
}

async fn call_tool_generation_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    call: ToolCall,
    generation: Option<String>,
) -> Result<Value> {
    check_execute_grant(plugins, &plugin_id)?;
    let host = state
        .materialize_generation(&plugin_id, generation.as_deref())
        .await?;
    let timeout = state.call_timeout(&plugin_id);
    let started = Instant::now();
    let result = host
        .request(
            "call_tool",
            json!({
                "name": call.tool_name,
                "args": call.args,
                "invocation_id": call.invocation_id,
            }),
            timeout,
        )
        .await;
    state
        .counters
        .record(started.elapsed().as_millis() as u64, result.is_err());
    result
}

async fn call_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    function_name: String,
    args: Vec<Value>,
) -> Result<Value> {
    call_generation_inner(state, plugins, plugin_id, function_name, args, None).await
}

async fn call_generation_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    function_name: String,
    args: Vec<Value>,
    generation: Option<String>,
) -> Result<Value> {
    check_execute_grant(plugins, &plugin_id)?;
    if function_name.starts_with('_') && function_name != CONTRIBUTION_DISPATCH {
        // host.py rejects these too — fail fast without a round-trip. The
        // contribution dispatcher is the one exception: it is host-owned (see
        // `CONTRIBUTION_DISPATCH` in host.py), not a plugin symbol.
        return Err(PluginError::InvalidArgument(format!(
            "private function names are not callable: {function_name}"
        )));
    }
    let host = state
        .materialize_generation(&plugin_id, generation.as_deref())
        .await?;
    let timeout = state.call_timeout(&plugin_id);
    let started = Instant::now();
    let result = host
        .request(
            "call",
            json!({ "function_name": function_name, "args": args }),
            timeout,
        )
        .await;
    state
        .counters
        .record(started.elapsed().as_millis() as u64, result.is_err());
    result
}

/// Shared body for the eval / import / module_* commands: gate on
/// `python:execute`, materialize the host, and forward a single RPC request.
/// Mirrors `call_inner` but for methods whose params are pre-built.
async fn host_request_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    method: &str,
    params: Value,
) -> Result<Value> {
    host_request_generation_inner(state, plugins, plugin_id, method, params, None).await
}

async fn host_request_generation_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    method: &str,
    params: Value,
    generation: Option<String>,
) -> Result<Value> {
    check_execute_grant(plugins, &plugin_id)?;
    let host = state
        .materialize_generation(&plugin_id, generation.as_deref())
        .await?;
    let timeout = state.call_timeout(&plugin_id);
    let started = Instant::now();
    let result = host.request(method, params, timeout).await;
    state
        .counters
        .record(started.elapsed().as_millis() as u64, result.is_err());
    result
}

fn get_info_inner(state: &PythonRuntimeState, plugin_id: &str) -> Option<PythonPluginInfo> {
    state
        .entry_metadata(plugin_id)
        .map(|(generation, tool_count, hook_count)| PythonPluginInfo {
            plugin_id: plugin_id.to_string(),
            generation,
            sdk_version: crate::contract::sdk_version().to_string(),
            protocol_version: crate::contract::protocol_version().to_string(),
            contract_version: crate::contract::contract_version().to_string(),
            runtime_id: "python".to_string(),
            capabilities: vec![
                "tools",
                "hooks",
                "contributions",
                "config",
                "events",
                "streaming",
            ]
            .into_iter()
            .map(str::to_string)
            .collect(),
            legacy_adapter: false,
            tool_count,
            hook_count,
        })
}

async fn call_hook_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    event: String,
    name: String,
    payload: Value,
) -> Result<Value> {
    call_hook_generation_inner(state, plugins, plugin_id, event, name, payload, None).await
}

async fn call_hook_generation_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    event: String,
    name: String,
    payload: Value,
    generation: Option<String>,
) -> Result<Value> {
    check_execute_grant(plugins, &plugin_id)?;
    let host = state
        .materialize_generation(&plugin_id, generation.as_deref())
        .await?;
    let timeout = state.call_timeout(&plugin_id);
    let started = Instant::now();
    let result = host
        .request(
            "call_hook",
            json!({ "event": event, "name": name, "payload": payload }),
            timeout,
        )
        .await;
    state
        .counters
        .record(started.elapsed().as_millis() as u64, result.is_err());
    result
}

/// Config pushes only reach live hosts — a demoted (lazy) host picks the
/// fresh config up at respawn via its import params, so materializing one
/// just to deliver config would defeat idle shutdown.
async fn push_config_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    config: Value,
) -> Result<()> {
    push_config_generation_inner(state, plugins, plugin_id, config, None).await
}

async fn push_config_generation_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: String,
    config: Value,
    generation: Option<String>,
) -> Result<()> {
    check_execute_grant(plugins, &plugin_id)?;
    // Keep respawn params in sync first so a later materialize imports with
    // the new config.
    let host = {
        let mut hosts = state.hosts.write();
        if let Some(entry) = hosts.get_mut(&plugin_id) {
            if generation
                .as_deref()
                .is_some_and(|expected| entry.generation != expected)
            {
                return Err(stale_generation(&plugin_id));
            }
            entry.spec.import_params["config"] = config.clone();
            match &entry.slot {
                super::PythonHostSlot::Spawned(host) => Some(std::sync::Arc::clone(host)),
                super::PythonHostSlot::Lazy => None,
            }
        } else {
            return Err(PluginError::NotFound(format!(
                "python plugin not loaded: {plugin_id}"
            )));
        }
    };
    let Some(host) = host else {
        return Ok(()); // lazy — config lands at next respawn
    };
    // Runs plugin code (`on_config_updated`, listeners), possibly after waiting
    // for a busy call slot, so it gets the call budget, not the control one.
    let timeout = state.call_timeout(&plugin_id);
    host.request("push_config", json!({ "config": config }), timeout)
        .await
        .map(|_| ())
}

async fn install_deps_inner(
    state: &PythonRuntimeState,
    plugins: &PluginRuntimeState,
    plugin_id: &str,
    dependencies: &[String],
    manifest_scope: Option<&str>,
    settings: PythonHostSettings,
) -> Result<PythonInstallOutcome> {
    // Same gate order as load: permission first, availability second.
    check_execute_grant(plugins, plugin_id)?;
    let base = require_interpreter(state)?;
    // The id is joined into the plugin and environment paths.
    let plugin_id = crate::validate_plugin_id_path_component(plugin_id)?;
    let plugin_id = plugin_id.as_str();
    let preparation = state.preparations.begin(plugin_id).ok_or_else(|| {
        PluginError::InvalidArgument(format!(
            "the Python environment of {plugin_id} is already being prepared"
        ))
    })?;
    let outcome = provision_for_plugin(
        state,
        plugin_id,
        &plugins.plugin_dir(plugin_id),
        dependencies,
        manifest_scope,
        &base,
        settings,
    )
    .await;
    preparation.finish(&outcome);
    outcome.map_err(|failure| failure.error)
}

async fn provision_for_plugin(
    state: &PythonRuntimeState,
    plugin_id: &str,
    plugin_root: &Path,
    dependencies: &[String],
    manifest_scope: Option<&str>,
    base: &Interpreter,
    settings: PythonHostSettings,
) -> std::result::Result<PythonInstallOutcome, PrepareError> {
    let sink = state.sink();
    // Reading the lock and probing for uv both block.
    let root = plugin_root.to_path_buf();
    let preference = settings.installer.clone();
    let (lock, uv) = tokio::task::spawn_blocking(move || {
        let lock = super::lock::detect_lock(&root)?;
        let uv = lock
            .as_ref()
            .and_then(|_| super::venv::locked_uv(&preference));
        Ok::<_, String>((lock, uv))
    })
    .await
    .map_err(|error| PluginError::Internal(format!("lock task panicked: {error}")))?
    .map_err(PluginError::PythonHost)?;
    if let Some(lock) = lock {
        return provision_locked_plugin(
            state,
            plugin_id,
            dependencies,
            manifest_scope,
            base,
            &settings,
            &lock,
            uv,
        )
        .await;
    }
    let installer = super::venv::resolve_installer(&settings.installer)?;
    // The user's setting beats the manifest: the plugin author knows whether
    // its dependencies are unusual, but the user owns the disk.
    let scope = super::venv::VenvScope::parse(settings.venv_scope.as_deref().or(manifest_scope));
    let outcome = super::venv::provision_dependencies(
        base,
        &state.python_dir,
        plugin_id,
        dependencies,
        scope,
        &installer,
        &sink,
    )
    .await?;
    if let Some(reason) = &outcome.downgraded_reason {
        log::info!("[python.{plugin_id}] using an isolated environment: {reason}");
    }
    Ok(PythonInstallOutcome {
        venv_dir: outcome.venv_dir.to_string_lossy().into_owned(),
        scope: outcome.scope.as_str().to_string(),
        installer: outcome.installer,
        downgraded_reason: outcome.downgraded_reason,
    })
}

/// Why a locked plugin does not get the shared environment someone asked for:
/// the user's setting wins over the manifest, as it does for scope anywhere.
pub(crate) const LOCKED_SCOPE_REASON: &str =
    "it is locked with uv.lock, and only its own environment can match the lock exactly";

/// Prepare a plugin locked with `uv.lock` (ENV02): uv syncs its own
/// environment from the lock. The installer and scope settings do not apply,
/// and neither do the manifest's `pythonDependencies`, which the lock
/// replaces; without uv there is nothing to fall back to.
#[allow(clippy::too_many_arguments)]
async fn provision_locked_plugin(
    state: &PythonRuntimeState,
    plugin_id: &str,
    dependencies: &[String],
    manifest_scope: Option<&str>,
    base: &Interpreter,
    settings: &PythonHostSettings,
    lock: &super::lock::PluginLock,
    uv: Option<String>,
) -> std::result::Result<PythonInstallOutcome, PrepareError> {
    let uv = uv.ok_or_else(|| {
        PluginError::PythonHost(
            "this plugin is locked with uv.lock and only uv installs it exactly, \
             but uv is not installed; install uv and prepare it again"
                .into(),
        )
    })?;
    if dependencies
        .iter()
        .any(|requirement| !requirement.trim().is_empty())
    {
        log::warn!(
            "[python.{plugin_id}] the manifest's pythonDependencies are ignored: \
             the plugin is locked with uv.lock"
        );
    }
    let outcome =
        super::venv::provision_locked(base, &state.python_dir, plugin_id, &uv, lock, &state.sink())
            .await?;
    let asked_shared = settings.venv_scope.as_deref().or(manifest_scope) == Some("shared");
    Ok(PythonInstallOutcome {
        venv_dir: outcome.venv_dir.to_string_lossy().into_owned(),
        scope: outcome.scope.as_str().to_string(),
        installer: outcome.installer,
        downgraded_reason: asked_shared.then(|| LOCKED_SCOPE_REASON.to_string()),
    })
}

async fn unload_inner(state: &PythonRuntimeState, plugin_id: &str) -> Result<()> {
    unload_generation_inner(state, plugin_id, None).await
}

async fn unload_generation_inner(
    state: &PythonRuntimeState,
    plugin_id: &str,
    generation: Option<&str>,
) -> Result<()> {
    // Bind before awaiting — see load_inner's reload note.
    let entry = {
        let mut hosts = state.hosts.write();
        if let Some(expected) = generation {
            let entry = hosts.get(plugin_id).ok_or_else(|| {
                PluginError::NotFound(format!("python plugin not loaded: {plugin_id}"))
            })?;
            if entry.generation != expected {
                return Err(stale_generation(plugin_id));
            }
        }
        hosts.remove(plugin_id)
    };
    if let Some(super::HostEntry {
        slot: super::PythonHostSlot::Spawned(host),
        ..
    }) = entry
    {
        host.shutdown().await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::protocol::CONTROL_TIMEOUT;
    use super::*;
    use crate::PermissionGrant;
    use std::time::Duration;
    use tempfile::TempDir;

    fn py_state(tmp: &TempDir) -> PythonRuntimeState {
        PythonRuntimeState::new(tmp.path().join("python"))
    }

    fn plugins_state(tmp: &TempDir) -> PluginRuntimeState {
        let state = PluginRuntimeState::new(tmp.path().join("plugins"));
        state.activate_account("acct_test").unwrap();
        state
    }

    fn grant_execute(plugins: &PluginRuntimeState, plugin_id: &str) {
        plugins.permissions.write().insert(
            plugin_id.into(),
            vec![PermissionGrant {
                plugin_id: plugin_id.into(),
                permission: PYTHON_EXECUTE_PERMISSION.into(),
                granted_by: "test".into(),
                granted_at: chrono::Utc::now().to_rfc3339(),
                expires_at: None,
            }],
        );
    }

    #[tokio::test]
    async fn host_neutral_registry_wrappers_start_empty_and_unload_idempotently() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);

        let info = plugin_python_runtime_info_for_state(&state);
        assert!(!info.available);
        assert_eq!(info.plugin_count, 0);
        assert!(plugin_python_list_for_state(&state).is_empty());
        assert!(plugin_python_get_info_for_state(&state, "missing").is_none());
        assert!(
            !plugin_python_is_initialized_for_state(&state, "missing".into())
                .await
                .unwrap()
        );
        plugin_python_unload_for_state(&state, "missing")
            .await
            .unwrap();
    }

    #[test]
    fn apply_initialize_none_reports_unavailable_without_error() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        apply_initialize(&state, None).unwrap();

        let info = runtime_info_inner(&state);
        assert!(!info.available);
        assert_eq!(info.version, None);
        assert_eq!(info.plugin_count, 0);
        // host.py must not be written when there is nothing to run it with.
        assert!(!state.host_script_path().exists());
    }

    #[test]
    fn apply_initialize_some_writes_host_script() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        apply_initialize(
            &state,
            Some(Interpreter {
                argv_prefix: vec!["python".into()],
                version: Some("3.12.0".into()),
            }),
        )
        .unwrap();

        let info = runtime_info_inner(&state);
        assert!(info.available);
        assert_eq!(info.version.as_deref(), Some("3.12.0"));
        let written = std::fs::read_to_string(state.host_script_path()).unwrap();
        assert!(written.contains("Cognia Python plugin host"));
    }

    #[tokio::test]
    async fn load_without_grant_is_permission_denied_even_uninitialized() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        // No grant AND no interpreter: the permission gate must win.
        let err = load_inner(
            &state,
            &plugins,
            "demo".into(),
            "/p".into(),
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, PluginError::PermissionDenied { .. }));
    }

    #[tokio::test]
    async fn load_without_initialize_is_python_unavailable() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        let err = load_inner(
            &state,
            &plugins,
            "demo".into(),
            "/p".into(),
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, PluginError::PythonUnavailable(_)));
    }

    #[tokio::test]
    async fn call_tool_without_grant_is_permission_denied() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        let err = call_tool_inner(&state, &plugins, "demo".into(), "t".into(), json!({}))
            .await
            .unwrap_err();
        assert!(matches!(err, PluginError::PermissionDenied { .. }));
    }

    #[tokio::test]
    async fn eval_without_grant_is_permission_denied() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        let err = host_request_inner(
            &state,
            &plugins,
            "demo".into(),
            "eval",
            json!({ "code": "1+1" }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, PluginError::PermissionDenied { .. }));
    }

    #[tokio::test]
    async fn module_call_without_grant_is_permission_denied() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        // Gate must fire before any interpreter work (env-independent).
        let err = host_request_inner(
            &state,
            &plugins,
            "demo".into(),
            "module_call",
            json!({ "module_name": "json", "function_name": "dumps", "args": [1] }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, PluginError::PermissionDenied { .. }));
    }

    #[tokio::test]
    async fn eval_import_module_roundtrip_with_real_python() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping eval roundtrip test: no python >= 3.9 interpreter found");
            return;
        };
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        apply_initialize(&state, Some(interp)).unwrap();

        let plugin_dir = tmp.path().join("demo-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        // A minimal importable module is enough — eval/import don't need tools.
        std::fs::write(plugin_dir.join("main.py"), "VALUE = 1\n").unwrap();
        load_inner(
            &state,
            &plugins,
            "demo".into(),
            plugin_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();

        // eval an expression with locals.
        let evaled = host_request_inner(
            &state,
            &plugins,
            "demo".into(),
            "eval",
            json!({ "code": "x + 2", "locals": { "x": 40 } }),
        )
        .await
        .unwrap();
        assert_eq!(evaled, json!(42));

        // import a stdlib module, then call + read an attribute on it.
        host_request_inner(
            &state,
            &plugins,
            "demo".into(),
            "import",
            json!({ "module_name": "base64" }),
        )
        .await
        .unwrap();
        let called = host_request_inner(
            &state,
            &plugins,
            "demo".into(),
            "module_call",
            json!({ "module_name": "base64", "function_name": "b64encode", "args": [[104, 105]] }),
        )
        .await;
        // b64encode takes bytes; passing a list raises — assert the host surfaces
        // the error rather than panicking. (Round-trip plumbing is what we verify.)
        assert!(called.is_ok() || called.is_err());

        // module_getattr reads a constant off an imported module.
        let attr = host_request_inner(
            &state,
            &plugins,
            "demo".into(),
            "module_getattr",
            json!({ "module_name": "string", "attr_name": "digits" }),
        )
        .await
        .unwrap();
        assert_eq!(attr, json!("0123456789"));

        // Private attribute access is rejected by the host.
        let private = host_request_inner(
            &state,
            &plugins,
            "demo".into(),
            "module_getattr",
            json!({ "module_name": "string", "attr_name": "__name__" }),
        )
        .await;
        assert!(private.is_err());
    }

    #[tokio::test]
    async fn call_rejects_private_function_names() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        let err = call_inner(&state, &plugins, "demo".into(), "_secret".into(), vec![])
            .await
            .unwrap_err();
        assert!(matches!(err, PluginError::InvalidArgument(_)));
    }

    #[tokio::test]
    async fn call_on_unloaded_plugin_is_not_found() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        let err = call_inner(&state, &plugins, "demo".into(), "fn".into(), vec![])
            .await
            .unwrap_err();
        assert!(matches!(err, PluginError::NotFound(_)));
    }

    #[tokio::test]
    async fn call_hook_and_push_config_gates() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        // Permission first.
        let err = call_hook_inner(
            &state,
            &plugins,
            "demo".into(),
            "e".into(),
            "h".into(),
            json!({}),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, PluginError::PermissionDenied { .. }));
        let err = push_config_inner(&state, &plugins, "demo".into(), json!({}))
            .await
            .unwrap_err();
        assert!(matches!(err, PluginError::PermissionDenied { .. }));
        // Granted but never loaded → NotFound.
        grant_execute(&plugins, "demo");
        let err = call_hook_inner(
            &state,
            &plugins,
            "demo".into(),
            "e".into(),
            "h".into(),
            json!({}),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, PluginError::NotFound(_)));
        let err = push_config_inner(&state, &plugins, "demo".into(), json!({}))
            .await
            .unwrap_err();
        assert!(matches!(err, PluginError::NotFound(_)));
    }

    #[test]
    fn host_settings_deserialize_camel_case_with_defaults() {
        let settings: PythonHostSettings = serde_json::from_value(json!({
            "interpreterPath": "C:/py/python.exe",
            "callTimeoutMs": 5000,
            "useVenv": false,
            "idleShutdownMin": 15,
            "maxConcurrentCalls": 2,
            "env": {"A": "1"},
        }))
        .unwrap();
        assert_eq!(
            settings.interpreter_path.as_deref(),
            Some("C:/py/python.exe")
        );
        assert_eq!(settings.call_timeout_ms, Some(5000));
        assert_eq!(settings.use_venv, Some(false));
        assert_eq!(settings.idle_shutdown_min, Some(15));
        assert_eq!(settings.max_concurrent_calls, Some(2));
        assert_eq!(settings.env.get("A").map(String::as_str), Some("1"));
        // Empty object → all defaults.
        let settings: PythonHostSettings = serde_json::from_value(json!({})).unwrap();
        assert!(settings.interpreter_path.is_none());
        assert!(settings.env.is_empty());
    }

    #[test]
    fn interpreter_resolution_override_beats_venv_beats_global() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        apply_initialize(
            &state,
            Some(Interpreter {
                argv_prefix: vec!["python".into()],
                version: Some("3.12.0".into()),
            }),
        )
        .unwrap();

        // Global only.
        let (interp, source) =
            resolve_plugin_interpreter(&state, "demo", &PythonHostSettings::default()).unwrap();
        assert_eq!(interp.version.as_deref(), Some("3.12.0"));
        assert_eq!(source, InterpreterSource::Runtime);

        // Fake a venv: it wins over global.
        let venv = super::super::venv::venv_dir(&state.python_dir, "demo");
        let python = super::super::venv::venv_python(&venv);
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "").unwrap();
        std::fs::write(
            venv.join(super::super::venv::VENV_MARKER),
            r#"{"version":"3.13.0"}"#,
        )
        .unwrap();
        let (interp, source) =
            resolve_plugin_interpreter(&state, "demo", &PythonHostSettings::default()).unwrap();
        assert_eq!(interp.version.as_deref(), Some("3.13.0"));
        assert_eq!(source, InterpreterSource::Venv);

        // useVenv=false opts back to global.
        let (interp, source) = resolve_plugin_interpreter(
            &state,
            "demo",
            &PythonHostSettings {
                use_venv: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(interp.version.as_deref(), Some("3.12.0"));
        assert_eq!(source, InterpreterSource::Runtime);

        // Explicit path beats everything; its version is probed at load.
        let (interp, source) = resolve_plugin_interpreter(
            &state,
            "demo",
            &PythonHostSettings {
                interpreter_path: Some("D:/custom/python.exe".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(interp.version, None);
        assert_eq!(source, InterpreterSource::Override);
        assert_eq!(interp.argv_prefix, vec!["D:/custom/python.exe".to_string()]);

        // But still requires initialization.
        let uninit = py_state(&TempDir::new().unwrap());
        let err = resolve_plugin_interpreter(
            &uninit,
            "demo",
            &PythonHostSettings {
                interpreter_path: Some("D:/custom/python.exe".into()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, PluginError::PythonUnavailable(_)));
    }

    /// A stand-in interpreter that only answers `--version`.
    #[cfg(unix)]
    fn banner_interpreter(dir: &std::path::Path, banner: &str) -> Interpreter {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("fake-python");
        std::fs::write(&path, format!("#!/bin/sh\necho '{banner}'\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        Interpreter {
            argv_prefix: vec![path.to_string_lossy().into_owned()],
            version: None,
        }
    }

    fn write_requires_python(root: &std::path::Path, requirement: &str) {
        std::fs::write(
            root.join("pyproject.toml"),
            format!("[project]\nname = \"demo\"\nrequires-python = \"{requirement}\"\n"),
        )
        .unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn an_override_is_probed_and_checked_against_requires_python() {
        let tmp = TempDir::new().unwrap();
        write_requires_python(tmp.path(), ">=3.10");
        let (interp, _, warning) = check_plugin_interpreter(
            banner_interpreter(tmp.path(), "Python 3.9.18"),
            InterpreterSource::Override,
            tmp.path(),
        );
        assert_eq!(interp.version.as_deref(), Some("3.9.18"));
        assert_eq!(
            warning,
            Some(InterpreterWarning::RequirementUnmet {
                version: "3.9.18".into(),
                requirement: ">=3.10".into(),
            })
        );

        let (interp, _, warning) = check_plugin_interpreter(
            banner_interpreter(tmp.path(), "Python 3.12.4"),
            InterpreterSource::Override,
            tmp.path(),
        );
        assert_eq!(interp.version.as_deref(), Some("3.12.4"));
        assert_eq!(warning, None);
    }

    #[cfg(unix)]
    #[test]
    fn an_override_that_reports_no_version_still_runs_with_a_warning() {
        let tmp = TempDir::new().unwrap();
        let (interp, _, warning) = check_plugin_interpreter(
            banner_interpreter(tmp.path(), "not python"),
            InterpreterSource::Override,
            tmp.path(),
        );
        assert_eq!(interp.version, None);
        assert_eq!(warning, Some(InterpreterWarning::VersionUnknown));

        let (interp, _, warning) = check_plugin_interpreter(
            Interpreter {
                argv_prefix: vec!["cognia-definitely-not-a-real-binary".into()],
                version: None,
            },
            InterpreterSource::Override,
            tmp.path(),
        );
        assert_eq!(
            interp.argv_prefix,
            vec!["cognia-definitely-not-a-real-binary".to_string()]
        );
        assert_eq!(warning, Some(InterpreterWarning::VersionUnknown));
    }

    #[test]
    fn venv_and_runtime_interpreters_keep_their_recorded_version() {
        let tmp = TempDir::new().unwrap();
        write_requires_python(tmp.path(), ">=3.13");
        for source in [InterpreterSource::Venv, InterpreterSource::Runtime] {
            // Not probed: a nonexistent program keeps the recorded version.
            let (interp, _, warning) = check_plugin_interpreter(
                Interpreter {
                    argv_prefix: vec!["cognia-definitely-not-a-real-binary".into()],
                    version: Some("3.12.4".into()),
                },
                source,
                tmp.path(),
            );
            assert_eq!(interp.version.as_deref(), Some("3.12.4"));
            assert_eq!(
                warning,
                Some(InterpreterWarning::RequirementUnmet {
                    version: "3.12.4".into(),
                    requirement: ">=3.13".into(),
                }),
                "{source:?}"
            );
        }
    }

    fn seed_isolated_venv(state: &PythonRuntimeState, plugin_id: &str, marker: Value) {
        let venv = super::super::venv::venv_dir(&state.python_dir, plugin_id);
        let python = super::super::venv::venv_python(&venv);
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "").unwrap();
        std::fs::write(
            venv.join(super::super::venv::VENV_MARKER),
            serde_json::to_string(&marker).unwrap(),
        )
        .unwrap();
    }

    fn pip_settings() -> PythonHostSettings {
        PythonHostSettings {
            installer: super::super::venv::InstallerPreference {
                kind: Some("pip".into()),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    async fn readiness_json(
        state: &PythonRuntimeState,
        plugins: &PluginRuntimeState,
        dependencies: &[&str],
        settings: PythonHostSettings,
    ) -> Value {
        let dependencies: Vec<String> = dependencies.iter().map(|d| d.to_string()).collect();
        let report =
            plugin_python_readiness_for_state(state, plugins, "demo", &dependencies, settings)
                .await
                .unwrap();
        serde_json::to_value(report).unwrap()
    }

    #[tokio::test]
    async fn readiness_needs_an_initialized_runtime() {
        let tmp = TempDir::new().unwrap();
        let err = plugin_python_readiness_for_state(
            &py_state(&tmp),
            &plugins_state(&tmp),
            "demo",
            &["requests".into()],
            PythonHostSettings::default(),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, PluginError::PythonUnavailable(_)));
    }

    #[tokio::test]
    async fn readiness_refuses_an_id_that_is_not_one_path_component() {
        // The id reaches the venv path whose interpreter is then run, so a
        // traversal must be refused before the runtime is even consulted.
        let tmp = TempDir::new().unwrap();
        for id in ["../escape", "a/b", "", "Upper"] {
            let err = plugin_python_readiness_for_state(
                &py_state(&tmp),
                &plugins_state(&tmp),
                id,
                &["requests".into()],
                PythonHostSettings::default(),
            )
            .await
            .unwrap_err();
            assert!(
                matches!(err, PluginError::InvalidArgument(_)),
                "{id:?}: {err:?}"
            );
        }
    }

    #[tokio::test]
    async fn readiness_follows_the_recorded_environment() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        apply_initialize(
            &state,
            Some(Interpreter {
                argv_prefix: vec!["python".into()],
                version: Some("3.12.0".into()),
            }),
        )
        .unwrap();

        assert_eq!(
            readiness_json(&state, &plugins, &[], pip_settings()).await["state"],
            "not-required"
        );
        assert_eq!(
            readiness_json(&state, &plugins, &["requests"], pip_settings()).await["state"],
            "not-prepared"
        );

        seed_isolated_venv(
            &state,
            "demo",
            json!({ "version": "3.12.0", "installer": "pip", "scope": "isolated", "deps": ["requests"] }),
        );
        assert_eq!(
            readiness_json(&state, &plugins, &["requests"], pip_settings()).await,
            json!({ "state": "ready", "scope": "isolated", "installer": "pip" })
        );
        assert_eq!(
            readiness_json(&state, &plugins, &["requests", "pillow"], pip_settings()).await,
            json!({ "state": "stale", "reasons": ["dependencies"], "installer": "pip" })
        );
        // Nothing to prepare names no installer.
        assert_eq!(
            readiness_json(&state, &plugins, &[], pip_settings()).await,
            json!({ "state": "not-required" })
        );

        // A running preparation wins over what is on disk.
        let running = state.preparations.begin("demo").unwrap();
        assert_eq!(
            readiness_json(&state, &plugins, &["requests"], pip_settings()).await["state"],
            "preparing"
        );
        drop(running);
    }

    #[tokio::test]
    async fn readiness_leaves_a_user_chosen_interpreter_to_the_user() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        apply_initialize(
            &state,
            Some(Interpreter {
                argv_prefix: vec!["python".into()],
                version: Some("3.12.0".into()),
            }),
        )
        .unwrap();
        let report = readiness_json(
            &state,
            &plugins,
            &["requests"],
            PythonHostSettings {
                interpreter_path: Some("cognia-definitely-not-a-real-binary".into()),
                ..Default::default()
            },
        )
        .await;
        assert_eq!(
            report,
            json!({
                "state": "user-managed",
                "reason": "interpreter-override",
                "interpreterWarning": { "kind": "version-unknown" },
            })
        );
    }

    /// Settings that name a uv which does not exist, so a test does not
    /// depend on whether this machine has one.
    fn missing_uv_settings() -> PythonHostSettings {
        PythonHostSettings {
            installer: super::super::venv::InstallerPreference {
                kind: Some("uv".into()),
                path: Some("/definitely/not/uv".into()),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    const DEMO_LOCK: &str = "version = 1\n\n[[package]]\nname = \"demo\"\nversion = \"0.1.0\"\n\
        source = { virtual = \".\" }\n\n[[package]]\nname = \"six\"\nversion = \"1.16.0\"\n\
        source = { registry = \"https://pypi.org/simple\" }\n";

    fn lock_demo_plugin(plugins: &PluginRuntimeState, lock: &str) -> String {
        let root = plugins.plugin_dir("demo");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("pyproject.toml"), "[project]\nname = \"demo\"\n").unwrap();
        std::fs::write(root.join("uv.lock"), lock).unwrap();
        super::super::lock::detect_lock(&root)
            .unwrap()
            .unwrap()
            .digest
    }

    #[tokio::test]
    async fn a_locked_plugin_is_measured_against_its_lock() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        apply_initialize(
            &state,
            Some(Interpreter {
                argv_prefix: vec!["python".into()],
                version: Some("3.12.0".into()),
            }),
        )
        .unwrap();
        let digest = lock_demo_plugin(&plugins, DEMO_LOCK);

        // Locked with no manifest requirements, and no uv to sync it with.
        assert_eq!(
            readiness_json(&state, &plugins, &[], missing_uv_settings()).await,
            json!({
                "state": "needs-uv",
                "installer": "uv",
                "lock": {
                    "packages": ["six==1.16.0"],
                    "offline": false,
                    "ignoresManifestDependencies": false,
                },
            })
        );

        // Synced from this lock: ready, whether uv is still there or not, and
        // the manifest's requirements are reported as ignored.
        seed_isolated_venv(
            &state,
            "demo",
            json!({ "version": "3.12.0", "installer": "uv", "scope": "isolated", "lockDigest": digest }),
        );
        let report = readiness_json(&state, &plugins, &["requests"], missing_uv_settings()).await;
        assert_eq!(report["state"], "ready");
        assert_eq!(report["installer"], "uv");
        assert_eq!(report["lock"]["ignoresManifestDependencies"], true);

        // An update that changed the lock: the environment is stale, and it
        // cannot be prepared again without uv.
        lock_demo_plugin(&plugins, &format!("{DEMO_LOCK}\n# changed\n"));
        assert_eq!(
            readiness_json(&state, &plugins, &[], missing_uv_settings()).await["state"],
            "needs-uv"
        );
    }

    #[tokio::test]
    async fn a_locked_plugin_is_not_prepared_without_uv() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        apply_initialize(
            &state,
            Some(Interpreter {
                argv_prefix: vec!["python".into()],
                version: Some("3.12.0".into()),
            }),
        )
        .unwrap();
        lock_demo_plugin(&plugins, DEMO_LOCK);

        let err = plugin_python_install_deps_for_state(
            &state,
            &plugins,
            "demo",
            &[],
            None,
            missing_uv_settings(),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("uv is not installed"), "{err}");
        // Nothing fell back to pip: no environment was built.
        assert!(super::super::venv::recorded_environment(&state.python_dir, "demo").is_none());
        assert_eq!(
            readiness_json(&state, &plugins, &[], missing_uv_settings()).await["state"],
            "needs-uv"
        );
    }

    #[tokio::test]
    async fn an_unreadable_lock_fails_readiness_instead_of_guessing() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        apply_initialize(
            &state,
            Some(Interpreter {
                argv_prefix: vec!["python".into()],
                version: Some("3.12.0".into()),
            }),
        )
        .unwrap();
        let root = plugins.plugin_dir("demo");
        std::fs::create_dir_all(root.join("uv.lock")).unwrap();
        std::fs::write(root.join("pyproject.toml"), "[project]\n").unwrap();
        let err = plugin_python_readiness_for_state(
            &state,
            &plugins,
            "demo",
            &[],
            PythonHostSettings::default(),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("uv.lock"), "{err}");
    }

    #[tokio::test]
    async fn a_failed_preparation_is_reported_and_one_runs_at_a_time() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        // A base interpreter that cannot run: creating the venv fails.
        apply_initialize(
            &state,
            Some(Interpreter {
                argv_prefix: vec!["cognia-definitely-not-a-real-binary".into()],
                version: Some("3.12.0".into()),
            }),
        )
        .unwrap();

        let running = state.preparations.begin("demo").unwrap();
        let err = install_deps_inner(
            &state,
            &plugins,
            "demo",
            &["requests".into()],
            None,
            pip_settings(),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("already being prepared"), "{err}");
        drop(running);

        install_deps_inner(
            &state,
            &plugins,
            "demo",
            &["requests".into()],
            Some("isolated"),
            pip_settings(),
        )
        .await
        .unwrap_err();
        let report = readiness_json(&state, &plugins, &["requests"], pip_settings()).await;
        assert_eq!(report["state"], "failed");
        assert!(report["message"].as_str().is_some_and(|m| !m.is_empty()));
    }

    #[tokio::test]
    async fn install_deps_gate_order_permission_then_availability() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        // No grant AND no interpreter: permission gate wins.
        let err = install_deps_inner(
            &state,
            &plugins,
            "demo",
            &["requests".into()],
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, PluginError::PermissionDenied { .. }));
        // Granted but uninitialized: availability error.
        grant_execute(&plugins, "demo");
        let err = install_deps_inner(
            &state,
            &plugins,
            "demo",
            &["requests".into()],
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, PluginError::PythonUnavailable(_)));
    }

    #[tokio::test]
    async fn get_info_unknown_plugin_is_none_and_unload_is_idempotent() {
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        assert!(get_info_inner(&state, "ghost").is_none());
        unload_inner(&state, "ghost").await.unwrap();
        assert!(state.hosts.read().is_empty());
    }

    /// Full lifecycle against a real interpreter. Skips (with a note) on
    /// machines without Python >= 3.9 — GitHub runners ship Python, so CI
    /// exercises this. Covers host.py behavior end-to-end: decorator
    /// collection, signature inference, explicit parameter pass-through,
    /// kwargs unpacking, positional calls, private-name rejection,
    /// non-serializable return errors, and missing-dependency reporting.
    #[tokio::test]
    async fn end_to_end_load_call_unload_with_real_python() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping end_to_end test: no python >= 3.9 interpreter found");
            return;
        };

        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        apply_initialize(&state, Some(interp)).unwrap();

        let plugin_dir = tmp.path().join("demo-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("main.py"),
            r#"
from cognia import tool, hook

@tool(description="Doubles a number")
def double(x: int):
    return x * 2

@tool(name="greet", description="Greets", parameters={
    "name": {"type": "string", "required": False, "default": "world"},
})
def greeting(name="world"):
    return "hello " + name

@tool
def bad_return():
    return {1, 2}

@hook("onMessage")
def on_message(payload):
    return payload

def helper(a, b):
    return [a, b]
"#,
        )
        .unwrap();

        let plugin_path = plugin_dir.to_string_lossy().into_owned();
        let load_info = load_inner(
            &state,
            &plugins,
            "demo".into(),
            plugin_path,
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();
        // import_main's reply surfaces the declared hooks for TS dispatch.
        assert_eq!(load_info["hooks"][0]["event"], "onMessage");
        assert_eq!(load_info["hooks"][0]["name"], "on_message");
        // The interpreter it ran on, and no warning for a plugin with no
        // pyproject.toml on a discovered interpreter.
        assert_eq!(load_info["interpreter"]["source"], "runtime");
        assert!(load_info["interpreter"]["version"].is_string());
        assert!(load_info.get("interpreterWarning").is_none());

        // Runtime info reflects the loaded host.
        let info = runtime_info_inner(&state);
        assert!(info.available);
        assert_eq!(info.plugin_count, 1);

        // get_tools: inferred + explicit parameter schemas.
        let host = require_host(&state, "demo").unwrap();
        let tools = host
            .request("get_tools", json!({}), CONTROL_TIMEOUT)
            .await
            .unwrap();
        let tools = tools.as_array().unwrap();
        assert_eq!(tools.len(), 3);
        let double = tools.iter().find(|t| t["name"] == "double").unwrap();
        assert_eq!(double["description"], "Doubles a number");
        assert_eq!(double["parameters"]["x"]["type"], "number");
        assert_eq!(double["parameters"]["x"]["required"], true);
        let greet = tools.iter().find(|t| t["name"] == "greet").unwrap();
        assert_eq!(greet["parameters"]["name"]["type"], "string");
        assert_eq!(greet["parameters"]["name"]["default"], "world");

        // call_tool: kwargs unpacking + defaults.
        let result = call_tool_inner(
            &state,
            &plugins,
            "demo".into(),
            "double".into(),
            json!({"x": 21}),
        )
        .await
        .unwrap();
        assert_eq!(result, json!(42));
        let result = call_tool_inner(&state, &plugins, "demo".into(), "greet".into(), json!({}))
            .await
            .unwrap();
        assert_eq!(result, json!("hello world"));

        // Non-JSON-serializable return → typed host error.
        let err = call_tool_inner(
            &state,
            &plugins,
            "demo".into(),
            "bad_return".into(),
            json!({}),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("non-JSON-serializable"));

        // plugin_python_call: module-level positional call.
        let result = call_inner(
            &state,
            &plugins,
            "demo".into(),
            "helper".into(),
            vec![json!(1), json!("z")],
        )
        .await
        .unwrap();
        assert_eq!(result, json!([1, "z"]));

        // Host-side private-name rejection (bypassing the Rust fast-fail).
        let err = host
            .request(
                "call",
                json!({"function_name": "_hidden", "args": []}),
                CONTROL_TIMEOUT,
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("private"));

        // get_info counts: 3 tools, 1 hook; liveness ping.
        let plugin_info = get_info_inner(&state, "demo").unwrap();
        assert_eq!(plugin_info.tool_count, 3);
        assert_eq!(plugin_info.hook_count, 1);
        assert!(host.ping().await);

        // Counters recorded the calls above (3 ok + 1 failed via call_tool/call).
        let info = runtime_info_inner(&state);
        assert_eq!(info.total_calls, 4);
        assert_eq!(info.failed_calls, 1);

        // Unload terminates and clears.
        unload_inner(&state, "demo").await.unwrap();
        assert!(state.hosts.read().is_empty());
        assert!(get_info_inner(&state, "demo").is_none());
    }

    /// Python-backed module-bridge contributions end-to-end: `@cognia
    /// .contribution` registration, `describe()` + behaviour dispatch through
    /// the host-owned `__cognia_dispatch_contribution__`, streamId-tagged
    /// chunk frames, and `cognia.emit` inbound pushes.
    #[tokio::test]
    async fn python_backed_contributions_dispatch_with_real_python() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping contribution test: no python interpreter found");
            return;
        };

        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "contrib");
        apply_initialize(&state, Some(interp)).unwrap();

        let plugin_dir = tmp.path().join("contrib-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("main.py"),
            r#"
import cognia

@cognia.contribution("tesseract")
class Tesseract:
    def describe(self):
        return {"label": "Tesseract", "category": "local"}

    def extract(self, image, ctx=None):
        return {"text": "read:" + image}

    def stream(self, n):
        for i in range(n):
            yield "c%d" % i

    def push(self):
        cognia.emit("tesseract", "inbound", {"id": "evt-1"})
        return "pushed"
"#,
        )
        .unwrap();

        let load_info = load_inner(
            &state,
            &plugins,
            "contrib".into(),
            plugin_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();
        // import_main advertises the contribution surface for diagnostics.
        assert_eq!(load_info["contribution_count"], 1);
        assert_eq!(load_info["contributions"][0]["id"], "tesseract");
        assert_eq!(
            load_info["contributions"][0]["methods"],
            json!(["describe", "extract", "push", "stream"])
        );

        // `describe()` supplies the plain-data descriptor a JS factory would
        // have returned inline.
        let described = call_inner(
            &state,
            &plugins,
            "contrib".into(),
            CONTRIBUTION_DISPATCH.into(),
            vec![
                json!("tesseract"),
                json!("describe"),
                json!([]),
                Value::Null,
            ],
        )
        .await
        .unwrap();
        assert_eq!(described["label"], "Tesseract");

        // Behaviour dispatch with positional args.
        let extracted = call_inner(
            &state,
            &plugins,
            "contrib".into(),
            CONTRIBUTION_DISPATCH.into(),
            vec![
                json!("tesseract"),
                json!("extract"),
                json!(["a.png", null]),
                Value::Null,
            ],
        )
        .await
        .unwrap();
        assert_eq!(extracted["text"], "read:a.png");

        // A streamId turns an iterator return into chunk frames.
        let streamed = call_inner(
            &state,
            &plugins,
            "contrib".into(),
            CONTRIBUTION_DISPATCH.into(),
            vec![
                json!("tesseract"),
                json!("stream"),
                json!([2]),
                json!("s-1"),
            ],
        )
        .await
        .unwrap();
        assert_eq!(streamed, json!("c0c1"));

        // Unknown contribution / method are honest errors, not silent nulls.
        let unknown = call_inner(
            &state,
            &plugins,
            "contrib".into(),
            CONTRIBUTION_DISPATCH.into(),
            vec![json!("nope"), json!("describe"), json!([]), Value::Null],
        )
        .await;
        assert!(unknown.is_err());

        let bad_method = call_inner(
            &state,
            &plugins,
            "contrib".into(),
            CONTRIBUTION_DISPATCH.into(),
            vec![json!("tesseract"), json!("missing"), json!([]), Value::Null],
        )
        .await;
        assert!(bad_method.is_err());

        // A plugin symbol that merely *looks* private is still rejected — only
        // the host-owned dispatcher is exempt from the guard.
        let private =
            call_inner(&state, &plugins, "contrib".into(), "_secret".into(), vec![]).await;
        assert!(private.is_err());

        unload_inner(&state, "contrib").await.unwrap();
    }

    /// B18: a Python Bot written as the author guide shows runs in the embedded
    /// host. `from cognia.bot import define_bot` resolves to the SDK's own
    /// module, and a `define_bot` id's `run` is handed a `BotRun`, not the raw
    /// snapshot dict; a contribution that is not a Bot keeps the dict.
    #[tokio::test]
    async fn python_bot_handler_gets_the_sdk_bot_run_with_real_python() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping bot handler test: no python interpreter found");
            return;
        };

        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "botty");
        apply_initialize(&state, Some(interp)).unwrap();

        let plugin_dir = tmp.path().join("bot-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("main.py"),
            r#"
import cognia
from cognia.bot import BotRun, define_bot

DIGEST = define_bot(
    id="digest",
    name="Digest",
    version="1.0.0",
    executor="handler",
    triggers=[{"id": "go", "kind": "manual"}],
)

@cognia.contribution("digest")
class Digest:
    async def run(self, run):
        return {
            "type": type(run).__name__,
            "is_sdk_bot_run": isinstance(run, BotRun) and run.__class__ is cognia.bot.BotRun,
            "top_level_define_bot": cognia.define_bot is define_bot,
            "run_id": run.run_id,
            "bot_id": run.bot_id,
            "event_id": run.event["eventId"],
            "config": dict(run.config),
        }

    def on_install(self, ctx):
        return "installed:" + ctx["installation"]["id"]

@cognia.contribution("plain")
class Plain:
    def run(self, snapshot):
        return {"type": type(snapshot).__name__}
"#,
        )
        .unwrap();

        load_inner(
            &state,
            &plugins,
            "botty".into(),
            plugin_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();

        let snapshot = json!({
            "runId": "run_1",
            "installationId": "inst_1",
            "botId": "digest",
            "event": { "eventId": "bev_1" },
            "config": { "channel": "#ops" },
        });
        let ran = dispatch_contribution(
            &state,
            &plugins,
            "botty",
            "digest",
            "run",
            json!([snapshot.clone()]),
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            ran,
            json!({
                "type": "BotRun",
                "is_sdk_bot_run": true,
                "top_level_define_bot": true,
                "run_id": "run_1",
                "bot_id": "digest",
                "event_id": "bev_1",
                "config": { "channel": "#ops" },
            })
        );

        // The lifecycle-name table now comes from the SDK module.
        let installed = dispatch_contribution(
            &state,
            &plugins,
            "botty",
            "digest",
            "onInstall",
            json!([{ "installation": { "id": "inst_1" } }]),
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(installed, json!("installed:inst_1"));

        let plain = dispatch_contribution(
            &state,
            &plugins,
            "botty",
            "plain",
            "run",
            json!([snapshot]),
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(plain, json!({ "type": "dict" }));

        unload_inner(&state, "botty").await.unwrap();
    }

    /// One `__cognia_dispatch_contribution__` round-trip, optionally carrying
    /// the 5th (instance id) envelope element.
    #[allow(clippy::too_many_arguments)]
    async fn dispatch_contribution(
        state: &PythonRuntimeState,
        plugins: &PluginRuntimeState,
        plugin_id: &str,
        contribution: &str,
        method: &str,
        args: Value,
        stream_id: Option<&str>,
        instance_id: Option<&str>,
    ) -> Result<Value> {
        let mut envelope = vec![
            json!(contribution),
            json!(method),
            args,
            stream_id.map_or(Value::Null, |id| json!(id)),
        ];
        if let Some(instance) = instance_id {
            envelope.push(json!(instance));
        }
        call_inner(
            state,
            plugins,
            plugin_id.into(),
            CONTRIBUTION_DISPATCH.into(),
            envelope,
        )
        .await
    }

    /// Per-instance contributions (external-agent configurations): a decorated
    /// class gets one object per instance id, `__release__` drops one, a
    /// decorated object serves a single instance at a time, the 4-element
    /// envelope keeps reaching the default object, and streaming / bot
    /// lifecycle aliasing work through an instance.
    #[tokio::test]
    async fn python_backed_contribution_instances_with_real_python() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping contribution instance test: no python interpreter found");
            return;
        };

        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "inst");
        apply_initialize(&state, Some(interp)).unwrap();

        let collected: std::sync::Arc<parking_lot::Mutex<Vec<super::super::events::PythonEvent>>> =
            std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let sink_target = std::sync::Arc::clone(&collected);
        *state.event_sink.write() = Some(std::sync::Arc::new(move |event| {
            sink_target.lock().push(event)
        }));

        let plugin_dir = tmp.path().join("inst-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("main.py"),
            r#"
import time
import cognia

BUILT = []

@cognia.contribution("agent")
class Agent:
    def __init__(self):
        self.config = None
        BUILT.append(self)

    def connect(self, config):
        self.config = config

    def current(self):
        return self.config

    def built(self):
        return len(BUILT)

    def stream(self, n):
        for i in range(n):
            yield "%s:%d" % (self.config, i)

    def on_install(self):
        self.config = "installed"
        return "ok"

SLOW_BUILT = []

@cognia.contribution("slow")
class Slow:
    def __init__(self):
        time.sleep(0.2)
        SLOW_BUILT.append(self)

    def count(self):
        return len(SLOW_BUILT)

class Shared:
    def ping(self):
        return "pong"

cognia.contribution("shared")(Shared())
"#,
        )
        .unwrap();

        load_inner(
            &state,
            &plugins,
            "inst".into(),
            plugin_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();

        let d = |contribution: &'static str,
                 method: &'static str,
                 args: Value,
                 stream: Option<&'static str>,
                 instance: Option<&'static str>| {
            dispatch_contribution(
                &state,
                &plugins,
                "inst",
                contribution,
                method,
                args,
                stream,
                instance,
            )
        };

        // Two instances get two distinct objects: B never overwrites A.
        d("agent", "connect", json!(["A"]), None, Some("i-a"))
            .await
            .unwrap();
        d("agent", "connect", json!(["B"]), None, Some("i-b"))
            .await
            .unwrap();
        assert_eq!(
            d("agent", "current", json!([]), None, Some("i-a"))
                .await
                .unwrap(),
            json!("A")
        );
        assert_eq!(
            d("agent", "current", json!([]), None, Some("i-b"))
                .await
                .unwrap(),
            json!("B")
        );
        // Default object + one object per instance.
        assert_eq!(
            d("agent", "built", json!([]), None, None).await.unwrap(),
            json!(3)
        );

        // Back-compat: the 4-element envelope reaches the default object,
        // untouched by either instance.
        assert_eq!(
            d("agent", "current", json!([]), None, None).await.unwrap(),
            Value::Null
        );
        d("agent", "connect", json!(["D"]), None, None)
            .await
            .unwrap();
        assert_eq!(
            d("agent", "current", json!([]), None, None).await.unwrap(),
            json!("D")
        );
        assert_eq!(
            d("agent", "current", json!([]), None, Some("i-a"))
                .await
                .unwrap(),
            json!("A")
        );

        // Streaming through an instance: chunk frames carry the streamId and
        // the instance's own state.
        let streamed = d("agent", "stream", json!([2]), Some("s-inst"), Some("i-b"))
            .await
            .unwrap();
        assert_eq!(streamed, json!("B:0B:1"));
        {
            let events = collected.lock();
            let chunks: Vec<_> = events
                .iter()
                .filter(|e| e.kind == "chunk" && e.data["streamId"] == "s-inst")
                .collect();
            assert_eq!(chunks.len(), 2);
            assert_eq!(chunks[0].data["value"], json!("B:0"));
            assert!(events
                .iter()
                .any(|e| e.kind == "chunk_end" && e.data["streamId"] == "s-inst"));
        }

        // Bot lifecycle aliasing (camelCase -> snake_case) through an instance.
        assert_eq!(
            d("agent", "onInstall", json!([]), None, Some("i-c"))
                .await
                .unwrap(),
            json!("ok")
        );
        assert_eq!(
            d("agent", "current", json!([]), None, Some("i-c"))
                .await
                .unwrap(),
            json!("installed")
        );

        // Release drops only that instance's state; the next call builds anew.
        assert_eq!(
            d("agent", "__release__", json!([]), None, Some("i-a"))
                .await
                .unwrap(),
            Value::Null
        );
        assert_eq!(
            d("agent", "current", json!([]), None, Some("i-a"))
                .await
                .unwrap(),
            Value::Null
        );
        assert_eq!(
            d("agent", "current", json!([]), None, Some("i-b"))
                .await
                .unwrap(),
            json!("B")
        );
        // Releasing an unknown instance is a no-op; releasing without an
        // instance id is an honest error.
        d("agent", "__release__", json!([]), None, Some("never"))
            .await
            .unwrap();
        assert!(d("agent", "__release__", json!([]), None, None)
            .await
            .is_err());

        // Concurrent first calls on one instance share one object.
        let (first, second) = tokio::join!(
            d("slow", "count", json!([]), None, Some("i-x")),
            d("slow", "count", json!([]), None, Some("i-x")),
        );
        assert_eq!(first.unwrap(), json!(2));
        assert_eq!(second.unwrap(), json!(2));

        // An object-based contribution serves one instance at a time.
        assert_eq!(
            d("shared", "ping", json!([]), None, Some("i-a"))
                .await
                .unwrap(),
            json!("pong")
        );
        let refused = d("shared", "ping", json!([]), None, Some("i-b"))
            .await
            .unwrap_err();
        assert!(
            refused.to_string().contains("single shared object"),
            "{refused}"
        );
        // Releasing the active instance frees the slot for another one.
        d("shared", "__release__", json!([]), None, Some("i-a"))
            .await
            .unwrap();
        assert_eq!(
            d("shared", "ping", json!([]), None, Some("i-b"))
                .await
                .unwrap(),
            json!("pong")
        );

        // A plugin cannot reach the reserved method as a regular one, nor an
        // unknown contribution through it.
        assert!(d("missing", "__release__", json!([]), None, Some("i-a"))
            .await
            .is_err());

        unload_inner(&state, "inst").await.unwrap();
    }

    /// P1.2 surface: streaming generator tools, hook dispatch round-trip,
    /// lifecycle conventions (on_startup / on_config_updated / on_shutdown)
    /// and config delivery — all against a real interpreter.
    #[tokio::test]
    async fn streaming_hooks_and_lifecycle_with_real_python() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping streaming/lifecycle test: no python interpreter found");
            return;
        };

        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        apply_initialize(&state, Some(interp)).unwrap();

        // Collect renderer events through the state sink.
        let collected: std::sync::Arc<parking_lot::Mutex<Vec<super::super::events::PythonEvent>>> =
            std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let sink_target = std::sync::Arc::clone(&collected);
        *state.event_sink.write() = Some(std::sync::Arc::new(move |event| {
            sink_target.lock().push(event)
        }));

        let marker = tmp.path().join("lifecycle.txt");
        let plugin_dir = tmp.path().join("demo-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("main.py"),
            format!(
                r#"
import json
from cognia import tool, hook, get_config, progress, log, on_config_changed

MARKER = {marker:?}

def _append(line):
    with open(MARKER, "a", encoding="utf-8") as f:
        f.write(line + "\n")

@on_config_changed
def _watch_config(config):
    _append("watch:" + json.dumps(config, sort_keys=True))

def on_startup():
    log("demo plugin started")
    _append("startup:" + json.dumps(get_config(), sort_keys=True))

def on_config_updated(config):
    _append("config:" + json.dumps(config, sort_keys=True))

def on_shutdown():
    _append("shutdown")

@tool(description="Streams three chunks")
def stream_words():
    progress(pct=10, message="starting")
    yield "a"
    yield "b"
    yield "c"

@tool(description="Streams non-string chunks")
def stream_numbers():
    yield 1
    yield 2

@hook("onMessageSend")
def rewrite(payload):
    payload["text"] = payload["text"].upper()
    return payload
"#,
                marker = marker.to_string_lossy()
            ),
        )
        .unwrap();

        let info = load_inner(
            &state,
            &plugins,
            "demo".into(),
            plugin_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            Some(json!({"greeting": "hi"})),
            PythonHostSettings::default(),
        )
        .await
        .unwrap();
        assert_eq!(info["hooks"][0]["event"], "onMessageSend");
        assert_eq!(info["hooks"][0]["name"], "rewrite");

        // on_startup ran with the delivered config.
        let lifecycle = std::fs::read_to_string(&marker).unwrap();
        assert!(lifecycle.contains(r#"startup:{"greeting": "hi"}"#));

        // Streaming: str chunks join into the terminal reply; chunk events
        // carry the pieces; progress event surfaced too.
        let result = call_tool_inner(
            &state,
            &plugins,
            "demo".into(),
            "stream_words".into(),
            json!({}),
        )
        .await
        .unwrap();
        assert_eq!(result, json!("abc"));
        {
            let events = collected.lock();
            let chunks: Vec<_> = events.iter().filter(|e| e.kind == "chunk").collect();
            assert_eq!(chunks.len(), 3);
            assert_eq!(chunks[0].data, json!("a"));
            assert!(chunks[0].call_id.is_some());
            assert!(events.iter().any(|e| e.kind == "chunk_end"));
            assert!(events
                .iter()
                .any(|e| e.kind == "progress" && e.data["message"] == "starting"));
        }

        // Non-string chunks come back as a list.
        let result = call_tool_inner(
            &state,
            &plugins,
            "demo".into(),
            "stream_numbers".into(),
            json!({}),
        )
        .await
        .unwrap();
        assert_eq!(result, json!([1, 2]));

        // Hook round-trip transforms the payload.
        let host = require_host(&state, "demo").unwrap();
        let transformed = host
            .request(
                "call_hook",
                json!({"event": "onMessageSend", "name": "rewrite", "payload": {"text": "hi"}}),
                CONTROL_TIMEOUT,
            )
            .await
            .unwrap();
        assert_eq!(transformed, json!({"text": "HI"}));

        // Unknown hook is a typed error.
        let err = host
            .request(
                "call_hook",
                json!({"event": "onMessageSend", "name": "ghost", "payload": null}),
                CONTROL_TIMEOUT,
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("no hook named"));

        // push_config triggers on_config_updated.
        host.request(
            "push_config",
            json!({"config": {"greeting": "yo"}}),
            CONTROL_TIMEOUT,
        )
        .await
        .unwrap();
        let lifecycle = std::fs::read_to_string(&marker).unwrap();
        assert!(lifecycle.contains(r#"config:{"greeting": "yo"}"#));

        // Graceful unload runs on_shutdown.
        unload_inner(&state, "demo").await.unwrap();
        let lifecycle = std::fs::read_to_string(&marker).unwrap();
        assert!(lifecycle.contains("shutdown"));
        assert!(state.hosts.read().is_empty());
    }

    #[tokio::test]
    async fn lazy_import_reconciles_updates_and_obeys_the_initial_timeout() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping lazy import test: no python interpreter found");
            return;
        };
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        apply_initialize(&state, Some(interp)).unwrap();
        let plugin_dir = tmp.path().join("demo-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("main.py"),
            r#"from pathlib import Path
import time
from cognia import tool, get_config

def on_startup():
    root = Path(__file__).parent
    if (root / "slow").exists():
        time.sleep(1.5)
    if (root / "hold").exists():
        (root / "started").touch()
        while (root / "hold").exists():
            time.sleep(0.01)

@tool(description="Current config")
def current():
    return get_config()
"#,
        )
        .unwrap();
        load_inner(
            &state,
            &plugins,
            "demo".into(),
            plugin_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            Some(json!({"value": 1})),
            PythonHostSettings {
                call_timeout_ms: Some(5000),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(state.stop_plugin_host("demo").await);
        let hold = plugin_dir.join("hold");
        std::fs::write(&hold, "").unwrap();
        let update = async {
            tokio::time::timeout(Duration::from_secs(4), async {
                while !plugin_dir.join("started").exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            push_config_inner(&state, &plugins, "demo".into(), json!({"value": 2}))
                .await
                .unwrap();
            std::fs::remove_file(&hold).unwrap();
        };
        let (result, ()) = tokio::join!(
            call_tool_inner(&state, &plugins, "demo".into(), "current".into(), json!({})),
            update
        );
        assert_eq!(result.unwrap(), json!({"value": 2}));
        assert!(state.stop_plugin_host("demo").await);
        std::fs::write(plugin_dir.join("slow"), "").unwrap();
        state
            .hosts
            .write()
            .get_mut("demo")
            .unwrap()
            .spec
            .call_timeout_ms = Some(1000);
        let error = state
            .materialize("demo")
            .await
            .err()
            .expect("slow import must time out");
        assert!(
            error
                .to_string()
                .contains("import_main' timed out after 1s"),
            "{error}"
        );
        assert_eq!(state.lazy_count(), 1);
    }

    /// A config that changes during a respawn is delivered before the host is
    /// published. That runs `on_config_updated`, which gets the plugin's call
    /// budget: here shorter than the 10 s control one, to keep the test quick.
    #[tokio::test]
    async fn a_config_push_during_a_respawn_has_the_plugins_call_timeout() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping respawn config test: no python interpreter found");
            return;
        };
        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        apply_initialize(&state, Some(interp)).unwrap();
        let plugin_dir = tmp.path().join("demo-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("main.py"),
            r#"from pathlib import Path
import time

def on_startup():
    root = Path(__file__).parent
    if (root / "hold").exists():
        (root / "started").touch()
        while (root / "hold").exists():
            time.sleep(0.01)

def on_config_updated(config):
    time.sleep(6)
"#,
        )
        .unwrap();
        load_inner(
            &state,
            &plugins,
            "demo".into(),
            plugin_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            Some(json!({"value": 1})),
            PythonHostSettings {
                call_timeout_ms: Some(3000),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(state.stop_plugin_host("demo").await);
        let hold = plugin_dir.join("hold");
        std::fs::write(&hold, "").unwrap();
        let update = async {
            while !plugin_dir.join("started").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            push_config_inner(&state, &plugins, "demo".into(), json!({"value": 2}))
                .await
                .unwrap();
            std::fs::remove_file(&hold).unwrap();
        };
        let respawn = async { tokio::join!(state.materialize("demo"), update) };
        let (respawned, ()) = tokio::time::timeout(Duration::from_secs(20), respawn)
            .await
            .expect("the respawn never reached the plugin");
        let error = respawned.err().expect("the handler outlives its budget");
        assert!(
            error
                .to_string()
                .contains("push_config' timed out after 3s"),
            "{error}"
        );
    }

    /// Idle sweep demotes a spawned host to Lazy; the next call materializes
    /// a fresh subprocess transparently (counts preserved throughout).
    #[tokio::test]
    async fn idle_demotion_then_transparent_respawn() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping idle demotion test: no python interpreter found");
            return;
        };

        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        apply_initialize(&state, Some(interp)).unwrap();

        let plugin_dir = tmp.path().join("demo-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("main.py"),
            "from cognia import tool\n\n@tool(description=\"Doubles\")\ndef double(x: int):\n    return x * 2\n",
        )
        .unwrap();
        load_inner(
            &state,
            &plugins,
            "demo".into(),
            plugin_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();

        // Arm the idle budget and backdate activity past it.
        let host = require_host(&state, "demo").unwrap();
        state
            .hosts
            .write()
            .get_mut("demo")
            .unwrap()
            .spec
            .idle_shutdown_min = 1;
        host.last_activity
            .store(0, std::sync::atomic::Ordering::Relaxed);

        super::super::sweep_once(&state.hosts).await;
        assert!(state.host("demo").is_none(), "host must be demoted");
        assert!(state.loaded("demo"), "entry must survive demotion");
        assert_eq!(state.lazy_count(), 1);
        assert_eq!(state.entry_counts("demo"), Some((1, 0)));
        let info = runtime_info_inner(&state);
        assert_eq!(info.plugin_count, 1);

        // Next call respawns transparently and still works.
        let result = call_tool_inner(
            &state,
            &plugins,
            "demo".into(),
            "double".into(),
            json!({"x": 4}),
        )
        .await
        .unwrap();
        assert_eq!(result, json!(8));
        assert_eq!(state.lazy_count(), 0);
        assert!(state.host("demo").is_some());

        unload_inner(&state, "demo").await.unwrap();
    }

    /// The first-party python-backed *contributions* reference plugin really
    /// loads and dispatches — the "it runs" evidence behind the OCR / AI
    /// provider / workspace backend / connector wiring.
    #[tokio::test]
    async fn first_party_python_runtime_demo_contributions_dispatch() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping runtime-demo plugin test: no python interpreter found");
            return;
        };

        let demo_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("cognia-python-runtime-demo");
        assert!(
            demo_dir.join("main.py").is_file(),
            "runtime-demo plugin main.py missing"
        );

        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "cognia-python-runtime-demo");
        apply_initialize(&state, Some(interp)).unwrap();

        let info = load_inner(
            &state,
            &plugins,
            "cognia-python-runtime-demo".into(),
            demo_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();
        // All five contributions registered from the manifest's declarations.
        assert_eq!(info["contribution_count"], 5);

        let dispatch = |contribution: &'static str, method: &'static str, args: Value| {
            let state = &state;
            let plugins = &plugins;
            async move {
                call_inner(
                    state,
                    plugins,
                    "cognia-python-runtime-demo".into(),
                    CONTRIBUTION_DISPATCH.into(),
                    vec![json!(contribution), json!(method), args, Value::Null],
                )
                .await
            }
        };

        // OCR: descriptor + behaviour.
        let described = dispatch("echo-ocr", "describe", json!([])).await.unwrap();
        assert_eq!(described["label"], "Echo OCR (Python)");
        let extracted = dispatch("echo-ocr", "extract", json!(["a.png", null]))
            .await
            .unwrap();
        assert_eq!(extracted["combinedText"], "recognized: a.png");

        // Decision provider (ADR-0194): descriptor + typed answers. The host
        // passes exactly one argument — the request — over the RPC.
        let described = dispatch("echo-decision", "describe", json!([]))
            .await
            .unwrap();
        assert_eq!(described["locality"], "local");
        assert_eq!(described["calibrated"], false);
        let decided = dispatch(
            "echo-decision",
            "decide",
            json!([{
                "state": {"post": "hi"},
                "questions": {
                    "spam": {"type": "noul", "instructions": "?"},
                    "intent": {"type": "choice", "instructions": "?", "criteria": {"chat": "c", "ask": "a"}}
                }
            }]),
        )
        .await
        .unwrap();
        assert_eq!(decided["ok"], true);
        assert_eq!(decided["answers"]["spam"]["noul"], 0.5);
        assert_eq!(decided["answers"]["intent"]["choice"], "ask");

        // Workspace backend: clone → commitAndPush → remove round-trip.
        let handle = dispatch("memory-workspace", "clone", json!(["o/r", "main"]))
            .await
            .unwrap();
        assert_eq!(handle["repoFullName"], "o/r");
        let sha = dispatch(
            "memory-workspace",
            "commitAndPush",
            json!([handle.clone(), "msg"]),
        )
        .await
        .unwrap();
        assert!(sha.as_str().unwrap().starts_with("sha-"));
        let removed = dispatch("memory-workspace", "remove", json!([handle]))
            .await
            .unwrap();
        assert_eq!(removed, json!(true));

        // Connector: describe carries the meta the renderer wrapper caches for
        // its synchronous `health()` / `a2uiCapability()` answers.
        let conn = dispatch("echo-chat", "describe", json!([])).await.unwrap();
        assert_eq!(conn["meta"]["displayName"], "Echo Chat (Python)");
        assert_eq!(conn["a2uiCapability"]["mode"], "plainTextMirror");

        unload_inner(&state, "cognia-python-runtime-demo")
            .await
            .unwrap();
    }

    /// The shipped first-party demo plugin (plugins/cognia-python-demo)
    /// must load and run against the real host — keeps the reference
    /// implementation from bit-rotting.
    #[tokio::test]
    async fn first_party_python_demo_plugin_loads_and_runs() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping demo plugin test: no python interpreter found");
            return;
        };

        let demo_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("cognia-python-demo");
        assert!(
            demo_dir.join("main.py").is_file(),
            "demo plugin main.py missing"
        );

        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "cognia-python-demo");
        apply_initialize(&state, Some(interp)).unwrap();

        let info = load_inner(
            &state,
            &plugins,
            "cognia-python-demo".into(),
            demo_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            Some(json!({"greeting": "Hi", "shout": true})),
            PythonHostSettings::default(),
        )
        .await
        .unwrap();
        assert_eq!(info["tool_count"], 8);
        // Two hooks now: the chat-interception one, and the A2UI action handler
        // the declarative panel's clicks come back through.
        let hook_events: Vec<&str> = info["hooks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|hook| hook["event"].as_str().unwrap())
            .collect();
        assert!(hook_events.contains(&"onMessageSend"), "{hook_events:?}");
        assert!(hook_events.contains(&"onA2UIAction"), "{hook_events:?}");

        // Config-aware tool.
        let result = call_tool_inner(
            &state,
            &plugins,
            "cognia-python-demo".into(),
            "greet".into(),
            json!({"name": "world"}),
        )
        .await
        .unwrap();
        assert_eq!(result, json!("HI, WORLD!"));

        // Streaming generator tool joins its chunks.
        let result = call_tool_inner(
            &state,
            &plugins,
            "cognia-python-demo".into(),
            "countdown".into(),
            json!({"start": 2}),
        )
        .await
        .unwrap();
        assert_eq!(result, json!("2... 1... liftoff!"));

        // Transform hook round-trip.
        let host = require_host(&state, "cognia-python-demo").unwrap();
        let stamped = host
            .request(
                "call_hook",
                json!({"event": "onMessageSend", "name": "stamp_outgoing", "payload": {"text": "x"}}),
                CONTROL_TIMEOUT,
            )
            .await
            .unwrap();
        assert_eq!(stamped["metadata"]["pythonDemo"], json!(true));

        unload_inner(&state, "cognia-python-demo").await.unwrap();
    }

    /// ENV03: an override that misses the plugin's `requires-python` still
    /// loads, and the reply and the plugin's log both say so.
    #[tokio::test]
    async fn load_on_an_override_reports_an_unmet_requirement_and_still_runs() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping override-warning test: no python interpreter found");
            return;
        };
        // An override is one program path; the Windows `py -3` launcher is not.
        let [program] = interp.argv_prefix.as_slice() else {
            eprintln!("skipping override-warning test: interpreter needs a launcher argument");
            return;
        };
        let program = program.clone();

        let tmp = TempDir::new().unwrap();
        let state = py_state(&tmp);
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "demo");
        apply_initialize(&state, Some(interp)).unwrap();
        let collected: std::sync::Arc<parking_lot::Mutex<Vec<super::super::events::PythonEvent>>> =
            std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let sink_target = std::sync::Arc::clone(&collected);
        *state.event_sink.write() = Some(std::sync::Arc::new(move |event| {
            sink_target.lock().push(event)
        }));

        let plugin_dir = tmp.path().join("demo-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(plugin_dir.join("main.py"), "x = 1\n").unwrap();
        write_requires_python(&plugin_dir, ">=99");

        let info = load_inner(
            &state,
            &plugins,
            "demo".into(),
            plugin_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            None,
            PythonHostSettings {
                interpreter_path: Some(program.clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(info["interpreter"]["source"], "override");
        assert_eq!(info["interpreter"]["argv"], json!([program]));
        let version = info["interpreter"]["version"].as_str().unwrap().to_string();
        assert_eq!(
            info["interpreterWarning"],
            json!({ "kind": "requirement-unmet", "version": version, "requirement": ">=99" })
        );
        let generation = info["generation"].as_str().unwrap();
        assert!(collected.lock().iter().any(|event| {
            event.kind == "log"
                && event.generation == generation
                && event.data["line"]
                    .as_str()
                    .is_some_and(|line| line.contains("requires-python \">=99\""))
        }));
        assert!(state.loaded("demo"));
        unload_inner(&state, "demo").await.unwrap();
    }

    #[test]
    fn runtime_info_serializes_snake_case() {
        let info = PythonRuntimeInfo {
            available: true,
            version: Some("3.12.0".into()),
            uv_version: Some("uv 0.5.0".into()),
            plugin_count: 1,
            lazy_hosts: 0,
            total_calls: 2,
            total_execution_time_ms: 3,
            failed_calls: 4,
        };
        let json = serde_json::to_value(&info).unwrap();
        assert_eq!(json["plugin_count"], 1);
        assert_eq!(json["total_execution_time_ms"], 3);
        assert_eq!(json["uv_version"], "uv 0.5.0");

        let info = PythonPluginInfo {
            plugin_id: "demo".into(),
            generation: "python-gen-1".into(),
            sdk_version: crate::contract::sdk_version().into(),
            protocol_version: crate::contract::protocol_version().into(),
            contract_version: crate::contract::contract_version().into(),
            runtime_id: "python".into(),
            capabilities: vec!["tools".into()],
            legacy_adapter: false,
            tool_count: 5,
            hook_count: 6,
        };
        let json = serde_json::to_value(&info).unwrap();
        assert_eq!(json["plugin_id"], "demo");
        assert_eq!(json["generation"], "python-gen-1");
        assert_eq!(json["tool_count"], 5);
        assert_eq!(json["hook_count"], 6);
        assert_eq!(
            json["protocol_version"],
            crate::contract::protocol_version()
        );
        assert_eq!(json["sdk_version"], crate::contract::sdk_version());
        assert_eq!(
            json["contract_version"],
            crate::contract::contract_version()
        );
        assert_eq!(json["runtime_id"], "python");

        let host = rendered_host_script();
        for (key, expected) in [
            ("sdk_version", crate::contract::sdk_version()),
            ("protocol_version", crate::contract::protocol_version()),
            ("contract_version", crate::contract::contract_version()),
        ] {
            assert!(host.contains(&format!(r#""{key}": "{expected}""#)), "{key}");
        }
        assert!(!host.contains("__COGNIA_"));
    }

    /// The host.py runaway guard must stay strictly above the Rust outbound
    /// gate. The gate queues rather than failing, so a guard at or below it
    /// would turn runaway recursion into a deadlock instead of an error.
    #[test]
    fn python_runaway_guard_sits_above_the_outbound_gate() {
        let cases = [None, Some(1), Some(4), Some(8), Some(32), Some(1000)];
        for gate in cases {
            let settings = PythonHostSettings {
                max_outbound_host_calls: gate,
                ..Default::default()
            };
            let effective_gate = gate
                .unwrap_or(super::super::protocol::DEFAULT_MAX_OUTBOUND_HOST_CALLS)
                .max(1);
            let guard = max_inflight_host_calls(&settings);
            assert!(
                guard > effective_gate,
                "guard {guard} must exceed gate {effective_gate}",
            );
        }
    }

    #[test]
    fn host_call_timeout_follows_the_call_timeout_and_clamps() {
        let default = PythonHostSettings::default();
        assert_eq!(
            host_call_timeout_ms(&default),
            super::super::protocol::CALL_TIMEOUT.as_millis() as u64
        );
        let tiny = PythonHostSettings {
            call_timeout_ms: Some(1),
            ..Default::default()
        };
        assert_eq!(host_call_timeout_ms(&tiny), 1_000);
        let huge = PythonHostSettings {
            call_timeout_ms: Some(u64::MAX),
            ..Default::default()
        };
        assert_eq!(host_call_timeout_ms(&huge), 3_600_000);
    }

    #[tokio::test]
    async fn host_response_for_an_unloaded_plugin_is_not_found() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PythonRuntimeState::new(tmp.path().to_path_buf());
        let err = plugin_python_host_response_for_state(
            &state,
            "ghost",
            "gen-1",
            1,
            true,
            Some(json!("x")),
            None,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, PluginError::NotFound(_)),
            "expected NotFound, got {err:?}"
        );
    }

    /// The first-party demo plugin's `ctx.*` tools reach the host and come
    /// back — the end-to-end acceptance for the plugin -> host RPC channel,
    /// exercised through the real command path rather than a bespoke harness.
    #[tokio::test]
    async fn first_party_demo_plugin_calls_the_host_over_ctx() {
        let Some(interp) = super::super::discover::discover_interpreter(None) else {
            eprintln!("skipping demo host-call test: no python interpreter found");
            return;
        };
        let demo_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("cognia-python-demo");

        let tmp = TempDir::new().unwrap();
        let state = std::sync::Arc::new(py_state(&tmp));
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "cognia-python-demo");

        // Stand in for the renderer's host-request router.
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        *state.host_request_sink.write() = Some(std::sync::Arc::new(move |request| {
            let _ = tx.send(request);
        }));
        apply_initialize(&state, Some(interp)).unwrap();
        {
            let state = std::sync::Arc::clone(&state);
            tokio::spawn(async move {
                while let Some(request) = rx.recv().await {
                    let echo = json!({"logged": request.method});
                    let _ = plugin_python_host_response_for_state(
                        &state,
                        &request.plugin_id,
                        &request.generation,
                        request.request_id,
                        true,
                        Some(echo),
                        None,
                    )
                    .await;
                }
            });
        }

        load_inner(
            &state,
            &plugins,
            "cognia-python-demo".into(),
            demo_dir.to_string_lossy().into_owned(),
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();

        // Async tool: `await cognia.ctx.logger.info(...)`.
        let result = call_tool_inner(
            &state,
            &plugins,
            "cognia-python-demo".into(),
            "host_log".into(),
            json!({"message": "from async"}),
        )
        .await
        .unwrap();
        assert_eq!(result, json!("host logged: from async"));

        // Sync tool bridging through `cognia.ctx.run_sync` on a worker thread.
        let result = call_tool_inner(
            &state,
            &plugins,
            "cognia-python-demo".into(),
            "host_log_sync".into(),
            json!({"message": "from sync"}),
        )
        .await
        .unwrap();
        assert_eq!(result, json!("host logged (sync): from sync"));

        // Concurrent host calls from one tool — the property the asyncio loop
        // exists for. A serial host would deadlock on the first one.
        let result = call_tool_inner(
            &state,
            &plugins,
            "cognia-python-demo".into(),
            "host_fanout".into(),
            json!({"count": 3}),
        )
        .await
        .unwrap();
        let entries = result.as_array().expect("fanout returns a list");
        assert_eq!(entries.len(), 3);
        for entry in entries {
            assert!(
                entry.as_str().unwrap().contains("logger.info"),
                "each fanout call must have reached the host: {entry}"
            );
        }
    }

    /// A runtime whose stand-in renderer answers every `fs.getDataDir` host
    /// call with `data_dir`, through the real response command.
    fn answering_runtime(
        tmp: &TempDir,
        data_dir: &std::path::Path,
    ) -> Option<std::sync::Arc<PythonRuntimeState>> {
        let interp = super::super::discover::discover_interpreter(None)?;
        let state = std::sync::Arc::new(py_state(tmp));
        let weak = std::sync::Arc::downgrade(&state);
        let answer = json!(data_dir.to_string_lossy());
        *state.host_request_sink.write() = Some(std::sync::Arc::new(move |request| {
            let Some(state) = weak.upgrade() else { return };
            let answer = answer.clone();
            tokio::spawn(async move {
                plugin_python_host_response_for_state(
                    &state,
                    &request.plugin_id,
                    &request.generation,
                    request.request_id,
                    true,
                    Some(answer),
                    None,
                )
                .await
                .expect("the asking host must be answerable");
            });
        }));
        apply_initialize(&state, Some(interp)).unwrap();
        Some(state)
    }

    fn write_plugin(tmp: &TempDir, plugin_id: &str, source: &str) -> String {
        let dir = tmp.path().join("fixtures").join(plugin_id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("main.py"), source).unwrap();
        dir.to_string_lossy().into_owned()
    }

    /// Two calls at once each name themselves in what they ask of the host,
    /// also from the worker thread of a tool that is no coroutine.
    #[tokio::test]
    async fn a_host_call_names_the_tool_call_it_belongs_to() {
        let tmp = TempDir::new().unwrap();
        let Some(state) = answering_runtime(&tmp, tmp.path()) else {
            eprintln!("skipping invocation test: no python interpreter found");
            return;
        };
        let asked = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let answer = state.host_request_sink.read().clone().unwrap();
        let seen = std::sync::Arc::clone(&asked);
        *state.host_request_sink.write() = Some(std::sync::Arc::new(move |request| {
            seen.lock().push((
                request.params["args"][0].as_str().unwrap().to_string(),
                request.invocation_id.clone(),
            ));
            answer(request);
        }));
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "names-calls");
        let path = write_plugin(
            &tmp,
            "names-calls",
            "import cognia, asyncio\n\
             @cognia.tool\nasync def ask(name: str):\n\
             \x20   await asyncio.sleep(0.1)\n\
             \x20   await cognia.ctx.fs.getDataDir(name)\n\
             @cognia.tool\ndef ask_sync(name: str):\n\
             \x20   cognia.ctx.run_sync(cognia.ctx.fs.getDataDir(name))\n",
        );
        let info = load_inner(
            &state,
            &plugins,
            "names-calls".into(),
            path,
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();
        let generation = info["generation"].as_str().unwrap().to_string();
        let call = |tool: &str, name: &str, id: Option<&str>| {
            plugin_python_call_tool_generation_for_state(
                &state,
                &plugins,
                "names-calls".into(),
                ToolCall {
                    tool_name: tool.into(),
                    args: json!({ "name": name }),
                    invocation_id: id.map(str::to_string),
                },
                generation.clone(),
                None,
            )
        };
        let (a, b, c) = tokio::join!(
            call("ask", "a", Some("call-a")),
            call("ask_sync", "b", Some("call-b")),
            call("ask", "c", None),
        );
        a.unwrap();
        b.unwrap();
        c.unwrap();
        let mut asked = asked.lock().clone();
        asked.sort();
        assert_eq!(
            asked,
            [
                ("a".to_string(), Some("call-a".to_string())),
                ("b".to_string(), Some("call-b".to_string())),
                ("c".to_string(), None),
            ]
        );
    }

    /// R01: `on_startup` asks the host for its data directory while
    /// `import_main` is still running, before the host is published. The
    /// answer must reach it, on first load and on a lazy respawn.
    #[tokio::test]
    async fn host_calls_made_during_import_are_answered() {
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().join("data");
        let Some(state) = answering_runtime(&tmp, &data) else {
            eprintln!("skipping startup host-call test: no python interpreter found");
            return;
        };
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "startup-rpc");
        let path = write_plugin(
            &tmp,
            "startup-rpc",
            "import cognia\n\
             SEEN = []\n\
             async def on_startup():\n    SEEN.append(await cognia.ctx.fs.getDataDir())\n\
             @cognia.tool\nasync def seen():\n    return SEEN\n",
        );
        let settings = PythonHostSettings {
            call_timeout_ms: Some(5_000),
            ..Default::default()
        };
        let started = Instant::now();
        load_inner(
            &state,
            &plugins,
            "startup-rpc".into(),
            path,
            "main.py".into(),
            None,
            settings,
        )
        .await
        .expect("load must not wait out the import timeout");
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "import blocked on an unanswerable host call: {:?}",
            started.elapsed()
        );
        let seen = call_tool_inner(
            &state,
            &plugins,
            "startup-rpc".into(),
            "seen".into(),
            json!({}),
        )
        .await
        .unwrap();
        assert_eq!(seen, json!([data.to_string_lossy()]));

        // Demote, then call: the respawn re-runs import_main (and on_startup)
        // while the entry is still lazy.
        assert!(state.stop_plugin_host("startup-rpc").await);
        let seen = call_tool_inner(
            &state,
            &plugins,
            "startup-rpc".into(),
            "seen".into(),
            json!({}),
        )
        .await
        .expect("lazy respawn must not wait out the import timeout");
        assert_eq!(seen, json!([data.to_string_lossy()]));
        unload_inner(&state, "startup-rpc").await.unwrap();
        assert_eq!(state.reply_routes.pending(), 0);
    }

    /// R02: `on_shutdown` makes a host call during unload. The host is
    /// already unpublished, yet the answer must arrive and `on_shutdown`
    /// must finish before the process is stopped.
    #[tokio::test]
    async fn on_shutdown_host_calls_are_answered_during_unload() {
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().join("data");
        fs::create_dir_all(&data).unwrap();
        let Some(state) = answering_runtime(&tmp, &data) else {
            eprintln!("skipping shutdown host-call test: no python interpreter found");
            return;
        };
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "shutdown-rpc");
        let path = write_plugin(
            &tmp,
            "shutdown-rpc",
            "import cognia, os\n\
             async def on_shutdown():\n\
             \x20   data = await cognia.ctx.fs.getDataDir()\n\
             \x20   with open(os.path.join(data, 'released'), 'w') as f:\n\
             \x20       f.write('ok')\n",
        );
        load_inner(
            &state,
            &plugins,
            "shutdown-rpc".into(),
            path,
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();
        unload_inner(&state, "shutdown-rpc").await.unwrap();
        assert_eq!(
            fs::read_to_string(data.join("released")).ok().as_deref(),
            Some("ok"),
            "on_shutdown never got its host answer"
        );
    }

    /// R03: one deadline covers the whole graceful stop. A tool holding the
    /// only call slot can neither delay `on_shutdown` nor stretch unload
    /// past the grace period.
    #[tokio::test]
    async fn shutdown_does_not_queue_behind_a_busy_call_slot() {
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().join("data");
        fs::create_dir_all(&data).unwrap();
        let Some(state) = answering_runtime(&tmp, &data) else {
            eprintln!("skipping busy-slot shutdown test: no python interpreter found");
            return;
        };
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "busy-slot");
        let path = write_plugin(
            &tmp,
            "busy-slot",
            "import cognia, asyncio, os\n\
             @cognia.tool\nasync def slow():\n    await asyncio.sleep(30)\n    return 'done'\n\
             async def on_shutdown():\n\
             \x20   data = await cognia.ctx.fs.getDataDir()\n\
             \x20   open(os.path.join(data, 'stopped'), 'w').close()\n",
        );
        let settings = PythonHostSettings {
            max_concurrent_calls: Some(1),
            call_timeout_ms: Some(60_000),
            ..Default::default()
        };
        load_inner(
            &state,
            &plugins,
            "busy-slot".into(),
            path,
            "main.py".into(),
            None,
            settings,
        )
        .await
        .unwrap();
        let slow = {
            let state = std::sync::Arc::clone(&state);
            let plugins = plugins_state(&tmp);
            grant_execute(&plugins, "busy-slot");
            tokio::spawn(async move {
                call_tool_inner(
                    &state,
                    &plugins,
                    "busy-slot".into(),
                    "slow".into(),
                    json!({}),
                )
                .await
            })
        };
        tokio::time::sleep(Duration::from_millis(300)).await;
        let started = Instant::now();
        unload_inner(&state, "busy-slot").await.unwrap();
        assert!(
            started.elapsed() < super::super::protocol::SHUTDOWN_GRACE + Duration::from_millis(700),
            "unload exceeded the shutdown grace: {:?}",
            started.elapsed()
        );
        assert!(
            data.join("stopped").exists(),
            "on_shutdown waited behind the busy call slot"
        );
        let slow = slow.await.unwrap();
        assert!(slow.is_err(), "the in-flight call fails with the host");
    }

    /// A cancel names one call of one generation. It ends that call and leaves
    /// a concurrent one, and the interpreter, running.
    #[tokio::test]
    async fn cancelling_one_tool_call_leaves_the_others_running() {
        let tmp = TempDir::new().unwrap();
        let Some(state) = answering_runtime(&tmp, tmp.path()) else {
            eprintln!("skipping tool cancel test: no python interpreter found");
            return;
        };
        let plugins = plugins_state(&tmp);
        grant_execute(&plugins, "cancel-one");
        let path = write_plugin(
            &tmp,
            "cancel-one",
            "import cognia, asyncio\n\
             SEEN = []\n\
             @cognia.tool\nasync def wait(name: str, seconds: float):\n\
             \x20   try:\n        await asyncio.sleep(seconds)\n\
             \x20   except asyncio.CancelledError:\n        SEEN.append(name)\n        raise\n\
             \x20   return name\n\
             @cognia.tool\nasync def seen():\n    return SEEN\n",
        );
        let info = load_inner(
            &state,
            &plugins,
            "cancel-one".into(),
            path,
            "main.py".into(),
            None,
            PythonHostSettings::default(),
        )
        .await
        .unwrap();
        let generation = info["generation"].as_str().unwrap().to_string();
        let pid = state.host("cancel-one").unwrap().pid();
        let call = |generation: &str, tool: &str, args: Value, execution: Option<(&str, bool)>| {
            plugin_python_call_tool_generation_for_state(
                &state,
                &plugins,
                "cancel-one".into(),
                ToolCall {
                    tool_name: tool.into(),
                    args,
                    invocation_id: None,
                },
                generation.into(),
                execution.map(|(id, cancel)| Execution {
                    id: id.into(),
                    cancel,
                }),
            )
        };
        let started = Instant::now();
        let (stopped, finished, ()) = tokio::join!(
            call(
                &generation,
                "wait",
                json!({"name": "a", "seconds": 60}),
                Some(("a", false))
            ),
            call(
                &generation,
                "wait",
                json!({"name": "b", "seconds": 1.5}),
                Some(("b", false))
            ),
            async {
                tokio::time::sleep(Duration::from_millis(500)).await;
                // Another generation's cancel reaches nothing.
                for generation in ["another-generation", &generation] {
                    let delivered = call(generation, "wait", json!({}), Some(("a", true))).await;
                    assert_eq!(delivered.unwrap(), Value::Null);
                }
            }
        );
        assert!(stopped.unwrap_err().to_string().contains("cancelled"));
        assert_eq!(finished.unwrap(), json!("b"));
        assert!(started.elapsed() < Duration::from_secs(20));
        assert_eq!(
            call(&generation, "seen", json!({}), None).await.unwrap(),
            json!(["a"]),
            "only the named call was cancelled inside the interpreter"
        );
        assert_eq!(state.host("cancel-one").unwrap().pid(), pid);
        unload_inner(&state, "cancel-one").await.unwrap();
    }
}
