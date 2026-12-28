//! Companion RPC service-plane command dispatcher.
//!
//! Handles host-side commands invoked by paired clients and the headless Node
//! backend, including paired browser extension control, external agent
//! lifecycle, connector adapters/ingress, workflow triggers and waitpoints,
//! provider catalogs, and host-stored credentials.

use super::*;

pub(super) const COMMANDS: &[&str] = &[
    // Paired browser extension status, read, action execution, and notifications (ADR-0228).
    "companion_browser_extension_status",
    "companion_browser_extension_read",
    "companion_browser_extension_call",
    "companion_browser_extension_notify",
    "spawn_external_agent",
    "send_to_external_agent",
    "kill_external_agent",
    "external_agent_delete_gateway_task",
    "get_external_agent_status",
    "environment_task_shell_exec",
    "environment_task_shell_release",
    "environment_task_shell_cancel",
    "connectors_register",
    "connectors_unregister",
    "connectors_list_adapters",
    "connectors_runtime_lease_acquire",
    "connectors_runtime_lease_renew",
    "connectors_runtime_lease_release",
    "integration_ingress_register",
    "integration_ingress_unregister",
    "integration_ingress_get_url",
    "integration_ingress_poll",
    "integration_ingress_deadletters",
    "integration_ingress_deadletter",
    "integration_ingress_requeue",
    "github_workspace_clone",
    "github_workspace_commit_and_push",
    "task_workspace_remote_source_ensure",
    "task_workspace_project_source_ensure",
    "task_workspace_session_scratch_ensure",
    "code_snapshot_checkout_get",
    "github_workspace_remove",
    "github_workspace_stat",
    "integration_ingress_ack",
    "integration_ingress_nack",
    "workflow_register_trigger",
    "workflow_unregister_trigger",
    "workflow_file_watch_ack",
    "workflow_get_webhook_url",
    "workflow_webhook_respond",
    "workflow_persist_run_state",
    "workflow_reload_in_flight_runs",
    "workflow_ack_completed",
    "workflow_waitpoint_create",
    "workflow_waitpoint_get",
    "workflow_waitpoint_list_pending",
    "workflow_waitpoint_decide",
    "workflow_wait_event_persist",
    "workflow_wait_event_prune",
    "provider_profiles_list",
    "provider_profiles_import",
    "provider_profiles_version",
    "provider_catalog_status",
    "provider_catalog_search",
    "provider_catalog_refresh",
    "connectors_health",
    "connectors_keyring_set",
    "connectors_keyring_get",
    "connectors_keyring_get_snapshot",
    "connectors_keyring_delete",
    "connectors_keyring_list",
    "connectors_wechat_oa_inbound_list",
    "connectors_wechat_oa_inbound_claim",
    "connectors_wechat_oa_inbound_ack",
    "connectors_webhook_inbound_list",
    "connectors_webhook_inbound_claim",
    "connectors_webhook_inbound_ack",
    // Host-managed secrets and org credentials stored on behalf of paired devices (ADR-0224).
    "host_secret_list",
    "org_model_credential_list",
    "org_model_credential_set",
    "org_model_credential_delete",
    "org_agent_policy_get",
    "org_agent_policy_set",
    "org_member_usage_get",
    "org_usage_cap_set",
    "org_member_usage_cap_set",
    "host_provider_credential_set",
    "host_provider_credential_delete",
    "host_git_credential_set",
    "host_git_credential_delete",
    "host_provider_credentials_load",
    "connectors_http_request",
    "connectors_google_docs_auth",
    "connectors_lark_user_auth",
    "connectors_bounded_http_request",
    "connectors_ws_open",
    "connectors_ws_send",
    "connectors_ws_close",
    "connectors_onebot_send",
    "connectors_onebot_probe",
    "connectors_discord_upload",
    "connectors_lark_ws_open",
    "connectors_lark_ws_close",
    "connectors_lark_callback_respond",
    "connectors_reset_all_ws",
    "connectors_attachment_fetch",
    "connectors_attachment_read",
    "connectors_attachment_list",
    "connectors_attachment_delete",
    "connectors_attachment_evict_adapter",
    "connectors_attachment_enforce_budget",
    "connectors_media_upload",
    "connectors_matrix_crypto_verification",
    "connectors_matrix_crypto_cross_signing",
    "connectors_matrix_crypto_backup",
    "connectors_matrix_crypto_init",
    "connectors_matrix_crypto_close",
    "connectors_matrix_crypto_outgoing_requests",
    "connectors_matrix_crypto_mark_request_sent",
    "connectors_matrix_crypto_receive_sync_changes",
    "connectors_matrix_crypto_decrypt_event",
    "connectors_matrix_crypto_encrypt_event",
    "connectors_matrix_crypto_share_room_key",
    "connectors_matrix_crypto_update_tracked_users",
    "connectors_matrix_crypto_get_missing_sessions",
    "connectors_matrix_encrypted_media_upload",
    "connectors_matrix_encrypted_media_fetch",
    "connectors_lark_upload_file",
    "connectors_lark_upload_image",
    "automation_consent_respond",
    "automation_consent_pending",
    "automation_kill_switch_engaged",
    "automation_settings_get",
    "automation_audit_snapshot",
    "automation_kill_switch",
    "companion_can_control",
    "companion_endpoints",
    "langfuse_credentials_set",
    "langfuse_credentials_status",
    "langfuse_credentials_clear",
    "langfuse_connection_test",
    "langfuse_trace_ingest",
    "app_settings_update",
];

/// A desktop Host has no organization scope, whatever its mode says; the
/// refusal is organization administration's one `org_scope_unavailable`.
fn require_org_server(kind: &str) -> Result<(), (StatusCode, Json<RpcError>)> {
    if kind == "headless" {
        Ok(())
    } else {
        let problem = cognia_companion::org_policy::org_scope_unavailable();
        Err((
            problem.status_code(),
            Json(RpcError::new(problem.code, problem.detail)),
        ))
    }
}

/// Host task shell commands shared between the headless service plane and
/// Desktop Tauri local IPC (`rpc::environment::local_call`, Wave 3 / D3.2).
pub(super) const TASK_SHELL_COMMANDS: &[&str] = &[
    "environment_task_shell_exec",
    "environment_task_shell_release",
    "environment_task_shell_cancel",
];

/// Resolve and validate `workspace_path` and `cwd` for `environment_task_shell_exec`.
///
/// Desktop local IPC (`device_id == LOCAL_DEVICE` on a non-headless host with no
/// network scope) mirrors `SpawnPolicy::validate_desktop`: the local human owner
/// may run containers against any existing absolute project directory on their
/// machine while still preventing symlink `cwd` escapes outside `workspace_root`.
/// Headless service-plane and remote callers stay strictly confined to
/// `SpawnPolicy::validate_workspace_path` (`workspaces_dir` / `managed_execution_dir`).
fn validate_task_shell_workspace_paths(
    policy: &cognia_external_agent::presets::SpawnPolicy,
    is_desktop_local: bool,
    workspace_path: &str,
    requested_cwd: Option<String>,
) -> Result<(String, String), (StatusCode, Json<RpcError>)> {
    let denied = |violation: cognia_external_agent::presets::PolicyViolation| {
        RpcError::forbidden(format!("task shell denied by policy: {violation}"))
    };
    if let Some(decision) = cognia_external_agent::spawn_authority::execution_admission().filter(|_|
        cognia_companion::deployment::deployment_mode() == cognia_companion::deployment::DeploymentMode::MultiTenant)
    {
        let base = std::env::var_os("COGNIA_WORKSPACE_ROOTS_DIR")
            .ok_or_else(|| tenant_execution_refusal("workspace_root_unconfigured"))?;
        let root = decision.binding.shared_workspace_root(std::path::Path::new(&base))
            .map_err(tenant_execution_refusal)?;
        let requested = std::path::Path::new(workspace_path);
        let cwd = std::path::Path::new(requested_cwd.as_deref().unwrap_or(workspace_path));
        if requested != root || !cwd.starts_with(&root) || !cwd.is_dir()
            || cwd.canonicalize().ok().as_deref() != Some(cwd) {
            return Err(tenant_execution_refusal("workspace_mount_forbidden"));
        }
        return Ok((workspace_path.to_owned(), cwd.to_string_lossy().into_owned()));
    }
    let validate_path = |raw: &str| -> Result<String, (StatusCode, Json<RpcError>)> {
        if is_desktop_local {
            let p = std::path::Path::new(raw);
            if !p.is_absolute() {
                return Err(RpcError::forbidden(format!(
                    "task shell denied by policy: workspace path {raw:?} is not absolute"
                )));
            }
            let canonical = p.canonicalize().map_err(|e| {
                RpcError::forbidden(format!(
                    "task shell denied by policy: path {raw:?} does not resolve: {e}"
                ))
            })?;
            if !canonical.is_dir() {
                return Err(RpcError::forbidden(format!(
                    "task shell denied by policy: path {raw:?} is not a directory"
                )));
            }
            Ok(canonical.display().to_string())
        } else {
            policy.validate_workspace_path(raw).map_err(denied)
        }
    };
    let workspace_root = validate_path(workspace_path)?;
    let cwd = requested_cwd.unwrap_or_else(|| workspace_path.to_string());
    // The command starts under the workspace both as named and once
    // resolved: a symlink inside it cannot lead the cwd out.
    let canonical_cwd = validate_path(&cwd)?;
    if !std::path::Path::new(&cwd).starts_with(workspace_path)
        || !std::path::Path::new(&canonical_cwd).starts_with(&workspace_root)
    {
        return Err(RpcError::forbidden(
            "task shell denied by policy: the cwd is outside its workspace",
        ));
    }
    Ok((workspace_root, cwd))
}

/// Dispatch `environment_task_shell_{exec,release,cancel}` against the
/// installed sandbox pool runtime. Called from both the headless service plane
/// and Desktop local IPC (never from remote device transports).
pub(super) async fn dispatch_task_shell(
    name: &str,
    args: Value,
    host: &dyn RpcHost,
    device_id: &str,
    scope: Option<&str>,
) -> Result<Value, (StatusCode, Json<RpcError>)> {
    match name {
        "environment_task_shell_exec" => {
            let policy = host.remote_spawn_policy().map_err(RpcError::internal)?;
            let is_desktop_local = host.headless().is_none()
                && device_id == super::environment::LOCAL_DEVICE
                && scope.is_none();
            let mut placement: cognia_external_agent::sandbox_routing_backend::SandboxPlacement =
                required(&args, "placement")?;
            let owner: String = required(&args, "owner")?;
            // As for a spawn (ADR-0269 §4): the run's declared origin.
            let origin: cognia_external_agent::spawn_authority::ExecutionOrigin =
                optional(&args, "origin")?.unwrap_or_default();
            let workspace_path: String = required(&args, "workspaceRoot")?;
            let cwd: Option<String> = optional(&args, "cwd")?;
            let argv: Vec<String> = required(&args, "argv")?;
            let mut env: std::collections::BTreeMap<String, String> =
                optional(&args, "env")?.unwrap_or_default();
            let secret_refs: Vec<crate::project_environment::EnvironmentKeyringReference> =
                optional(&args, "secretRefs")?.unwrap_or_default();
            if let Some(decision) = cognia_external_agent::spawn_authority::execution_admission() {
                decision
                    .authorize_inputs(
                        env.keys().map(String::as_str),
                        argv.iter().map(String::as_str),
                        false,
                    )
                    .map_err(tenant_execution_refusal)?;
                placement
                    .stamp(decision, origin)
                    .map_err(tenant_execution_refusal)?;
            } else if cognia_companion::deployment::deployment_mode()
                == cognia_companion::deployment::DeploymentMode::MultiTenant
            {
                return Err(tenant_execution_refusal("execution_isolation_unavailable"));
            } else {
                placement
                    .stamp_origin(origin)
                    .map_err(tenant_execution_refusal)?;
            }
            let stdin: Option<String> = optional(&args, "stdin")?;
            let operation_id: Option<String> = optional(&args, "operationId")?;
            let network = optional(&args, "network")?
                .unwrap_or(cognia_exec_sandbox::types::NetworkPolicy::On);
            let timeout_ms: u64 = required(&args, "timeoutMs")?;
            let max_memory_mib: Option<u32> = optional(&args, "maxMemoryMib")?;
            let max_cpu_ms: Option<u64> = optional(&args, "maxCpuMs")?;
            let (workspace_root, cwd) = validate_task_shell_workspace_paths(
                &policy,
                is_desktop_local,
                &workspace_path,
                cwd,
            )?;
            if let Some(decision) = cognia_external_agent::spawn_authority::execution_admission() {
                if !secret_refs.is_empty() && !decision.has("credential.use") {
                    return Err(tenant_execution_refusal("credential_use_forbidden"));
                }
            }
            // Host-side dereferencing of opaque ProjectEnvironment keyring
            // references (F14): resolved strictly against the canonical
            // workspace authorization ledger and placed underneath explicit
            // `env` (`ProjectEnv < Character < Session`). Plaintext secrets
            // never leave this Host process or enter renderer state.
            for reference in secret_refs {
                if !env.contains_key(&reference.variable) {
                    let (secret, _rev) = cognia_secrets::project_secrets::resolve_for_workspace(
                        std::path::Path::new(&workspace_root),
                        &reference.keyring_ref,
                    )
                    .map_err(|err| RpcError::forbidden(err.to_string()))?;
                    env.insert(reference.variable, secret);
                }
            }
            let runtime = task_shell_runtime()?;
            let mut fields = serde_json::json!({
                "owner": owner,
                "program": argv.first().cloned().unwrap_or_default(),
                "cwd": cwd,
                "sandbox": placement.audit_fields(),
            });
            let outcome = runtime
                .exec_task_shell(cognia_sandbox_pool::runtime::TaskShellRequest {
                    placement,
                    owner,
                    workspace_root,
                    workspace_path,
                    cwd,
                    argv,
                    env,
                    stdin,
                    network,
                    timeout_ms,
                    operation_id,
                    max_memory_mib,
                    max_cpu_ms,
                })
                .await;
            match &outcome {
                Ok(result) => {
                    fields["exit_code"] = serde_json::json!(result.exit_code);
                    fields["timed_out"] = Value::Bool(result.timed_out);
                    fields["tier"] = Value::String(result.tier.clone());
                    fields["memory_mib"] = serde_json::json!(result.memory_mib);
                    fields["cpu_millis"] = serde_json::json!(result.cpu_millis);
                    fields["timeout_ms"] = serde_json::json!(result.timeout_ms);
                    fields["disk_mib"] = serde_json::json!(result.disk_mib);
                }
                Err(error) => fields["reason"] = Value::String(error.code.clone()),
            }
            cognia_companion::audit::record_async(
                "environment_task_shell",
                device_id,
                scope.unwrap_or(""),
                if outcome.is_ok() { "allow" } else { "deny" },
                fields,
            )
            .await;
            to_json(outcome.map_err(task_shell_error)?)
        }
        "environment_task_shell_release" => {
            let provider: String = required(&args, "provider")?;
            let container_ids: Vec<String> = required(&args, "containerIds")?;
            let removed = task_shell_runtime()?
                .release_task_shell(&provider, &container_ids)
                .await
                .map_err(task_shell_error)?;
            to_json(cognia_sandbox_pool::runtime::TaskShellRelease { removed })
        }
        "environment_task_shell_cancel" => {
            let operation_id: String = required(&args, "operationId")?;
            let cancelled = task_shell_runtime()?
                .cancel_task_shell(&operation_id)
                .await
                .map_err(task_shell_error)?;
            to_json(cognia_sandbox_pool::runtime::TaskShellCancel { cancelled })
        }
        _ => Err((
            StatusCode::NOT_FOUND,
            Json(RpcError::new(
                "command_unknown",
                format!("unknown task shell command: {name}"),
            )),
        )),
    }
}

/// The sandbox pool's runtime control, or the refusal that names the switch.
fn task_shell_runtime() -> Result<
    std::sync::Arc<dyn cognia_sandbox_pool::runtime::SandboxRuntimeControl>,
    (StatusCode, Json<RpcError>),
> {
    cognia_companion::environment_pool::installed()
        .and_then(|pool| pool.runtime)
        .ok_or_else(|| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(RpcError::new(
                    "sandbox_pool_disabled",
                    "task shells need the runtime environment sandbox pool \
                     (COGNIA_SANDBOX_POOL_ENABLED)",
                )),
            )
        })
}

fn task_shell_error(
    error: cognia_external_agent::sandbox_routing_backend::SandboxSpawnError,
) -> (StatusCode, Json<RpcError>) {
    use cognia_external_agent::sandbox_routing_backend::SandboxErrorKind;
    let status = tenant_execution_status(&error.code).unwrap_or(match error.kind {
        SandboxErrorKind::Refused => StatusCode::BAD_REQUEST,
        SandboxErrorKind::Fault => StatusCode::BAD_GATEWAY,
    });
    (status, Json(RpcError::new(error.code, error.message)))
}

fn tenant_execution_status(code: &str) -> Option<StatusCode> {
    match code {
        "execution_isolation_unavailable"
        | "placement_binding_required"
        | "execution_binding_store_unavailable"
        | "execution_binding_store_full" => Some(StatusCode::SERVICE_UNAVAILABLE),
        "placement_binding_client_supplied"
        | "placement_origin_client_supplied"
        | "credential_delivery_refused"
        | "credential_use_forbidden"
        | "workspace_read_forbidden"
        | "execution_request_forbidden"
        | "workspace_mount_forbidden"
        | "workspace_unresolved"
        | "workspace_root_claimed"
        | "workspace_root_unconfigured" => Some(StatusCode::FORBIDDEN),
        "agent_not_found" => Some(StatusCode::NOT_FOUND),
        "agent_exited" => Some(StatusCode::CONFLICT),
        _ => None,
    }
}

fn tenant_execution_refusal(code: &str) -> (StatusCode, Json<RpcError>) {
    (
        tenant_execution_status(code).unwrap_or(StatusCode::FORBIDDEN),
        Json(RpcError::new(code, code)),
    )
}

fn spawn_execution_error(message: String) -> (StatusCode, Json<RpcError>) {
    if let Some((code, _)) = message.split_once(':') {
        if let Some(status) = tenant_execution_status(code) {
            return (status, Json(RpcError::new(code, message.clone())));
        }
    }
    RpcError::internal(message)
}

fn placement_matches_binding(
    info: &Value,
    binding: &cognia_external_agent::spawn_authority::PlacementBinding,
) -> bool {
    info.pointer("/placement/kind").and_then(Value::as_str) == Some("sandbox")
        && info.pointer("/placement/binding") == Some(&serde_json::json!(binding))
}

/// Capture Host lifecycle authority at spawn: exit readers do not inherit
/// request task-locals. Cleanup compares the exact execution generation.
struct BindingEmitter {
    inner: std::sync::Arc<dyn cognia_external_agent::exec_backend::AgentEventEmitter>,
    directory: std::path::PathBuf,
    binding: cognia_external_agent::spawn_authority::PlacementBinding,
    agent_id: String,
    exited: std::sync::Arc<std::sync::atomic::AtomicBool>,
    runtime: tokio::runtime::Handle,
    // P6d capture audience before leaving request task-locals.
    person_bus: Option<std::sync::Arc<cognia_companion::event_bus::EventBus>>,
    person_reason: std::sync::Arc<parking_lot::RwLock<Option<String>>>,
}

// Runtime operations still address agent ids. Hold this async lock from
// binding validation through control/creation/rollback, so an old request
// cannot act on a replacement. Weak entries are pruned on every acquisition.
fn execution_lifecycle_lock(id: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    cognia_companion::host_surface_gate::person_execution_run_lock(id)
}
impl cognia_external_agent::exec_backend::AgentEventEmitter for BindingEmitter {
    fn emit(&self, channel: &str, mut payload: Value) {
        if matches!(
            channel,
            "external-agent://state-change" | "external-agent://exit"
        ) {
            if let Some(reason) = self.person_reason.read().as_ref() {
                payload["reason"] = serde_json::json!(reason);
            } else if let Some(reason) =
                cognia_companion::host_surface_gate::run_stop_reason(&self.agent_id)
            {
                // A run the Host stopped because its placer lost the
                // workspace (ADR-0253 §3).
                payload["reason"] = serde_json::json!(reason);
            }
        }
        if channel == cognia_external_agent::exec_backend::EXIT_CHANNEL
            && payload.get("agentId").and_then(Value::as_str) == Some(self.agent_id.as_str())
        {
            self.exited.store(true, std::sync::atomic::Ordering::SeqCst);
            cognia_companion::host_surface_gate::forget_run_stop_reason(&self.agent_id);
            cognia_companion::host_surface_gate::person_execution_lease_revoke(
                &self.agent_id,
                &self.binding,
            );
            let directory = self.directory.clone();
            let binding = self.binding.clone();
            let id = self.agent_id.clone();
            self.runtime.spawn_blocking(move || {
                if let Err(problem) = cognia_companion::host_surface_gate::forget_execution_record(
                    &directory,
                    "spawn_external_agent",
                    &id,
                    &binding,
                ) {
                    log::warn!("execution binding exit cleanup failed: {}", problem.code);
                }
            });
        }
        if let Some(bus) = &self.person_bus {
            if let Some(person) =
                cognia_companion::host_surface_gate::person_execution_owner(&self.binding)
            {
                cognia_companion::person_chat::person_publish_to(bus, channel, &payload, &person);
            }
        } else {
            self.inner.emit(channel, payload);
        }
    }
}

/// P6d bounded watchdog. A completed run never retains a timer beyond one
/// interval. The partition and generation fences protect replacement runs.
/// Fresh standing renewal starts at bind time and runs independently of
/// disk checks. Revocation wakes the watchdog to stop the exact generation,
/// and so does the end of the brain that started the run: nobody else reads
/// the run or stops it when it goes idle.
fn person_start_watchdog(
    root: std::path::PathBuf,
    id: String,
    binding: cognia_external_agent::spawn_authority::PlacementBinding,
    backend: std::sync::Arc<dyn cognia_external_agent::exec_backend::ExecBackend>,
    emitter: std::sync::Arc<dyn cognia_external_agent::exec_backend::AgentEventEmitter>,
    exited: std::sync::Arc<std::sync::atomic::AtomicBool>,
    reason: std::sync::Arc<parking_lot::RwLock<Option<String>>>,
    brain: cognia_companion::person_partition::CallerBrain,
) {
    person_watchdog_with_interval(
        root,
        id,
        binding,
        backend,
        emitter,
        exited,
        reason,
        brain,
        cognia_companion::auth_lease::RUN_AUTH_RENEW_INTERVAL,
    );
}

fn person_watchdog_with_interval(
    root: std::path::PathBuf,
    id: String,
    binding: cognia_external_agent::spawn_authority::PlacementBinding,
    backend: std::sync::Arc<dyn cognia_external_agent::exec_backend::ExecBackend>,
    emitter: std::sync::Arc<dyn cognia_external_agent::exec_backend::AgentEventEmitter>,
    exited: std::sync::Arc<std::sync::atomic::AtomicBool>,
    reason: std::sync::Arc<parking_lot::RwLock<Option<String>>>,
    brain: cognia_companion::person_partition::CallerBrain,
    interval: std::time::Duration,
) {
    let mut revocations = cognia_companion::standing::authority().revocations();
    tokio::spawn(async move {
        // Wakes the loop once; a failed stop is then retried on the interval.
        let mut brain_gone = false;
        loop {
            tokio::select! {
                () = tokio::time::sleep(interval) => {}
                _ = revocations.changed() => {}
                () = brain.gone(), if !brain_gone => brain_gone = true,
            }
            if exited.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            let Some(person) =
                cognia_companion::host_surface_gate::person_execution_owner(&binding)
            else {
                break;
            };
            let _partition =
                cognia_companion::host_surface_gate::person_execution_lock(&person.local_account_id)
                    .lock_owned()
                    .await;
            let _run = execution_lifecycle_lock(&id).lock_owned().await;
            let Ok(info) = backend.get_info(&id).await else {
                break;
            };
            if !placement_matches_binding(&info, &binding) {
                break;
            }
            use cognia_external_agent::process::ExternalAgentProcessState::{Failed, Stopped};
            if matches!(backend.status(&id).await, None | Some(Stopped | Failed)) {
                break;
            }
            let path = root.clone();
            let measured = tokio::task::spawn_blocking(move || {
                let max = cognia_external_agent::person_workspace::person_workspace_max_bytes()
                    .map_err(|_| "person_workspace_unavailable")?;
                let used = cognia_external_agent::person_workspace::person_workspace_usage(
                    &path,
                    cognia_external_agent::person_workspace::PERSON_WORKSPACE_ENTRY_LIMIT,
                )
                .map_err(|error| error.code())?;
                Ok::<_, &'static str>((used, max))
            })
            .await
            .unwrap_or(Err("person_workspace_unavailable"));
            let revoked = cognia_companion::standing::authority()
                .revocation(&cognia_companion::host_surface_gate::Person {
                    org: person.org_id.clone(),
                    user: person.user_id.clone(),
                })
                .map(|_| cognia_companion::standing::REVOKED_DURING_RUN.to_owned());
            let violation = reason
                .read()
                .clone()
                .or(revoked)
                .or_else(|| {
                    (!brain.is_alive()).then(|| {
                        cognia_companion::person_partition::PERSON_BRAIN_STOPPED.to_owned()
                    })
                })
                .or_else(|| match measured {
                    Ok((used, max)) if used > max => {
                        Some("person_workspace_quota_exceeded".to_owned())
                    }
                    Err(code) => Some(code.to_owned()),
                    _ => None,
                })
                .or_else(|| {
                    (!cognia_companion::host_surface_gate::person_execution_lease_refresh(
                        &id, &binding,
                    ))
                    .then(|| "credential_delivery_refused".to_owned())
                });
            if let Some(code) = violation {
                cognia_companion::host_surface_gate::person_execution_lease_revoke(&id, &binding);
                let audited = match code.as_str() {
                    cognia_companion::standing::REVOKED_DURING_RUN => Some("person_run_revoked"),
                    cognia_companion::person_partition::PERSON_BRAIN_STOPPED => {
                        Some("person_run_ended")
                    }
                    _ => None,
                };
                if let Some(event) = audited.filter(|_| reason.read().is_none()) {
                    cognia_companion::audit::record_async(
                        event,
                        &format!("brain-{}", person.local_account_id),
                        "person-brain",
                        "deny",
                        serde_json::json!({"accountId":person.local_account_id,"agentId":id,
                            "kind":"sandboxed","code":code}),
                    )
                    .await;
                }
                *reason.write() = Some(code.clone());
                emitter.emit(
                    cognia_external_agent::exec_backend::STATE_CHANGE_CHANNEL,
                    serde_json::json!({"agentId":id,"state":"Stopping","reason":code}),
                );
                match tokio::time::timeout(std::time::Duration::from_secs(10), async {
                    backend.kill(&id).await?;
                    use cognia_external_agent::process::ExternalAgentProcessState::{
                        Failed, Stopped,
                    };
                    while !matches!(backend.status(&id).await, None | Some(Stopped | Failed)) {
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    }
                    Ok::<_, String>(())
                })
                .await
                {
                    Ok(Ok(())) => break,
                    _ => log::warn!("person quota kill pending for {id}"),
                }
            }
        }
        cognia_companion::host_surface_gate::person_execution_lease_revoke(&id, &binding);
    });
}

fn langfuse_account(tenant_id: Option<&str>) -> Result<&str, (StatusCode, Json<RpcError>)> {
    tenant_id.ok_or_else(|| RpcError::forbidden("Langfuse requires an authenticated account"))
}

fn map_langfuse_ingest_error(detail: String) -> (StatusCode, Json<RpcError>) {
    if detail.contains("rate limit") {
        return RpcError::rate_limited(60);
    }
    if detail.contains("disabled for this account")
        || detail.contains("credentials are not configured")
    {
        return RpcError::forbidden(detail);
    }
    if detail.starts_with("Langfuse trace export")
        || detail.starts_with("Langfuse endpoint DNS")
        || detail.starts_with("Langfuse client build")
    {
        return RpcError::service_unavailable(detail);
    }
    RpcError::validation_failed(detail)
}

/// The workflow state of whichever host is answering: the desktop's managed
/// `WorkflowState`, or the one `HeadlessServices` opened for cognia-server.
///
/// Both hosts run the same cron daemon, webhook router, file-watch daemon and
/// run-state mirror; what differed was only who could reach them. The desktop
/// renderer invokes the Tauri commands directly, and the headless Node backend has no
/// `invoke`, so until these arms existed its `tauri-bridge.ts` dropped every
/// call on the floor and cognia-server ran daemons nobody registered with.
/// The desktop's computer-use runtime, or the historical per-arm
/// `503 headless_unsupported` on a host that has none.
fn host_automation<'a>(
    host: &'a dyn crate::rpc_host::RpcHost,
    name: &str,
) -> Result<crate::rpc_host::HostAutomation<'a>, (StatusCode, Json<RpcError>)> {
    host.automation()
        .ok_or_else(|| RpcError::headless_unsupported(name))
}

pub(super) fn workflow_state(
    host: &dyn crate::rpc_host::RpcHost,
) -> Result<&cognia_scheduling::workflow::WorkflowState, (StatusCode, Json<RpcError>)> {
    host.workflow_state().ok_or_else(|| {
        RpcError::service_unavailable("workflow state is not managed yet".to_string())
    })
}

pub(super) async fn dispatch(
    name: &str,
    args: Value,
    state: &SharedState,
    host: &dyn crate::rpc_host::RpcHost,
    device_id: &str,
    tenant_id: Option<&str>,
    scope: Option<&str>,
) -> Result<Value, (StatusCode, Json<RpcError>)> {
    let _ = (state, host, device_id, tenant_id, scope);
    // All execution controls share purge's partition fence.
    let person = if scope == Some("person-brain") {
        Some(crate::person_execution::person_caller(
            scope, tenant_id, name,
        )?)
    } else {
        None
    };
    let _person_execution = match &person {
        Some(person) => Some(
            cognia_companion::host_surface_gate::person_execution_lock(&person.local_account_id)
                .lock_owned()
                .await,
        ),
        None => None,
    };
    if let Some(person) = &person {
        crate::person_execution::person_caller(scope, tenant_id, name)?;
        if cognia_external_agent::spawn_authority::execution_admission()
            .as_ref()
            .and_then(|decision| {
                cognia_companion::host_surface_gate::person_execution_owner(&decision.binding)
            })
            .as_ref()
            != Some(person)
        {
            return Err(crate::person_model::person_forbidden());
        }
        if name == "spawn_external_agent" && !host.exec_backend().routes_sandboxes() {
            return Err(tenant_execution_refusal("execution_isolation_unavailable"));
        }
    }
    // Read under the partition fence: a spawn that waited there may find the
    // brain that asked for it gone, and nobody left to use the run.
    let person_brain = match &person {
        Some(person) if name == "spawn_external_agent" => Some(
            cognia_companion::person_partition::caller_brain(&person.local_account_id).ok_or_else(
                || crate::person_model::person_partition_refusal("person_brain_stopping"),
            )?,
        ),
        _ => None,
    };
    let _execution_lifecycle = if cognia_external_agent::spawn_authority::execution_admission()
        .is_some()
        || matches!(
            name,
            "get_external_agent_status" | "kill_external_agent" | "send_to_external_agent"
        ) {
        let id = if name == "spawn_external_agent" {
            args.pointer("/config/id")
                .and_then(Value::as_str)
                .map(str::to_owned)
        } else if matches!(
            name,
            "send_to_external_agent" | "kill_external_agent" | "get_external_agent_status"
        ) {
            Some(required_aliased::<String>(&args, "agent_id", "agentId")?)
        } else {
            None
        };
        match id {
            Some(id) => Some(execution_lifecycle_lock(&id).lock_owned().await),
            None => None,
        }
    } else {
        None
    };
    // Operator controls also take the run fence before checking ownership:
    // a person spawn may still be installing this id when the request arrives.
    if matches!(
        name,
        "get_external_agent_status" | "kill_external_agent" | "send_to_external_agent"
    ) && person.is_none()
    {
        let id: String = required_aliased(&args, "agent_id", "agentId")?;
        if let Ok(info) = host.exec_backend().get_info(&id).await {
            if info.pointer("/placement/binding").cloned()
                .and_then(|binding| serde_json::from_value::<cognia_external_agent::spawn_authority::PlacementBinding>(binding).ok())
                .and_then(|binding| cognia_companion::host_surface_gate::person_execution_owner(&binding)).is_some() {
                return Err(crate::person_model::person_forbidden());
            }
        }
    }
    if let Some(person) = &person {
        cognia_companion::host_surface_gate::person_execution_standing(person)
            .await
            .map_err(|p| (p.status_code(), Json(RpcError::new(p.code, p.detail))))?;
    }
    if matches!(
        name,
        "send_to_external_agent" | "kill_external_agent" | "get_external_agent_status"
    ) {
        if let Some(decision) = cognia_external_agent::spawn_authority::execution_admission() {
            let agent_id: String = required_aliased(&args, "agent_id", "agentId")?;
            if person.is_none() {
                cognia_companion::host_surface_gate::recheck_device_control(
                    name, device_id, tenant_id, scope, &decision.binding,
                ).await.map_err(|p| (p.status_code(), Json(RpcError::new(p.code, p.detail))))?;
            }
            let status = host.exec_backend().status(&agent_id).await;
            if matches!(
                status,
                None | Some(
                    cognia_external_agent::process::ExternalAgentProcessState::Stopped
                        | cognia_external_agent::process::ExternalAgentProcessState::Failed
                )
            ) {
                // ADR-0253 G16: a member asking about its own run after it
                // ended gets the run's end, not a permission refusal. Read the
                // owner before the binding is forgotten; a run the backend no
                // longer knows, or one this member does not own, is not found.
                let owned_end = match (&person, status) {
                    (Some(person), Some(end)) => host
                        .exec_backend()
                        .get_info(&agent_id)
                        .await
                        .ok()
                        .and_then(|info| info.pointer("/placement/binding").cloned())
                        .and_then(|binding| {
                            serde_json::from_value::<
                                cognia_external_agent::spawn_authority::PlacementBinding,
                            >(binding)
                            .ok()
                        })
                        .and_then(|binding| {
                            cognia_companion::host_surface_gate::person_execution_owner(&binding)
                        })
                        .filter(|owner| owner == person)
                        .map(|_| end),
                    _ => None,
                };
                cognia_companion::host_surface_gate::forget_execution_binding(
                    state, name, &agent_id,
                )
                .await
                .map_err(|problem| {
                    (
                        problem.status_code(),
                        Json(RpcError::new(problem.code, problem.detail)),
                    )
                })?;
                if person.is_some() {
                    return match (name, owned_end) {
                        ("get_external_agent_status", Some(end)) => {
                            Ok(Value::String(format!("{end:?}")))
                        }
                        // Stopping a run that already ended is done.
                        ("kill_external_agent", Some(_)) => Ok(Value::Null),
                        (_, Some(_)) => Err(tenant_execution_refusal("agent_exited")),
                        (_, None) => Err(tenant_execution_refusal("agent_not_found")),
                    };
                }
                return Err(tenant_execution_refusal("workspace_unresolved"));
            }
            let info = host
                .exec_backend()
                .get_info(&agent_id)
                .await
                .map_err(|_| tenant_execution_refusal("placement_binding_required"))?;
            if let Some(person) = &person {
                let owner = info
                    .pointer("/placement/binding")
                    .cloned()
                    .and_then(|value| {
                        serde_json::from_value::<
                            cognia_external_agent::spawn_authority::PlacementBinding,
                        >(value)
                        .ok()
                    })
                    .and_then(|binding| {
                        cognia_companion::host_surface_gate::person_execution_owner(&binding)
                    });
                if owner.as_ref() != Some(person) {
                    return Err(crate::person_model::person_forbidden());
                }
            }
            if !placement_matches_binding(&info, &decision.binding) {
                return Err(tenant_execution_refusal("execution_isolation_unavailable"));
            }
            if decision
                .workspace_read_only()
                .map_err(tenant_execution_refusal)?
                && info
                    .pointer("/placement/workspaceReadOnly")
                    .and_then(Value::as_bool)
                    != Some(true)
            {
                return Err(tenant_execution_refusal("workspace_mount_forbidden"));
            }
        }
    }
    if matches!(
        name,
        "send_to_external_agent" | "kill_external_agent" | "get_external_agent_status"
    ) && cognia_external_agent::spawn_authority::execution_admission().is_none()
    {
        let agent_id: String = required_aliased(&args, "agent_id", "agentId")?;
        super::gateway_plane::authorize_task_agent_control(host, device_id, &agent_id).await?;
        if cognia_companion::environment_pool::installed()
            .and_then(|pool| pool.runtime)
            .and_then(|runtime| runtime.agent_origin_allowed(&agent_id, device_id))
            == Some(false)
        {
            return Err(RpcError::forbidden(
                "Sandbox agent belongs to another device",
            ));
        }
    }
    let result = match name {
        // ── Browser device socket (ADR-0228 §5–§6) ───────────────────────────
        // The brain's agent-mode gate, `ExtensionBrowserEngine` and status
        // notifier. Service scope only: a paired device never drives another
        // device's browser. `browser.drive` and the Browser Access switch are
        // checked again inside `call` for every operation.
        "companion_browser_extension_status" => {
            let browser: String = required_aliased(&args, "device_id", "deviceId")?;
            to_json(cognia_companion::ws_browser_companion::rpc_device_status(
                &browser,
            ))
        }

        // Split by effect (`ws_browser_companion::READ_OPERATIONS`): a look
        // is a read the ledger never stores, an action keeps its receipt so a
        // retry is not run twice.
        "companion_browser_extension_read" | "companion_browser_extension_call" => {
            let browser: String = required_aliased(&args, "device_id", "deviceId")?;
            let operation: String = required(&args, "operation")?;
            let operation_args = optional::<Value>(&args, "args")?
                .unwrap_or_else(|| Value::Object(Default::default()));
            let timeout_ms: Option<u64> = optional_aliased(&args, "timeout_ms", "timeoutMs")?;
            if name == "companion_browser_extension_read" {
                cognia_companion::ws_browser_companion::rpc_read(
                    &browser,
                    &operation,
                    operation_args,
                    timeout_ms,
                )
                .await
            } else {
                cognia_companion::ws_browser_companion::rpc_call(
                    &browser,
                    &operation,
                    operation_args,
                    timeout_ms,
                )
                .await
            }
        }

        "companion_browser_extension_notify" => {
            let browser: String = required_aliased(&args, "device_id", "deviceId")?;
            cognia_companion::ws_browser_companion::rpc_notify_status(&browser);
            Ok(Value::Null)
        }

        // ── Headless external-agent execution plane (ADR-0059 R11) ───────────
        // Service-scope only (gated above + in rpc_handler); every decision
        // is written to the audit log. The spawn request must clear the
        // SpawnPolicy preset allowlist before it touches the exec backend.
        "spawn_external_agent" => {
            if person.is_some() && args.pointer("/config/sandbox").is_some() {
                return Err(crate::person_execution::person_refusal(
                    StatusCode::FORBIDDEN,
                    "placement_client_supplied",
                ));
            }
            let policy = host.remote_spawn_policy().map_err(RpcError::internal)?;
            let mut config: cognia_external_agent::process::ExternalAgentSpawnConfig =
                required(&args, "config")?;
            // ADR-0269 §4: the start's origin as its door declared it. On a
            // multi-user Host the gate already refused a declaration from a
            // caller other than a person's brain; absent, the start is derived.
            let origin: cognia_external_agent::spawn_authority::ExecutionOrigin =
                optional(&args, "origin")?.unwrap_or_default();
            let person_runtime = if person.is_some() {
                Some(required::<String>(&args, "runtimeId")?)
            } else {
                None
            };
            let (person_workspace, person_gateway, mut person_lease) =
                match (&person, &person_runtime) {
                    (Some(person), Some(runtime)) => {
                        let (root, gateway, lease) = crate::person_execution::person_prepare_spawn(
                            person,
                            runtime,
                            policy.clone(),
                            &mut config,
                            host,
                        )
                        .await?;
                        (Some(root), Some(gateway), Some(lease))
                    }
                    _ => (None, None, None),
                };
            if let Some(decision) = cognia_external_agent::spawn_authority::execution_admission() {
                decision
                    .authorize_inputs(
                        config.env.keys().map(String::as_str),
                        config.args.iter().map(String::as_str),
                        false,
                    )
                    .map_err(tenant_execution_refusal)?;
                if config
                    .sandbox
                    .as_ref()
                    .and_then(|placement| placement.workspace())
                    .is_some_and(|workspace| workspace.credential.is_some())
                    && !decision.has("credential.use")
                {
                    return Err(tenant_execution_refusal("credential_use_forbidden"));
                }
                config
                    .sandbox
                    .as_mut()
                    .ok_or_else(|| tenant_execution_refusal("execution_isolation_unavailable"))?
                    .stamp(decision, origin)
                    .map_err(tenant_execution_refusal)?;
            } else if cognia_companion::deployment::deployment_mode()
                == cognia_companion::deployment::DeploymentMode::MultiTenant
            {
                return Err(tenant_execution_refusal("execution_isolation_unavailable"));
            } else if let Some(placement) = config.sandbox.as_mut() {
                placement
                    .stamp_origin(origin)
                    .map_err(tenant_execution_refusal)?;
            }
            let mut gateway_authority = if person.is_some() {
                person_gateway
            } else {
                super::gateway_plane::authorize_task_spawn(
                    state,
                    host,
                    device_id,
                    tenant_id,
                    scope,
                    &mut config,
                )?
            };
            let delivery_source_declaration = config
                .env
                .remove(cognia_external_agent::spawn_authority::DELIVERY_SOURCE_ENV);
            let mut summary = serde_json::json!({
                "agent_id": config.id,
                "command": config.command,
                "args": config.args,
            });
            // A runtime environment request (ADR-0182), as claimed. Absent
            // for a spawn without one, so those lines are unchanged.
            if let Some(placement) = config.sandbox.as_ref() {
                summary["sandbox"] = placement.audit_fields();
            }
            match policy.validate(config) {
                Err(violation) => {
                    let mut fields = summary;
                    fields["reason"] = Value::String(violation.to_string());
                    cognia_companion::audit::record_async(
                        "external_agent_spawn",
                        device_id,
                        scope.unwrap_or(""),
                        "deny",
                        fields,
                    )
                    .await;
                    Err(RpcError::forbidden(format!(
                        "spawn denied by policy: {violation}"
                    )))
                }
                Ok(validated) => {
                    let mut fields = summary;
                    fields["cwd"] = Value::String(validated.config.cwd.clone().unwrap_or_default());
                    fields["dropped_env_keys"] =
                        serde_json::to_value(&validated.dropped_env_keys).unwrap_or(Value::Null);
                    cognia_companion::audit::record_async(
                        "external_agent_spawn",
                        device_id,
                        scope.unwrap_or(""),
                        "allow",
                        fields,
                    )
                    .await;
                    // Confinement is the host's business: the desktop wraps the
                    // child in its sandbox host exactly as the local Tauri
                    // command does; the container relies on its ExecBackend.
                    // One backend for both steps: the desktop's sandbox router
                    // can be installed between two reads (ADR-0221).
                    let backend = host.exec_backend();
                    let mut hardened = host
                        .harden_spawn_config(validated.config, backend.as_ref())
                        .map_err(RpcError::internal)?;
                    let admitted_cwd = hardened.cwd.clone().unwrap_or_default();
                    if cognia_external_agent::spawn_authority::execution_admission().is_some()
                        && admitted_cwd.is_empty()
                    {
                        return Err(tenant_execution_refusal("workspace_unresolved"));
                    }
                    cognia_companion::host_surface_gate::authorize_execution_mount(
                        state,
                        &admitted_cwd,
                    )
                    .await
                    .map_err(|problem| {
                        (
                            problem.status_code(),
                            Json(RpcError::new(problem.code, problem.detail)),
                        )
                    })?;
                    if let Some(declaration) = delivery_source_declaration {
                        hardened.env.insert(
                            cognia_external_agent::spawn_authority::DELIVERY_SOURCE_ENV.into(),
                            declaration,
                        );
                        let authority = gateway_authority.as_mut().ok_or_else(|| {
                            RpcError::forbidden("delivery_source_gateway_required")
                        })?;
                        let owner = if let Some(tenant) = tenant_id {
                            cognia_companion::host_identity::namespace_for_tenant(tenant)
                        } else if cognia_companion::jwt::is_service_scope(scope) {
                            cognia_companion::host_identity::current()
                                .ok()
                                .and_then(|binding| {
                                    cognia_companion::host_identity::namespace_for_tenant(
                                        &binding.remote_tenant_id,
                                    )
                                })
                        } else {
                            None
                        }
                        .ok_or_else(|| RpcError::forbidden("delivery_source_account_required"))?;
                        let directory = host.cognia_data_dir().map_err(RpcError::internal)?;
                        let task = authority.task_id.clone();
                        let device = authority
                            .device_id
                            .clone()
                            .unwrap_or_else(|| device_id.to_owned());
                        let (config, source) = tokio::task::spawn_blocking(move || {
                            let host_id = crate::deployment_id::resolve(&directory)?;
                            let source = crate::delivery_admission::consume(
                                &directory,
                                &owner,
                                &host_id,
                                &device,
                                &task,
                                &mut hardened,
                            )?;
                            Ok::<_, String>((hardened, source))
                        })
                        .await
                        .map_err(|_| RpcError::internal("delivery_source_admission_failed".into()))?
                        .map_err(RpcError::forbidden)?;
                        hardened = config;
                        authority.delivery_source = source;
                        if !(authority.authorized)() {
                            return Err(RpcError::forbidden("delivery_source_authority_revoked"));
                        }
                    }
                    let mut emitter = host.agent_event_emitter();
                    let person_reason = std::sync::Arc::new(parking_lot::RwLock::new(None));
                    let exited = if let Some(decision) =
                        cognia_external_agent::spawn_authority::execution_admission()
                    {
                        let exited = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                        let directory =
                            state.runtime.execution_binding_root(state).ok_or_else(|| {
                                tenant_execution_refusal("execution_binding_store_unavailable")
                            })?;
                        emitter = std::sync::Arc::new(BindingEmitter {
                            inner: emitter,
                            directory,
                            binding: decision.binding,
                            agent_id: hardened.id.clone(),
                            exited: exited.clone(),
                            runtime: tokio::runtime::Handle::current(),
                            person_bus: person.as_ref().map(|_| state.event_bus.clone()),
                            person_reason: person_reason.clone(),
                        });
                        Some(exited)
                    } else {
                        None
                    };
                    let person_emitter = emitter.clone();
                    let spawned = cognia_external_agent::spawn_authority::with_remote_origin(
                        device_id,
                        cognia_external_agent::spawn_authority::with_gateway(
                            gateway_authority,
                            cognia_external_agent::exec_backend::spawn_with_events(
                                backend.as_ref(),
                                emitter,
                                hardened,
                            ),
                        ),
                    )
                    .await
                    .map_err(spawn_execution_error)?;
                    if let Err(problem) =
                        cognia_companion::host_surface_gate::persist_execution_binding(
                            state,
                            name,
                            &args,
                            &admitted_cwd,
                        )
                        .await
                    {
                        let cleanup = backend.kill(&spawned).await;
                        let detail = match cleanup {
                            Ok(()) => problem.detail.clone(),
                            Err(error) => {
                                format!("{}; sandbox cleanup failed: {error}", problem.detail)
                            }
                        };
                        return Err((
                            problem.status_code(),
                            Json(RpcError::new(problem.code, detail)),
                        ));
                    }
                    // A short-lived process may exit before its create call
                    // persists the record. Its early callback then had no row.
                    if exited
                        .as_ref()
                        .is_some_and(|exited| exited.load(std::sync::atomic::Ordering::SeqCst))
                    {
                        cognia_companion::host_surface_gate::forget_execution_binding(
                            state, name, &spawned,
                        )
                        .await
                        .map_err(|problem| {
                            (
                                problem.status_code(),
                                Json(RpcError::new(problem.code, problem.detail)),
                            )
                        })?;
                    }
                    if let (Some(root), Some(exited), Some(decision), Some(brain)) = (
                        person_workspace,
                        exited,
                        cognia_external_agent::spawn_authority::execution_admission(),
                        person_brain,
                    ) {
                        person_start_watchdog(
                            root,
                            spawned.clone(),
                            decision.binding,
                            backend,
                            person_emitter,
                            exited,
                            person_reason,
                            brain,
                        );
                    }
                    if let Some(lease) = &mut person_lease {
                        lease.commit();
                    }
                    Ok(Value::String(spawned))
                }
            }
        }

        "send_to_external_agent" => {
            let agent_id: String = required_aliased(&args, "agent_id", "agentId")?;
            let message: String = required(&args, "message")?;
            cognia_companion::audit::record_async(
                "external_agent_send",
                device_id,
                scope.unwrap_or(""),
                "allow",
                serde_json::json!({ "agent_id": agent_id, "bytes": message.len() }),
            )
            .await;
            host.exec_backend()
                .send(&agent_id, &message)
                .await
                .map(|_| Value::Null)
                .map_err(RpcError::internal)
        }

        "kill_external_agent" => {
            let agent_id: String = required_aliased(&args, "agent_id", "agentId")?;
            cognia_companion::audit::record_async(
                "external_agent_kill",
                device_id,
                scope.unwrap_or(""),
                "allow",
                serde_json::json!({ "agent_id": agent_id }),
            )
            .await;
            host.exec_backend()
                .kill(&agent_id)
                .await
                .map_err(RpcError::internal)?;
            if let Some(decision) = cognia_external_agent::spawn_authority::execution_admission() {
                cognia_companion::host_surface_gate::person_execution_lease_revoke(
                    &agent_id,
                    &decision.binding,
                );
            }
            cognia_companion::host_surface_gate::forget_execution_binding(state, name, &agent_id)
                .await
                .map_err(|problem| {
                    (
                        problem.status_code(),
                        Json(RpcError::new(problem.code, problem.detail)),
                    )
                })?;
            Ok(Value::Null)
        }

        "external_agent_delete_gateway_task" => {
            let task_id: String = required_aliased(&args, "task_id", "taskId")?;
            let backend = host.exec_backend();
            crate::delivery_admission::delete_with_source_fence(
                async {
                    cognia_external_agent::gateway_task::authorize_gateway_task_deletion(
                        &task_id,
                        backend.as_ref(),
                        (!cognia_companion::jwt::is_service_scope(scope)).then_some(device_id),
                    )
                    .await
                    .map_err(RpcError::internal)
                },
                async {
                    let directory = host.cognia_data_dir().map_err(RpcError::internal)?;
                    let source_store =
                        cognia_sandbox_pool::provenance::SourceStore::new(&directory);
                    let reader = source_store.clone();
                    let task = task_id.clone();
                    let has_source = tokio::task::spawn_blocking(move || reader.has_task(&task))
                        .await
                        .map_err(|_| RpcError::internal("delivery_source_unavailable".into()))?
                        .map_err(RpcError::internal)?;
                    if !has_source {
                        return Ok(());
                    }
                    let owner = if let Some(tenant) = tenant_id {
                        cognia_companion::host_identity::namespace_for_tenant(tenant)
                    } else if cognia_companion::jwt::is_service_scope(scope) {
                        cognia_companion::host_identity::current()
                            .ok()
                            .and_then(|binding| {
                                cognia_companion::host_identity::namespace_for_tenant(
                                    &binding.remote_tenant_id,
                                )
                            })
                    } else {
                        None
                    }
                    .ok_or_else(|| RpcError::forbidden("delivery_source_account_required"))?;
                    let task = task_id.clone();
                    let device = (!cognia_companion::jwt::is_service_scope(scope))
                        .then(|| device_id.to_owned());
                    tokio::task::spawn_blocking(move || {
                        let host_id = crate::deployment_id::resolve(&directory)?;
                        source_store.revoke_owned_task(&owner, &host_id, &task, device.as_deref())
                    })
                    .await
                    .map_err(|_| RpcError::internal("delivery_source_revocation_failed".into()))?
                    .map_err(RpcError::forbidden)
                },
                async {
                    let directory = host.cognia_data_dir().map_err(RpcError::internal)?;
                    let owner = tenant_id
                        .and_then(cognia_companion::host_identity::namespace_for_tenant)
                        .or_else(|| {
                            (cognia_companion::jwt::is_service_scope(scope))
                                .then(|| {
                                    cognia_companion::host_identity::current()
                                        .ok()
                                        .and_then(|b| {
                                            cognia_companion::host_identity::namespace_for_tenant(
                                                &b.remote_tenant_id,
                                            )
                                        })
                                })
                                .flatten()
                        });
                    let root = directory.clone();
                    let host_id =
                        tokio::task::spawn_blocking(move || crate::deployment_id::resolve(&root))
                            .await
                            .map_err(|_| RpcError::internal("delivery_source_unavailable".into()))?
                            .map_err(RpcError::internal)?;
                    let admission = crate::managed_desktops::task_deletion_admission(
                        crate::managed_desktops::Caller {
                            device_id,
                            tenant_id,
                            scope,
                            local: false,
                        },
                        host_id.clone(),
                        owner.clone(),
                    );
                    crate::managed_desktop_results::delete_task_history(
                        &directory,
                        owner,
                        host_id,
                        task_id.clone(),
                        (!cognia_companion::jwt::is_service_scope(scope))
                            .then(|| device_id.to_owned()),
                        admission,
                        cognia_external_agent::gateway_task::delete_gateway_task_for_device(
                            &task_id,
                            backend.as_ref(),
                            (!cognia_companion::jwt::is_service_scope(scope)).then_some(device_id),
                        ),
                    )
                    .await
                    .map_err(RpcError::internal)
                },
            )
            .await?;
            cognia_companion::audit::record_async(
                "external_agent_gateway_task_deleted",
                device_id,
                scope.unwrap_or(""),
                "allow",
                serde_json::json!({ "task_id": task_id }),
            )
            .await;
            Ok(Value::Null)
        }

        "get_external_agent_status" => {
            let agent_id: String = required_aliased(&args, "agent_id", "agentId")?;
            match host.exec_backend().status(&agent_id).await {
                Some(status) => Ok(Value::String(format!("{status:?}"))),
                None => Err(RpcError::internal(format!("Agent {agent_id} not found"))),
            }
        }

        // ── Connector webhook ingress registry (ADR-0059 / R12) ───────────
        // The brain registers its adapters here so the public `/connectors`
        // routes on the front door can verify + forward platform webhooks.
        // ── Host task shells (ADR-0224) ───────────────────────────────────
        // A built-in turn's sandboxed tool command on an always-on Host runs
        // in a retained runtime of the task's environment, never on the Host.
        // Service-only: the brain stamps the placement it resolved; the
        // workspace must clear the same SpawnPolicy rule a spawn's cwd does.
        "environment_task_shell_exec"
        | "environment_task_shell_release"
        | "environment_task_shell_cancel" => {
            if name == "environment_task_shell_exec" &&
                cognia_external_agent::spawn_authority::execution_admission().is_some() {
                let workspace: String = required(&args, "workspaceRoot")?;
                cognia_companion::host_surface_gate::authorize_execution_mount(state, &workspace)
                    .await.map_err(|problem| (problem.status_code(), Json(RpcError::new(problem.code, problem.detail))))?;
            }
            dispatch_task_shell(name, args, host, device_id, scope).await
        }
        "connectors_register" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let adapter_id: String = required(&args, "adapter_id")?;
            let adapter_type: String = required(&args, "adapter_type")?;
            // A plugin connector has no hand-written verifier in
            // `verify_webhook`, so its declared scheme has to survive this
            // arm. Dropping it here would leave the brain, which is the host a
            // plugin connector is most likely to run on, serving an endpoint
            // that refuses everything.
            let verification: Option<
                cognia_connectors::sigverify::declarative::WebhookVerificationSpec,
            > = optional(&args, "verification")?;
            if let Some(spec) = verification.as_ref() {
                // Checked before the row lands, exactly as the Tauri command
                // does. A spec found unusable on the first inbound request is
                // one found after the endpoint has been publicly reachable.
                spec.validate().map_err(|reason| {
                    RpcError::malformed(format!(
                        "adapter {adapter_id} declares an unusable webhook verification: {reason}"
                    ))
                })?;
            }
            services.connectors.inner.lock().registered_adapters.insert(
                adapter_id.clone(),
                cognia_connectors::types::AdapterRegistration {
                    adapter_id,
                    adapter_type,
                    webhook_path: None,
                    verification,
                },
            );
            Ok(Value::Null)
        }

        "connectors_unregister" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let adapter_id: String = required(&args, "adapter_id")?;
            services
                .connectors
                .inner
                .lock()
                .registered_adapters
                .remove(&adapter_id);
            Ok(Value::Null)
        }

        "connectors_list_adapters" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let adapters: Vec<Value> = services
                .connectors
                .inner
                .lock()
                .registered_adapters
                .values()
                .map(|reg| {
                    serde_json::json!({
                        "adapter_id": reg.adapter_id,
                        "adapter_type": reg.adapter_type,
                    })
                })
                .collect();
            Ok(serde_json::json!({ "adapters": adapters }))
        }

        "connectors_runtime_lease_acquire" => {
            let owner_id: String = required_aliased(&args, "owner_id", "ownerId")?;
            let ttl_ms: u64 = required_aliased(&args, "ttl_ms", "ttlMs")?;
            let handoff_aware: bool =
                optional_aliased(&args, "handoff_aware", "handoffAware")?.unwrap_or(false);
            if handoff_aware {
                let outcome = host
                    .connectors_state()
                    .acquire_runtime_lease_outcome(&owner_id, ttl_ms)
                    .map_err(RpcError::validation_failed)?;
                Ok(Value::String(outcome.as_str().to_string()))
            } else {
                // Legacy callers cannot acknowledge a handoff, so their
                // boolean claim is non-preemptive and side-effect free while
                // another owner is live.
                host.connectors_state()
                    .acquire_runtime_lease(&owner_id, ttl_ms)
                    .map(Value::Bool)
                    .map_err(RpcError::validation_failed)
            }
        }

        "connectors_runtime_lease_renew" => {
            let owner_id: String = required_aliased(&args, "owner_id", "ownerId")?;
            let ttl_ms: u64 = required_aliased(&args, "ttl_ms", "ttlMs")?;
            let renewed = host
                .connectors_state()
                .renew_runtime_lease(&owner_id, ttl_ms)
                .map_err(RpcError::validation_failed)?;
            Ok(Value::Bool(renewed))
        }

        "connectors_runtime_lease_release" => {
            let owner_id: String = required_aliased(&args, "owner_id", "ownerId")?;
            let released = host
                .connectors_state()
                .release_runtime_lease(&owner_id)
                .map_err(RpcError::validation_failed)?;
            Ok(Value::Bool(released))
        }

        // ── Workflow mirror, trigger daemons and webhook router ─────────────
        // The `_for_state` bodies the Tauri commands wrap, served to the
        // headless Node backend over the internal plane. Argument names are the
        // Tauri command's, so `lib/workflow/runtime/tauri-bridge.ts` sends one
        // payload shape to both hosts.
        "workflow_register_trigger" => {
            let input: cognia_scheduling::workflow::types::RegisterTriggerInput =
                required(&args, "input")?;
            cognia_scheduling::workflow::commands::workflow_register_trigger_for_state(
                workflow_state(host)?,
                input,
            )
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "workflow_unregister_trigger" => {
            let workflow_id: String = required_aliased(&args, "workflow_id", "workflowId")?;
            let trigger_id: String = required_aliased(&args, "trigger_id", "triggerId")?;
            cognia_scheduling::workflow::commands::workflow_unregister_trigger_for_state(
                workflow_state(host)?,
                workflow_id,
                trigger_id,
            )
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "workflow_file_watch_ack" => {
            let input: cognia_scheduling::workflow::types::FileWatchAckInput =
                required(&args, "input")?;
            cognia_scheduling::workflow::commands::workflow_file_watch_ack_for_state(
                workflow_state(host)?,
                input,
            )
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "workflow_get_webhook_url" => {
            let workflow_id: String = required_aliased(&args, "workflow_id", "workflowId")?;
            let trigger_id: String = required_aliased(&args, "trigger_id", "triggerId")?;
            let url = cognia_scheduling::workflow::commands::workflow_get_webhook_url_for_state(
                workflow_state(host)?,
                workflow_id,
                trigger_id,
            )
            .await
            .map_err(RpcError::internal)?;
            to_json(url)
        }
        "workflow_webhook_respond" => {
            let correlation_id: String =
                required_aliased(&args, "correlation_id", "correlationId")?;
            let status: u16 = required(&args, "status")?;
            let body: String = required(&args, "body")?;
            let headers: Option<std::collections::BTreeMap<String, String>> =
                optional(&args, "headers")?;
            let answered =
                cognia_scheduling::workflow::commands::workflow_webhook_respond_for_state(
                    workflow_state(host)?,
                    correlation_id,
                    status,
                    body,
                    headers,
                )
                .map_err(RpcError::internal)?;
            Ok(Value::Bool(answered))
        }
        "workflow_persist_run_state" => {
            let input: cognia_scheduling::workflow::types::PersistRunStateInput =
                required(&args, "input")?;
            cognia_scheduling::workflow::commands::workflow_persist_run_state_for_state(
                workflow_state(host)?,
                input,
            )
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "workflow_reload_in_flight_runs" => {
            let rows =
                cognia_scheduling::workflow::commands::workflow_reload_in_flight_runs_for_state(
                    workflow_state(host)?,
                )
                .map_err(RpcError::internal)?;
            to_json(rows)
        }
        "workflow_ack_completed" => {
            let run_id: String = required_aliased(&args, "run_id", "runId")?;
            cognia_scheduling::workflow::commands::workflow_ack_completed_for_state(
                workflow_state(host)?,
                run_id,
            )
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "workflow_waitpoint_create" => {
            let waitpoint: cognia_scheduling::workflow::types::WorkflowWaitpointRow =
                required(&args, "waitpoint")?;
            let row = cognia_scheduling::workflow::commands::workflow_waitpoint_create_for_state(
                workflow_state(host)?,
                waitpoint,
            )
            .map_err(RpcError::internal)?;
            to_json(row)
        }
        "workflow_waitpoint_get" => {
            let waitpoint_id: String = required_aliased(&args, "waitpoint_id", "waitpointId")?;
            let row = cognia_scheduling::workflow::commands::workflow_waitpoint_get_for_state(
                workflow_state(host)?,
                waitpoint_id,
            )
            .map_err(RpcError::internal)?;
            to_json(row)
        }
        "workflow_waitpoint_list_pending" => {
            let rows =
                cognia_scheduling::workflow::commands::workflow_waitpoint_list_pending_for_state(
                    workflow_state(host)?,
                )
                .map_err(RpcError::internal)?;
            to_json(rows)
        }
        "workflow_waitpoint_decide" => {
            let input: cognia_scheduling::workflow::types::WorkflowWaitpointDecisionInput =
                required(&args, "input")?;
            let changed =
                cognia_scheduling::workflow::commands::workflow_waitpoint_decide_for_state(
                    workflow_state(host)?,
                    input,
                )
                .map_err(RpcError::internal)?;
            Ok(Value::Bool(changed))
        }
        "workflow_wait_event_persist" => {
            let event: cognia_scheduling::workflow::types::WorkflowWaitEventRow =
                required(&args, "event")?;
            cognia_scheduling::workflow::commands::workflow_wait_event_persist_for_state(
                workflow_state(host)?,
                event,
            )
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "workflow_wait_event_prune" => {
            let now: i64 = required(&args, "now")?;
            let pruned =
                cognia_scheduling::workflow::commands::workflow_wait_event_prune_for_state(
                    workflow_state(host)?,
                    now,
                )
                .map_err(RpcError::internal)?;
            to_json(pruned)
        }

        // ── Marketplace Integration ingress + encrypted spool ───────────────
        // Both hosts execute the same scheduling-crate command bodies. The
        // service-token gate above keeps webhook material and route secrets
        // inaccessible to paired-device principals.
        "integration_ingress_register" => {
            let input: cognia_scheduling::workflow::triggers::webhook_router::IntegrationIngressEntry =
                required(&args, "input")?;
            let result = {
                let workflow = workflow_state(host)?;
                cognia_scheduling::workflow::commands::integration_ingress_register_for_state(
                    workflow, input,
                )
            }
            .map_err(RpcError::internal)?;
            to_json(result)
        }

        "integration_ingress_unregister" => {
            let route_id: String = required_aliased(&args, "route_id", "routeId")?;
            let purge: Option<bool> = optional(&args, "purge")?;
            {
                let workflow = workflow_state(host)?;
                cognia_scheduling::workflow::commands::integration_ingress_unregister_for_state(
                    workflow, route_id, purge,
                )
            }
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }

        "integration_ingress_get_url" => {
            let route_id: String = required_aliased(&args, "route_id", "routeId")?;
            let result = {
                let workflow = workflow_state(host)?;
                cognia_scheduling::workflow::commands::integration_ingress_get_url_for_state(
                    workflow, route_id,
                )
            }
            .map_err(RpcError::internal)?;
            to_json(result)
        }

        "integration_ingress_poll" => {
            let route_ids: Vec<String> = required_aliased(&args, "route_ids", "routeIds")?;
            let limit: Option<usize> = optional(&args, "limit")?;
            let result = {
                let workflow = workflow_state(host)?;
                cognia_scheduling::workflow::commands::integration_ingress_poll_for_state(
                    workflow, route_ids, limit,
                )
            }
            .map_err(RpcError::internal)?;
            to_json(result)
        }

        "integration_ingress_deadletters" => {
            use cognia_scheduling::workflow::{commands, integration_spool::SpoolError};
            let route_id: String = required_aliased(&args, "route_id", "routeId")?;
            let page = page_request(&args)?;
            let workflow = workflow_state(host)?;
            commands::integration_ingress_deadletters_for_state(workflow, route_id, &page)
                .map_err(|error| match error {
                    SpoolError::Paging(error) => paging_error(error),
                    error => RpcError::internal(error.to_string()),
                })
                .and_then(to_json)
        }

        "integration_ingress_deadletter" => {
            let route_id: String = required_aliased(&args, "route_id", "routeId")?;
            let delivery_id: String = required_aliased(&args, "delivery_id", "deliveryId")?;
            let result = {
                let workflow = workflow_state(host)?;
                cognia_scheduling::workflow::commands::integration_ingress_deadletter_for_state(
                    workflow,
                    route_id,
                    delivery_id,
                )
            }
            .map_err(RpcError::internal)?;
            to_json(result)
        }

        "integration_ingress_requeue" => {
            let route_id: String = required_aliased(&args, "route_id", "routeId")?;
            let delivery_id: String = required_aliased(&args, "delivery_id", "deliveryId")?;
            let result = {
                let workflow = workflow_state(host)?;
                cognia_scheduling::workflow::commands::integration_ingress_requeue_for_state(
                    workflow,
                    route_id,
                    delivery_id,
                )
            }
            .map_err(RpcError::internal)?;
            to_json(result)
        }

        // ADR-0176. Here rather than in `filesystem.rs` with the rest of the
        // task-workspace surface, because this one carries a credential: the
        // service plane is loopback-only and service-token gated, while the
        // device plane is reachable by a paired client holding a `host.admin`
        // lease. A GitHub installation token must not be addressable from
        // there, so the command that takes one is not exposed there.
        "task_workspace_remote_source_ensure" => {
            // `input`, matching the rest of the task-workspace surface in
            // `filesystem.rs`, not the `args` the github_workspace_* commands
            // beside it use. The Tauri handler takes `input` too, so one wire
            // shape serves the desktop invoke and the loopback RPC.
            let input: cognia_task_workspace::EnsureRemoteSource = required(&args, "input")?;
            cognia_task_workspace_host::host_surface::task_workspace_remote_source_ensure(input)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }

        // ADR-0224: where a project's work runs on an always-on host, a
        // clone of its repository when none of its folders exists here.
        // Service-only for the same reason as the arm above: it clones with
        // the host's stored git credential.
        "task_workspace_project_source_ensure" => {
            let input: cognia_task_workspace::EnsureProjectSource = required(&args, "input")?;
            cognia_task_workspace_host::host_surface::task_workspace_project_source_ensure(input)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }

        "task_workspace_session_scratch_ensure" => {
            let input: cognia_task_workspace::EnsureSessionScratchWorkspace =
                required(&args, "input")?;
            cognia_task_workspace_host::host_surface::task_workspace_session_scratch_ensure(input)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }

        // ADR-0224: the checkout a handed-over conversation works in.
        // Service-only, so the brain resolves it by id and no device ever
        // names a path on this host.
        "code_snapshot_checkout_get" => {
            let checkout_id: String = required(&args, "checkoutId")?;
            cognia_task_workspace_host::host_surface::code_snapshot_checkout_get(checkout_id)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }

        "github_workspace_clone" => {
            let command_args: cognia_git::github::workspace::CloneArgs = required(&args, "args")?;
            cognia_git::github::workspace::github_workspace_clone(command_args)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }

        "github_workspace_commit_and_push" => {
            let command_args: cognia_git::github::workspace::CommitAndPushArgs =
                required(&args, "args")?;
            cognia_git::github::workspace::github_workspace_commit_and_push(command_args)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }

        "github_workspace_remove" => {
            let path: String = required(&args, "path")?;
            cognia_git::github::workspace::github_workspace_remove(path)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }

        "github_workspace_stat" => {
            let path: String = required(&args, "path")?;
            cognia_git::github::workspace::github_workspace_stat(path)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }

        "integration_ingress_ack" | "integration_ingress_nack" => {
            let route_id: String = required_aliased(&args, "route_id", "routeId")?;
            let delivery_id: String = required_aliased(&args, "delivery_id", "deliveryId")?;
            let claim_token: String = required_aliased(&args, "claim_token", "claimToken")?;
            let result = {
                let workflow = workflow_state(host)?;
                if name == "integration_ingress_ack" {
                    cognia_scheduling::workflow::commands::integration_ingress_ack_for_state(
                        workflow,
                        route_id,
                        delivery_id,
                        claim_token,
                    )
                } else {
                    cognia_scheduling::workflow::commands::integration_ingress_nack_for_state(
                        workflow,
                        route_id,
                        delivery_id,
                        claim_token,
                        optional(&args, "release")?,
                    )
                }
            };
            result.map_err(RpcError::internal).and_then(to_json)
        }

        // ── Provider Profile Store admin plane (ADR-0090) ───────────
        // Service-scope only (SERVICE_ONLY_COMMANDS). The store is sync
        // rusqlite behind a parking_lot Mutex — each arm runs the whole
        // operation inside spawn_blocking so no guard crosses an .await.
        "provider_profiles_list" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let profiles = std::sync::Arc::clone(&services.profiles);
            tokio::task::spawn_blocking(move || profiles.export_redacted())
                .await
                .map_err(|e| RpcError::internal(format!("profiles export join: {e}")))?
                .map_err(|e| RpcError::internal(format!("profiles export: {e}")))
        }

        "provider_profiles_import" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let payload = args
                .get("payload")
                .cloned()
                .ok_or_else(|| RpcError::malformed("missing 'payload'".to_string()))?;
            let profiles = std::sync::Arc::clone(&services.profiles);
            let version = tokio::task::spawn_blocking(move || profiles.import(&payload))
                .await
                .map_err(|e| RpcError::internal(format!("profiles import join: {e}")))?
                .map_err(|e| RpcError::malformed(format!("profiles import: {e}")))?;
            Ok(serde_json::json!({ "profileVersion": version }))
        }

        "provider_profiles_version" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let profiles = std::sync::Arc::clone(&services.profiles);
            let version = tokio::task::spawn_blocking(move || profiles.profile_version())
                .await
                .map_err(|e| RpcError::internal(format!("profiles version join: {e}")))?
                .map_err(|e| RpcError::internal(format!("profiles version: {e}")))?;
            Ok(serde_json::json!({ "profileVersion": version }))
        }

        "provider_catalog_status" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let profiles = std::sync::Arc::clone(&services.profiles);
            let status = tokio::task::spawn_blocking(move || profiles.catalog_status())
                .await
                .map_err(|e| RpcError::internal(format!("catalog status join: {e}")))?
                .map_err(|e| RpcError::internal(format!("catalog status: {e}")))?;
            serde_json::to_value(status)
                .map_err(|e| RpcError::internal(format!("catalog status serialization: {e}")))
        }

        "provider_catalog_search" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if query.len() > 512 {
                return Err(RpcError::malformed(
                    "catalog search query exceeds 512 bytes".to_string(),
                ));
            }
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .try_into()
                .unwrap_or(200);
            let profiles = std::sync::Arc::clone(&services.profiles);
            let results =
                tokio::task::spawn_blocking(move || profiles.catalog_search(&query, limit))
                    .await
                    .map_err(|e| RpcError::internal(format!("catalog search join: {e}")))?
                    .map_err(|e| RpcError::internal(format!("catalog search: {e}")))?;
            Ok(serde_json::json!({ "results": results }))
        }

        "provider_catalog_refresh" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let payload = args
                .get("payload")
                .cloned()
                .ok_or_else(|| RpcError::malformed("missing 'payload'".to_string()))?;
            let snapshot: cognia_agent_state::provider_profiles::CatalogSnapshotDoc =
                serde_json::from_value(payload)
                    .map_err(|e| RpcError::malformed(format!("catalog refresh payload: {e}")))?;
            let profiles = std::sync::Arc::clone(&services.profiles);
            let status = tokio::task::spawn_blocking(move || profiles.catalog_refresh(&snapshot))
                .await
                .map_err(|e| RpcError::internal(format!("catalog refresh join: {e}")))?
                .map_err(|e| RpcError::malformed(format!("catalog refresh: {e}")))?;
            serde_json::to_value(status)
                .map_err(|e| RpcError::internal(format!("catalog refresh serialization: {e}")))
        }

        // ── Connector command plane for the headless Node backend (ADR-0059) ──
        // The brain's connector-runtime routes the `connectors_*` TS wrappers
        // here (same names, camelCase args verbatim). Every arm delegates to
        // the SAME free function its Tauri command wraps — the desktop path
        // (src/connectors/commands.rs) stays untouched and no logic is
        // duplicated. `required_aliased` accepts the snake_case spelling too
        // for parity with the R12 register/unregister arms.
        "connectors_health" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let count = services.connectors.inner.lock().registered_adapters.len();
            let staging_token = services.connectors.inner.lock().staging_token.clone();
            // On the headless front door the `/connectors` ingress router is
            // mounted by the companion server itself — there is no separately
            // started local axum server (and thus no distinct bound address).
            to_json(cognia_connectors::types::ConnectorsHealth {
                server_running: true,
                bound_addr: None,
                registered_adapter_count: count,
                staging_token,
            })
        }

        // ── Keyring arms: host-neutral on purpose (ADR-0152) ──
        // These four are the only `connectors_*` commands raised to the device
        // plane (`target: host-admin`, http/ws/webrtc transports, `host.admin`
        // capability, step-up lease). The manifest therefore advertises them to
        // every paired phone, so demanding `host.headless()` here answered 503
        // on a desktop-hosted companion server for a command the client was
        // told it could call.
        //
        // Nothing below needs `HeadlessServices`: `cognia_connectors::keyring`
        // is a process-global module over the OS keychain, the same one the
        // Tauri commands in `crates/cognia-connectors/src/commands.rs` wrap.
        // Both hosts run in the process that owns that keychain, so the arm is
        // correct on either. The authorization that actually matters already
        // ran in `remote_execution::authorize_capability`.
        "connectors_keyring_set" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let credential: String = required(&args, "credential")?;
            let value: String = required(&args, "value")?;
            // Indexed under the writing device (ADR-0224), so the
            // credential is listed under "Secrets on this host" and goes when
            // that device is revoked.
            let writer = secret_writer(device_id, tenant_id, scope);
            tokio::task::spawn_blocking(move || {
                cognia_connectors::keyring::set_with_writer(
                    &adapter_id,
                    &credential,
                    &value,
                    writer,
                    now_ms(),
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "connectors_keyring_get_snapshot" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let credential: String = required(&args, "credential")?;
            let snapshot = tokio::task::spawn_blocking(move || {
                cognia_connectors::keyring::get_snapshot(&adapter_id, &credential)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            to_json(snapshot)
        }

        "connectors_keyring_get" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let credential: String = required(&args, "credential")?;
            let value = tokio::task::spawn_blocking(move || {
                cognia_connectors::keyring::get(&adapter_id, &credential)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            to_json(value)
        }

        "connectors_keyring_delete" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let credential: String = required(&args, "credential")?;
            tokio::task::spawn_blocking(move || {
                cognia_connectors::keyring::delete(&adapter_id, &credential)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "connectors_keyring_list" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let accounts: Vec<String> = required(&args, "accounts")?;
            let present = tokio::task::spawn_blocking(move || {
                cognia_connectors::keyring::list(&adapter_id, &accounts)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            to_json(present)
        }

        "connectors_wechat_oa_inbound_claim" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let id: String = required(&args, "id")?;
            let claimed = tokio::task::spawn_blocking(move || {
                cognia_connectors::wechat_oa_ingress::claim(&adapter_id, &id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            to_json(claimed)
        }

        "connectors_wechat_oa_inbound_list" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let pending = tokio::task::spawn_blocking(move || {
                cognia_connectors::wechat_oa_ingress::list(&adapter_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            to_json(pending)
        }
        "connectors_wechat_oa_inbound_ack" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let id: String = required(&args, "id")?;
            tokio::task::spawn_blocking(move || {
                cognia_connectors::wechat_oa_ingress::acknowledge(&adapter_id, &id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "connectors_webhook_inbound_claim" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let id: String = required(&args, "id")?;
            let claimed = tokio::task::spawn_blocking(move || {
                cognia_connectors::webhook_ingress::claim(&adapter_id, &id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            to_json(claimed)
        }

        "connectors_webhook_inbound_list" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let pending = tokio::task::spawn_blocking(move || {
                cognia_connectors::webhook_ingress::list(&adapter_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            to_json(pending)
        }

        "connectors_webhook_inbound_ack" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let id: String = required(&args, "id")?;
            tokio::task::spawn_blocking(move || {
                cognia_connectors::webhook_ingress::acknowledge(&adapter_id, &id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        // ── Host secrets (ADR-0224) ─────────────────────────────────────
        // Provider keys and git tokens a paired owner device seals on this
        // host for unattended work. Values go in and never come back out to a
        // device: the list carries names, kinds and who set them, and only
        // the service-only `host_provider_credentials_load` returns values, to
        // this host's own runtime. Writes are `approval: interactive`, so the
        // admin lease was checked before this arm ran.
        "org_model_credential_list"
        | "org_model_credential_set"
        | "org_model_credential_delete"
        | "org_agent_policy_get"
        | "org_agent_policy_set"
        | "org_member_usage_get"
        | "org_usage_cap_set"
        | "org_member_usage_cap_set" => {
            require_org_server(host.kind())?;
            cognia_companion::org_policy::dispatch(name, args, device_id, tenant_id, scope).await
        }

        "host_secret_list" => {
            // The store answers its whole (sorted) list; the page walks it.
            let page = page_request(&args)?;
            let (swept, entries) = tokio::task::spawn_blocking(move || {
                let swept = sweep_revoked_writers();
                cognia_secrets::host_secrets::list().map(|entries| (swept, entries))
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            announce_sweep(swept, host);
            cognia_companion::paging::Page::slice_all(entries, &page, 100)
                .map_err(paging_error)
                .and_then(to_json)
        }

        "host_provider_credential_set" | "host_git_credential_set" => {
            let (kind, name) = host_secret_target(name, &args)?;
            let value: String = if kind == HostSecretKind::Provider {
                required_aliased(&args, "api_key", "apiKey")?
            } else {
                required(&args, "token")?
            };
            let writer = secret_writer(device_id, tenant_id, scope);
            let stored = name.clone();
            tokio::task::spawn_blocking(move || {
                cognia_secrets::host_secrets::set(kind, &stored, &value, writer, now_ms())
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::malformed)?;
            host.publish_host_event(
                SECRETS_CHANGED_EVENT,
                json!({ "kind": kind.as_str(), "name": name, "action": "set" }),
            );
            Ok(json!({ "kind": kind.as_str(), "name": name }))
        }

        "host_provider_credential_delete" | "host_git_credential_delete" => {
            let (kind, name) = host_secret_target(name, &args)?;
            let removed = name.clone();
            tokio::task::spawn_blocking(move || {
                cognia_secrets::host_secrets::delete(kind, &removed)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            host.publish_host_event(
                SECRETS_CHANGED_EVENT,
                json!({ "kind": kind.as_str(), "name": name, "action": "deleted" }),
            );
            Ok(Value::Null)
        }

        "host_provider_credentials_load" => {
            let keys = tokio::task::spawn_blocking(move || {
                // No announcement: the caller is the runtime that would reload.
                sweep_revoked_writers();
                cognia_secrets::host_secrets::provider_keys()
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            Ok(json!({
                "keys": keys
                    .into_iter()
                    .map(|(provider_id, api_key)| json!({ "providerId": provider_id, "apiKey": api_key }))
                    .collect::<Vec<_>>()
            }))
        }

        "connectors_lark_user_auth" => {
            let input: cognia_connectors::keyring::LarkUserAuthInput = required(&args, "input")?;
            let notify = matches!(
                &input,
                cognia_connectors::keyring::LarkUserAuthInput::Authorize { .. }
            );
            let result = tokio::task::spawn_blocking(move || {
                cognia_connectors::keyring::lark_user_auth(input)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            if notify {
                host.to_shared()
                    .publish_host_event("lark-user-authorization-changed", Value::Null);
            }
            to_json(result)
        }

        "connectors_google_docs_auth" => {
            let input: cognia_connectors::google_docs_auth::Input = required(&args, "input")?;
            let event_host = host.to_shared();
            let notify = std::sync::Arc::new(move || {
                event_host.publish_host_event(
                    cognia_connectors::google_docs_auth::CHANGED_EVENT,
                    Value::Null,
                );
            });
            to_json(
                cognia_connectors::google_docs_auth::execute_with_notify(input, notify)
                    .await
                    .map_err(RpcError::internal)?,
            )
        }

        "connectors_bounded_http_request" => {
            let req: cognia_connectors::types::TauriHttpRequest = required(&args, "req")?;
            let limit: usize = required(&args, "maxResponseBytes")?;
            to_json(
                cognia_connectors::commands::connectors_bounded_http_request(req, limit)
                    .await
                    .map_err(RpcError::internal)?,
            )
        }

        "connectors_http_request" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::types::TauriHttpRequest = required(&args, "req")?;
            let resp = cognia_connectors::http_client::http_request(req)
                .await
                .map_err(RpcError::internal)?;
            to_json(resp)
        }

        "connectors_ws_open" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let url: String = required(&args, "url")?;
            let headers: Option<std::collections::HashMap<String, String>> =
                optional(&args, "headers")?;
            // A caller-preallocated handle lets the adapter subscribe to every
            // event topic before the handshake begins, so the server's first
            // frame cannot race listener registration. The desktop command
            // branches on exactly this (`crates/cognia-connectors/src/commands.rs`);
            // dropping it here made a reconnect on the brain come back under a
            // fresh id while the adapter was still listening on the old one.
            let handle_id: Option<String> = optional_aliased(&args, "handle_id", "handleId")?;
            let emitter =
                std::sync::Arc::new(cognia_companion::connector_events::ConnectorEventEmitter(
                    std::sync::Arc::clone(&services.event_bus),
                ));
            let handle_id = match handle_id {
                Some(id) => {
                    cognia_connectors::ws_client::open_ws_with_handle(emitter, url, headers, id)
                        .await
                }
                None => cognia_connectors::ws_client::open_ws(emitter, url, headers).await,
            }
            .map_err(RpcError::internal)?;
            to_json(handle_id)
        }

        "connectors_ws_send" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let handle_id: String = required_aliased(&args, "handle_id", "handleId")?;
            // Text OR binary, never both and never neither — the same rule the
            // desktop command enforces. `lib/connectors/tauri/commands.ts`
            // sends `{ handleId, binary: Array.from(bytes) }` for a binary
            // frame, so requiring `data` here made every binary send on the
            // brain a 422: Matrix media, Lark file frames and OneBot's binary
            // protocol were text-only on a headless host.
            let data: Option<String> = optional(&args, "data")?;
            let binary: Option<Vec<u8>> = optional(&args, "binary")?;
            match (data, binary) {
                (Some(data), None) => cognia_connectors::ws_client::ws_send(&handle_id, data)
                    .await
                    .map_err(RpcError::internal)?,
                (None, Some(binary)) => {
                    cognia_connectors::ws_client::ws_send_binary(&handle_id, binary)
                        .await
                        .map_err(RpcError::internal)?
                }
                _ => {
                    return Err(RpcError::malformed(
                        "exactly one of data or binary must be provided".to_string(),
                    ));
                }
            }
            Ok(Value::Null)
        }

        "connectors_ws_close" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let handle_id: String = required_aliased(&args, "handle_id", "handleId")?;
            cognia_connectors::ws_client::ws_close(&handle_id)
                .await
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "connectors_onebot_send" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let call_json: String = required_aliased(&args, "call_json", "callJson")?;
            cognia_connectors::ws_server::send(&adapter_id, call_json)
                .await
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        // ADR-0131 — reverse-WS OneBot liveness probe. Deliberately NOT gated
        // on `host.headless()`: it reads the in-process WS registry, which
        // exists on the desktop shell too, and a host gate would add a
        // class-C host-parity entry (that baseline may only shrink).
        "connectors_onebot_probe" => to_json(cognia_connectors::ws_server::live_clients()),

        // ADR-0131 — Discord multipart upload. Same reasoning as the probe:
        // pure HTTP against Discord, no AppHandle, so no host gate.
        "connectors_discord_upload" => {
            let req: cognia_connectors::discord_upload::ConnectorDiscordUploadRequest =
                serde_json::from_value(args).map_err(|e| {
                    RpcError::malformed(format!("connectors_discord_upload args: {e}"))
                })?;
            let message_id = cognia_connectors::discord_upload::upload(req)
                .await
                .map_err(RpcError::internal)?;
            to_json(message_id)
        }

        "connectors_lark_ws_open" => {
            let services = host
                .headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let preallocated: Option<String> = optional_aliased(&args, "handle_id", "handleId")?;
            let emitter =
                std::sync::Arc::new(cognia_companion::connector_events::ConnectorEventEmitter(
                    std::sync::Arc::clone(&services.event_bus),
                ));
            let handle_id = match preallocated {
                Some(handle_id) => {
                    cognia_connectors::lark_ws::open_with_handle(emitter, adapter_id, handle_id)
                        .await
                        .map_err(RpcError::internal)?
                }
                None => cognia_connectors::lark_ws::open(emitter, adapter_id)
                    .await
                    .map_err(RpcError::internal)?,
            };
            to_json(handle_id)
        }

        "connectors_lark_ws_close" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let handle_id: String = required_aliased(&args, "handle_id", "handleId")?;
            cognia_connectors::lark_ws::close(&handle_id)
                .await
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "connectors_lark_callback_respond" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let callback_id: String = required_aliased(&args, "callback_id", "callbackId")?;
            let response: serde_json::Value = required(&args, "response")?;
            to_json(cognia_connectors::lark_callback_reply::respond(
                &callback_id,
                response,
            ))
        }

        "connectors_reset_all_ws" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let count = cognia_connectors::commands::connectors_reset_all_ws()
                .await
                .map_err(RpcError::internal)?;
            to_json(count)
        }

        "connectors_attachment_fetch" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let remote_ref: String = required_aliased(&args, "remote_ref", "remoteRef")?;
            let source_url: String = required_aliased(&args, "source_url", "sourceUrl")?;
            let headers: Option<std::collections::HashMap<String, String>> =
                optional(&args, "headers")?;
            // Absent means "use the 7-day default"; an explicit `0` means
            // "never expires, LRU only". Both must reach the cache, so this
            // stays an Option rather than being defaulted here.
            let ttl_ms: Option<u64> = optional_aliased(&args, "ttl_ms", "ttlMs")?;
            let attachment = cognia_connectors::attachments::fetch_attachment(
                adapter_id, remote_ref, source_url, headers, ttl_ms,
            )
            .await
            .map_err(RpcError::internal)?;
            to_json(attachment)
        }

        "connectors_attachment_read" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let remote_ref: String = required_aliased(&args, "remote_ref", "remoteRef")?;
            let max_bytes: u64 = required_aliased(&args, "max_bytes", "maxBytes")?;
            let bytes = cognia_connectors::attachments::read_attachment_base64(
                &adapter_id,
                &remote_ref,
                max_bytes,
            )
            .map_err(RpcError::internal)?;
            to_json(bytes)
        }

        // Cache upkeep — the sweep `lib/connectors/housekeeping-scheduler.ts`
        // runs every cycle. Deliberately NOT gated on `host.headless()` the way
        // the two arms above are: `cognia_connectors::attachments` resolves its
        // directory from `dirs::data_dir()` and takes no host handle — the
        // desktop `#[tauri::command]` wrappers call these very functions with no
        // AppHandle — so refusing a desktop host would deny a request it is
        // perfectly able to serve. Reach is already bounded by
        // SERVICE_ONLY_COMMANDS: only a loopback service token arrives here.
        //
        // Each helper walks and rewrites the cache directory synchronously, so
        // it runs on the blocking pool rather than stalling the reactor — the
        // same shape the Tauri wrappers use.
        "connectors_attachment_list" => {
            let entries =
                tokio::task::spawn_blocking(cognia_connectors::attachments::list_attachments)
                    .await
                    .map_err(|error| {
                        RpcError::internal(format!("attachment list task failed: {error}"))
                    })?
                    .map_err(RpcError::internal)?;
            to_json(entries)
        }

        "connectors_attachment_delete" => {
            let cache_keys: Vec<String> = required_aliased(&args, "cache_keys", "cacheKeys")?;
            let report = tokio::task::spawn_blocking(move || {
                cognia_connectors::attachments::delete_attachments(cache_keys)
            })
            .await
            .map_err(|error| RpcError::internal(format!("attachment delete task failed: {error}")))?
            .map_err(RpcError::internal)?;
            to_json(report)
        }

        "connectors_attachment_evict_adapter" => {
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let report = tokio::task::spawn_blocking(move || {
                cognia_connectors::attachments::evict_adapter_attachments(&adapter_id)
            })
            .await
            .map_err(|error| RpcError::internal(format!("attachment evict task failed: {error}")))?
            .map_err(RpcError::internal)?;
            to_json(report)
        }

        "connectors_attachment_enforce_budget" => {
            let max_total_bytes: u64 = required_aliased(&args, "max_total_bytes", "maxTotalBytes")?;
            let report = tokio::task::spawn_blocking(move || {
                cognia_connectors::attachments::enforce_cache_budget(max_total_bytes)
            })
            .await
            .map_err(|error| RpcError::internal(format!("attachment budget task failed: {error}")))?
            .map_err(RpcError::internal)?;
            to_json(report)
        }

        "connectors_media_upload" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::types::ConnectorMediaUploadRequest =
                required(&args, "req")?;
            let uri = cognia_connectors::media_upload::upload_media(req)
                .await
                .map_err(RpcError::internal)?;
            to_json(uri)
        }

        "connectors_matrix_crypto_verification" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoVerificationRequest =
                required(&args, "req")?;
            cognia_connectors::matrix_crypto::matrix_crypto_verification(req)
                .await
                .map_err(RpcError::internal)
        }
        "connectors_matrix_crypto_cross_signing" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoCrossSigningRequest =
                required(&args, "req")?;
            cognia_connectors::matrix_crypto::matrix_crypto_cross_signing(req)
                .await
                .map_err(RpcError::internal)
        }
        "connectors_matrix_crypto_backup" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoBackupRequest =
                required(&args, "req")?;
            cognia_connectors::matrix_crypto::matrix_crypto_backup(req)
                .await
                .map_err(RpcError::internal)
        }

        "connectors_matrix_crypto_init" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoInitRequest =
                required(&args, "req")?;
            cognia_connectors::matrix_crypto::matrix_crypto_init(req)
                .await
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "connectors_matrix_crypto_close" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            cognia_connectors::matrix_crypto::matrix_crypto_close(&adapter_id)
                .await
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "connectors_matrix_crypto_outgoing_requests" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let adapter_id: String = required_aliased(&args, "adapter_id", "adapterId")?;
            let requests =
                cognia_connectors::matrix_crypto::matrix_crypto_outgoing_requests(adapter_id)
                    .await
                    .map_err(RpcError::internal)?;
            to_json(requests)
        }

        "connectors_matrix_crypto_mark_request_sent" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoMarkSentRequest =
                required(&args, "req")?;
            cognia_connectors::matrix_crypto::matrix_crypto_mark_request_sent(req)
                .await
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "connectors_matrix_crypto_receive_sync_changes" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoReceiveSyncRequest =
                required(&args, "req")?;
            cognia_connectors::matrix_crypto::matrix_crypto_receive_sync_changes(req)
                .await
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "connectors_matrix_crypto_decrypt_event" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoDecryptRequest =
                required(&args, "req")?;
            let response = cognia_connectors::matrix_crypto::matrix_crypto_decrypt_event(req)
                .await
                .map_err(RpcError::internal)?;
            to_json(response)
        }

        "connectors_matrix_crypto_encrypt_event" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoEncryptRequest =
                required(&args, "req")?;
            let response = cognia_connectors::matrix_crypto::matrix_crypto_encrypt_event(req)
                .await
                .map_err(RpcError::internal)?;
            to_json(response)
        }

        "connectors_matrix_crypto_share_room_key" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoShareRoomKeyRequest =
                required(&args, "req")?;
            let requests = cognia_connectors::matrix_crypto::matrix_crypto_share_room_key(req)
                .await
                .map_err(RpcError::internal)?;
            to_json(requests)
        }

        "connectors_matrix_crypto_update_tracked_users" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoTrackUsersRequest =
                required(&args, "req")?;
            cognia_connectors::matrix_crypto::matrix_crypto_update_tracked_users(req)
                .await
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "connectors_matrix_crypto_get_missing_sessions" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::matrix_crypto::MatrixCryptoMissingSessionsRequest =
                required(&args, "req")?;
            let requests =
                cognia_connectors::matrix_crypto::matrix_crypto_get_missing_sessions(req)
                    .await
                    .map_err(RpcError::internal)?;
            to_json(requests)
        }

        "connectors_matrix_encrypted_media_upload" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::types::MatrixEncryptedMediaUploadRequest =
                required(&args, "req")?;
            let response = cognia_connectors::media_upload::upload_matrix_encrypted_media(req)
                .await
                .map_err(RpcError::internal)?;
            to_json(response)
        }

        "connectors_matrix_encrypted_media_fetch" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let req: cognia_connectors::types::MatrixEncryptedMediaFetchRequest =
                required(&args, "req")?;
            let response = cognia_connectors::attachments::fetch_matrix_encrypted_attachment(req)
                .await
                .map_err(RpcError::internal)?;
            to_json(response)
        }

        "connectors_lark_upload_file" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let access_token: String = required_aliased(&args, "access_token", "accessToken")?;
            let source_url: String = required_aliased(&args, "source_url", "sourceUrl")?;
            let file_type: String = required_aliased(&args, "file_type", "fileType")?;
            let file_name: String = required_aliased(&args, "file_name", "fileName")?;
            let duration_ms: Option<u64> = match optional(&args, "duration_ms")? {
                Some(v) => Some(v),
                None => optional(&args, "durationMs")?,
            };
            let file_key = cognia_connectors::lark_upload::upload_file(
                &access_token,
                &source_url,
                &file_type,
                &file_name,
                duration_ms,
            )
            .await
            .map_err(RpcError::internal)?;
            to_json(file_key)
        }

        "connectors_lark_upload_image" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let access_token: String = required_aliased(&args, "access_token", "accessToken")?;
            let source_url: String = required_aliased(&args, "source_url", "sourceUrl")?;
            let image_type: Option<String> = match optional(&args, "image_type")? {
                Some(v) => Some(v),
                None => optional(&args, "imageType")?,
            };
            let image_key = cognia_connectors::lark_upload::upload_image(
                &access_token,
                &source_url,
                image_type.as_deref(),
            )
            .await
            .map_err(RpcError::internal)?;
            to_json(image_key)
        }

        // Remote Session Control — resolve a host computer-use HITL consent
        // prompt from a remote device. The prompt streams to the phone over
        // `/ws/events` as the `automation:consent-request` frame; the phone
        // renders it and calls this to allow/deny. First-responder wins —
        // `ConsentBroker::resolve` removes the pending oneshot, so a duplicate
        // (desktop overlay + phone) is harmless. Distinct HITL channel from
        // `agent_resolve_permission` (which resolves agent tool-use prompts).
        "automation_consent_respond" => {
            if host.headless().is_some() {
                return Err(RpcError::headless_unsupported(name));
            }
            let respond_args: cognia_automation::automation::commands::ConsentRespondArgs =
                serde_json::from_value(args).map_err(|e| {
                    RpcError::malformed(format!("automation_consent_respond args: {e}"))
                })?;
            let automation = host_automation(host, name)?;
            cognia_automation::automation::commands::automation_consent_respond_for_broker(
                &automation.state.consent,
                respond_args,
            );
            Ok(Value::Null)
        }

        "automation_consent_pending" => {
            if host.headless().is_some() {
                return Err(RpcError::headless_unsupported(name));
            }
            let pending =
                cognia_automation::automation::commands::automation_consent_pending_for_broker(
                    &host_automation(host, name)?.state.consent,
                );
            to_json(pending)
        }

        // Remote supervision of a running host. Reads, plus the one write that
        // stops everything. Driving the host (click, type, screenshot, window
        // ops) keeps the client target and never crosses the wire: a phone
        // watches and halts, it does not steer.
        //
        // `automation_kill_switch` sits in CONTROL_COMMANDS beside
        // `automation_consent_respond`. A device trusted to approve an
        // automation call is trusted to stop one, and an observe-only device
        // gets the same 403 for both.
        "automation_kill_switch_engaged" => {
            if host.headless().is_some() {
                return Err(RpcError::headless_unsupported(name));
            }
            to_json(
                host_automation(host, name)?
                    .state
                    .gate
                    .kill_switch_engaged(),
            )
        }

        "automation_settings_get" => {
            if host.headless().is_some() {
                return Err(RpcError::headless_unsupported(name));
            }
            to_json(host_automation(host, name)?.state.gate.settings())
        }

        "automation_audit_snapshot" => {
            if host.headless().is_some() {
                return Err(RpcError::headless_unsupported(name));
            }
            // Without a limit an older client still gets the whole ring.
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|limit| usize::try_from(limit).ok())
                .unwrap_or(cognia_automation::automation::audit::AUDIT_CAP);
            to_json(host_automation(host, name)?.state.audit.recent(limit))
        }

        "automation_kill_switch" => {
            if host.headless().is_some() {
                return Err(RpcError::headless_unsupported(name));
            }
            let automation = host_automation(host, name)?;
            cognia_automation::automation::kill_switch::engage(
                automation.events.as_ref(),
                automation.state,
                cognia_automation::automation::kill_switch::KillSwitchCause::Renderer,
            );
            Ok(Value::Null)
        }

        // Remote Session Control — read-only capability probe. A paired device
        // calls this once (on the mobile shell) to learn whether it may resolve
        // host computer-use consent, so observe-only clients hide the consent
        // sheet entirely instead of surfacing a prompt that 403s on tap. `app`
        // is unused; this is a pure read of the process-global allow list, and
        // is deliberately absent from CONTROL_COMMANDS so every paired device
        // can query its own standing.
        "companion_can_control" => Ok(can_control_response(device_id)),

        // Read-only channel inventory (ADR-0235 §4 precedence):
        // 1. Running Cloudflared tunnel
        // 2. Named Cloudflared hostname
        // 3. Published tunnel route persisted in `tunnel-ingress.json` (e.g.
        //    Microsoft Dev Tunnels `*.devtunnels.ms`), or `COGNIA_TUNNEL_BASE_URL`
        //    on headless `cognia-server`.
        "companion_endpoints" => {
            let (tunnel_base_url, bind_lan, data_dir) = match host.companion_server() {
                Some(server_state) => {
                    let dir = server_state.data_dir().map(|d| d.to_path_buf());
                    let tunnel = server_state
                        .tunnel
                        .current()
                        .map(|info| info.public_url)
                        .or_else(|| server_state.tunnel.named_public_url())
                        .or_else(|| {
                            dir.as_deref().and_then(|d| {
                                cognia_companion::tunnel_ingress::load(d).published_url
                            })
                        });
                    let bind_lan = server_state
                        .bind_mode()
                        .map(|mode| matches!(mode, cognia_companion::BindMode::Lan));
                    (tunnel, bind_lan, dir)
                }
                // Headless: listener is bound `0.0.0.0` (leave `bind_lan` None
                // so LAN is probed), and check persisted Dev Tunnel route in
                // `tunnel-ingress.json` (or `COGNIA_TUNNEL_BASE_URL`).
                None => {
                    let dir = host.data_dir().ok();
                    let published = dir
                        .as_deref()
                        .and_then(|d| cognia_companion::tunnel_ingress::load(d).published_url)
                        .or_else(|| {
                            std::env::var("COGNIA_TUNNEL_BASE_URL")
                                .ok()
                                .and_then(|raw| {
                                    cognia_companion::tunnel_ingress::validate_published_tunnel_url(
                                        &raw,
                                    )
                                    .ok()
                                })
                        });
                    (published, None, dir)
                }
            };
            let server_id = cognia_companion::healthz::derive_server_id(&state.secret.read());
            Ok(endpoints_response(
                lan_base_url(bind_lan, data_dir.as_deref()),
                tunnel_base_url,
                cognia_companion::tls_fingerprint(),
                server_id,
            ))
        }

        // Langfuse is a narrow, account-bound AI trace destination. The
        // authenticated principal determines the account; callers cannot
        // select another namespace or supply export headers at ingest time.
        "langfuse_credentials_set" => {
            let account = langfuse_account(tenant_id)?;
            let enabled: bool = required(&args, "enabled")?;
            let base_url: String = required_aliased(&args, "base_url", "baseUrl")?;
            let public_key: String = required_aliased(&args, "public_key", "publicKey")?;
            let secret_key: Option<String> = optional_aliased(&args, "secret_key", "secretKey")?;
            let environment: String = required(&args, "environment")?;
            let capture_model_content: bool =
                optional_aliased(&args, "capture_model_content", "captureModelContent")?
                    .unwrap_or(false);
            let capture_tool_content: bool =
                optional_aliased(&args, "capture_tool_content", "captureToolContent")?
                    .unwrap_or(false);
            cognia_sidecar::langfuse::credentials_set_for_account_async(
                account.to_string(),
                enabled,
                base_url,
                public_key,
                secret_key,
                environment,
                capture_model_content,
                capture_tool_content,
            )
            .await
            .map_err(RpcError::validation_failed)?;
            cognia_sidecar::supervisor::push_saved_telemetry(
                host.sidecar_host(),
                host.sidecar_state(),
            )
            .await;
            Ok(Value::Null)
        }

        "langfuse_credentials_status" => {
            let account = langfuse_account(tenant_id)?;
            let status =
                cognia_sidecar::langfuse::credentials_status_for_account_async(account.to_string())
                    .await
                    .map_err(RpcError::internal)?;
            to_json(status)
        }

        "langfuse_credentials_clear" => {
            let account = langfuse_account(tenant_id)?;
            cognia_sidecar::langfuse::credentials_clear_for_account_async(account.to_string())
                .await
                .map_err(RpcError::internal)?;
            cognia_sidecar::supervisor::push_saved_telemetry(
                host.sidecar_host(),
                host.sidecar_state(),
            )
            .await;
            Ok(Value::Null)
        }

        "langfuse_connection_test" => {
            let account = langfuse_account(tenant_id)?;
            let status = cognia_sidecar::langfuse::connection_test_for_account(account)
                .await
                .map_err(RpcError::internal)?;
            to_json(status)
        }

        "langfuse_trace_ingest" => {
            let account = langfuse_account(tenant_id)?;
            let batch: cognia_sidecar::langfuse::AgentTraceBatchV1 = required(&args, "batch")?;
            let result = cognia_sidecar::langfuse::trace_ingest_for_account(account, batch)
                .await
                .map_err(map_langfuse_ingest_error)?;
            to_json(result)
        }

        "app_settings_update" => {
            // Allowlist enforcement — phone may only mutate user-facing
            // preferences, never transport / sidecar / provider keys.
            // Wave 3.2: distinguish validation failures (recoverable —
            // user can fix the payload) from transport-level malformed
            // requests by emitting `validation_failed` here. This is also
            // enforced in `rpc_handler` *before* the AppHandle gate; we keep
            // it here so the WebRTC `signaling::dispatch` path (which calls
            // `dispatch` directly) stays guarded too.
            validate_app_settings_update(&args)?;
            let bridge = std::sync::Arc::clone(&state.desktop_writes_bridge);
            // Connected brain first, desktop WebView second (ADR-0059 R4/R5).
            let transport = cognia_companion::ws_bridge::resolve_bridge_transport(state)
                .map_err(RpcError::service_unavailable)?;
            bridge
                .dispatch(
                    transport.as_ref(),
                    name,
                    args,
                    cognia_companion::desktop_writes_bridge::DEFAULT_TIMEOUT,
                )
                .await
                .map_err(RpcError::internal)
        }
        unknown => Err(RpcError::unknown_command(unknown)),
    };
    result
}

// ---------------------------------------------------------------------------
// Host secrets (ADR-0224)
// ---------------------------------------------------------------------------

use cognia_secrets::host_secrets::{HostSecretKind, SecretWriter};

/// Published when a host secret is set or removed; the host's own runtime
/// reloads its provider keys on it. Kind and name only.
const SECRETS_CHANGED_EVENT: &str = "host://secrets-changed";

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_default()
}

/// The device a secret write is attributed to, or `None` for this host's own
/// loopback caller. Only an attributed secret is deleted when its writer is
/// revoked. The label is the device's name on this host at write time.
fn secret_writer(
    device_id: &str,
    tenant_id: Option<&str>,
    scope: Option<&str>,
) -> Option<SecretWriter> {
    if cognia_companion::jwt::is_service_scope(scope) || device_id.is_empty() {
        return None;
    }
    let label = tenant_id.and_then(|tenant| {
        cognia_companion::security_store::security_store()?
            .list_devices(tenant)
            .ok()?
            .into_iter()
            .find(|device| device.device_id == device_id)
            .map(|device| device.display_name)
    });
    Some(SecretWriter {
        device_id: device_id.to_string(),
        label,
    })
}

/// Which secret a provider or git command names, validated.
fn host_secret_target(
    command: &str,
    args: &Value,
) -> Result<(HostSecretKind, String), (StatusCode, Json<RpcError>)> {
    if command.starts_with("host_provider_") {
        let provider_id: String = required_aliased(args, "provider_id", "providerId")?;
        let provider_id = provider_id.trim().to_string();
        cognia_secrets::host_secrets::validate_name(HostSecretKind::Provider, &provider_id)
            .map_err(RpcError::malformed)?;
        Ok((HostSecretKind::Provider, provider_id))
    } else {
        let host: String = required(args, "host")?;
        let host =
            cognia_secrets::host_secrets::normalize_git_host(&host).map_err(RpcError::malformed)?;
        Ok((HostSecretKind::Git, host))
    }
}

/// Drop the secrets of devices revoked behind this process's back (the
/// `cognia-server devices` CLI beside a running server) before answering with
/// what is stored. Always against the host's own device registry, never the
/// caller's tenant claim (see `sweep_revoked_host_device_secrets`). Blocking:
/// run it off the async executor.
fn sweep_revoked_writers() -> usize {
    cognia_companion::device_lifecycle::sweep_revoked_host_device_secrets()
}

/// Tell the runtime its provider keys may have changed.
fn announce_sweep(swept: usize, host: &dyn crate::rpc_host::RpcHost) {
    if swept > 0 {
        host.publish_host_event(SECRETS_CHANGED_EVENT, json!({ "action": "swept" }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_file_watch_answer_reaches_the_watch_it_names() {
        let temp = tempfile::tempdir().unwrap();
        let state = bound_state(temp.path().into());
        let host = crate::headless::HeadlessServices::stub_for_tests();
        let answer = |input: Value| {
            let args = json!({ "input": input });
            let name = "workflow_file_watch_ack";
            dispatch(name, args, &state, &host, "operator", None, Some("service"))
        };
        let key =
            cognia_scheduling::workflow::triggers::file_watch::FileWatchKey::new("wf", "node");
        for (more, held) in [
            (
                json!({ "state": "admitted", "occurrenceKey": "o1", "runId": "r1" }),
                Some(("r1".to_string(), false)),
            ),
            (
                json!({ "state": "ended", "runId": "r1", "writes": [{ "from": 1, "to": 2 }] }),
                None,
            ),
        ] {
            let mut input = json!({ "workflowId": "wf", "triggerId": "node" });
            input
                .as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            assert_eq!(answer(input).await.unwrap(), Value::Null);
            assert_eq!(host.workflow.mirror.file_watch_run(&key).unwrap(), held);
        }
        assert!(answer(json!({ "workflowId": "wf", "triggerId": "node" }))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn integration_ingress_unregister_passes_purge_and_accepts_route_aliases() {
        let temp = tempfile::tempdir().unwrap();
        let state = bound_state(temp.path().into());
        let host = crate::headless::HeadlessServices::stub_for_tests();
        for key in ["route_id", "routeId"] {
            let row = cognia_scheduling::workflow::integration_spool::SpoolDelivery {
                route_id: format!("rpc-purge-{key}"),
                delivery_id: "delivery".into(),
                event_type: None,
                headers: Default::default(),
                body: "private".into(),
                received_at: "2026-11-01T00:00:00Z".into(),
                attempts: 0,
            };
            host.workflow.integration_spool.enqueue(&row).unwrap();
            for purge in [None, Some(false), Some(true)] {
                let mut args = json!({});
                args[key] = json!(row.route_id);
                if let Some(purge) = purge {
                    args["purge"] = json!(purge);
                }
                dispatch(
                    "integration_ingress_unregister",
                    args,
                    &state,
                    &host,
                    "operator",
                    None,
                    Some("service"),
                )
                .await
                .unwrap();
                let waiting = host
                    .workflow
                    .integration_spool
                    .deadletters(&row.route_id, &Default::default())
                    .unwrap()
                    .waiting;
                assert_eq!(waiting, i64::from(purge != Some(true)));
            }
        }
    }

    #[tokio::test]
    async fn an_ingress_claim_is_settled_only_with_the_token_the_poll_answered() {
        let temp = tempfile::tempdir().unwrap();
        let state = bound_state(temp.path().into());
        let host = crate::headless::HeadlessServices::stub_for_tests();
        let row = cognia_scheduling::workflow::integration_spool::SpoolDelivery {
            route_id: "rpc-claim".into(),
            delivery_id: "delivery".into(),
            event_type: None,
            headers: Default::default(),
            body: "private".into(),
            received_at: "2026-11-01T00:00:00Z".into(),
            attempts: 0,
        };
        host.workflow.integration_spool.enqueue(&row).unwrap();
        let call = |name: &'static str, args: Value| {
            let (state, host) = (&state, &host);
            async move { dispatch(name, args, state, host, "operator", None, Some("service")).await }
        };
        assert!(call("integration_ingress_poll", json!({ "limit": 5 }))
            .await
            .is_err());
        let claimed = call(
            "integration_ingress_poll",
            json!({ "routeIds": ["rpc-claim"], "limit": 5 }),
        )
        .await
        .unwrap();
        let token = claimed[0]["claimToken"].as_str().unwrap().to_string();
        let settle = |token: &str, release: bool| {
            json!({
                "routeId": "rpc-claim", "deliveryId": "delivery",
                "claimToken": token, "release": release,
            })
        };
        let nack = "integration_ingress_nack";
        assert_eq!(
            call(nack, settle("stale", false)).await.unwrap(),
            json!(false)
        );
        assert_eq!(call(nack, settle(&token, true)).await.unwrap(), json!(true));
        let page = call(
            "integration_ingress_deadletters",
            json!({ "routeId": "rpc-claim" }),
        )
        .await
        .unwrap();
        assert_eq!(page, json!({ "items": [], "total": 0, "waiting": 1 }));
        assert_eq!(
            call(
                "integration_ingress_requeue",
                json!({ "routeId": "rpc-claim", "deliveryId": "delivery" }),
            )
            .await
            .unwrap(),
            json!("notFound")
        );
        assert!(call(
            "integration_ingress_deadletters",
            json!({ "routeId": "rpc-claim", "pageToken": "not-issued-here" }),
        )
        .await
        .is_err());
    }

    #[test]
    fn p6a_org_commands_never_enable_the_desktop_host() {
        for kind in ["tauri", "unknown"] {
            let (status, error) = require_org_server(kind).unwrap_err();
            assert_eq!(status, StatusCode::CONFLICT);
            assert_eq!(error.0.code, "org_scope_unavailable");
        }
        assert!(require_org_server("headless").is_ok());
    }

    #[tokio::test]
    async fn p6b_usage_commands_refuse_non_server_hosts() {
        // Single-user by env: wait out a P6e test that runs with multi-tenant set.
        let _slot = cognia_companion::ws_bridge::test_support::lock_slot().await;
        let temp = tempfile::tempdir().unwrap();
        let state = bound_state(temp.path().into());
        let host = crate::headless::HeadlessServices::stub_for_tests();
        for command in [
            "org_member_usage_get",
            "org_usage_cap_set",
            "org_member_usage_cap_set",
        ] {
            let (status, error) = dispatch(
                command,
                json!({"orgId":"org_p6b_rpc"}),
                &state,
                &host,
                "operator",
                Some("tenant"),
                Some("service"),
            )
            .await
            .unwrap_err();
            assert_eq!(status, StatusCode::CONFLICT);
            assert_eq!(error.0.code, "org_scope_unavailable");
        }
    }

    #[tokio::test]
    async fn p6a_org_service_arms_preserve_the_single_user_refusal() {
        // Single-user by env: wait out a P6e test that runs with multi-tenant set.
        let _slot = cognia_companion::ws_bridge::test_support::lock_slot().await;
        let temp = tempfile::tempdir().unwrap();
        let state = bound_state(temp.path().into());
        let host = crate::headless::HeadlessServices::stub_for_tests();
        for command in cognia_companion::org_policy::COMMANDS {
            let (status, error) = dispatch(
                command,
                json!({"orgId":"org_p6a_rpc"}),
                &state,
                &host,
                "operator",
                Some("tenant"),
                Some("service"),
            )
            .await
            .unwrap_err();
            assert_eq!(status, StatusCode::CONFLICT);
            assert_eq!(error.0.code, "org_scope_unavailable");
        }
    }

    #[derive(Default)]
    struct BoundBackend {
        agents: parking_lot::Mutex<
            std::collections::HashMap<
                String,
                cognia_external_agent::process::ExternalAgentSpawnConfig,
            >,
        >,
        killed: parking_lot::Mutex<Vec<String>>,
        fail_store: parking_lot::Mutex<Option<std::path::PathBuf>>,
        writable_mount: std::sync::atomic::AtomicBool,
        sinks: parking_lot::Mutex<
            std::collections::HashMap<
                String,
                std::sync::Arc<dyn cognia_external_agent::process::ExternalAgentEventSink>,
            >,
        >,
        pause_send: std::sync::atomic::AtomicBool,
        fail_kill: std::sync::atomic::AtomicBool,
        /// Unlike `fail_kill`, refuses every kill while set.
        refuse_kills: std::sync::atomic::AtomicBool,
        kill_attempts: std::sync::atomic::AtomicUsize,
        person_keep_running_after_kill: std::sync::atomic::AtomicBool,
        /// Agents a kill left known to the backend as stopped (its record and
        /// placement kept), as a backend that keeps exited runs listed does.
        stopped: parking_lot::Mutex<std::collections::HashSet<String>>,
        keep_stopped_after_kill: std::sync::atomic::AtomicBool,
        send_started: tokio::sync::Notify,
        send_resume: tokio::sync::Notify,
    }
    #[async_trait::async_trait]
    impl cognia_external_agent::exec_backend::ExecBackend for BoundBackend {
        async fn spawn(
            &self,
            config: cognia_external_agent::process::ExternalAgentSpawnConfig,
            sink: std::sync::Arc<dyn cognia_external_agent::process::ExternalAgentEventSink>,
        ) -> Result<String, String> {
            if config.id == "failed" {
                return Err("fixture_spawn_failed".into());
            }
            if config.id == "early" {
                sink.exited(&config.id, Some(0), None);
            }
            if let Some(root) = self.fail_store.lock().take() {
                std::fs::create_dir_all(root.join("companion/execution-bindings.json")).unwrap();
            }
            let id = config.id.clone();
            self.sinks.lock().insert(id.clone(), sink);
            self.agents.lock().insert(id.clone(), config);
            Ok(id)
        }
        async fn send(&self, _: &str, _: &str) -> Result<(), String> {
            if self
                .pause_send
                .swap(false, std::sync::atomic::Ordering::SeqCst)
            {
                self.send_started.notify_one();
                self.send_resume.notified().await;
            }
            Ok(())
        }
        async fn kill(&self, id: &str) -> Result<(), String> {
            self.kill_attempts
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if self
                .fail_kill
                .swap(false, std::sync::atomic::Ordering::SeqCst)
                || self.refuse_kills.load(std::sync::atomic::Ordering::SeqCst)
            {
                return Err("fixture_kill_failed".into());
            }
            if self
                .keep_stopped_after_kill
                .load(std::sync::atomic::Ordering::SeqCst)
            {
                self.stopped.lock().insert(id.into());
            } else if !self
                .person_keep_running_after_kill
                .load(std::sync::atomic::Ordering::SeqCst)
            {
                self.agents.lock().remove(id);
            }
            self.killed.lock().push(id.into());
            Ok(())
        }
        async fn kill_all(&self) -> Result<(), String> {
            self.agents.lock().clear();
            Ok(())
        }
        async fn status(
            &self,
            id: &str,
        ) -> Option<cognia_external_agent::process::ExternalAgentProcessState> {
            if self.stopped.lock().contains(id) {
                return Some(cognia_external_agent::process::ExternalAgentProcessState::Stopped);
            }
            self.agents
                .lock()
                .contains_key(id)
                .then_some(cognia_external_agent::process::ExternalAgentProcessState::Running)
        }
        async fn list(&self) -> Vec<String> {
            self.agents.lock().keys().cloned().collect()
        }
        async fn is_running(&self, id: &str) -> Result<bool, String> {
            Ok(self.agents.lock().contains_key(id))
        }
        async fn get_info(&self, id: &str) -> Result<Value, String> {
            let agents = self.agents.lock();
            let config = agents.get(id).ok_or("missing fixture agent")?;
            Ok(
                serde_json::json!({"placement":{"kind":"sandbox", "workspaceReadOnly":!self.writable_mount.load(std::sync::atomic::Ordering::SeqCst), "binding":config.sandbox.as_ref().and_then(|placement| placement.binding())}}),
            )
        }
        async fn set_running(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
        async fn set_failed(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn kind(&self) -> &'static str {
            "container"
        }
        fn routes_sandboxes(&self) -> bool {
            true
        }
    }

    fn bound_state(root: std::path::PathBuf) -> SharedState {
        use cognia_companion::*;
        use std::sync::Arc;
        struct Runtime(std::path::PathBuf);
        #[async_trait::async_trait]
        impl runtime::CompanionRuntime for Runtime {
            fn execution_binding_root(&self, _: &SharedState) -> Option<std::path::PathBuf> {
                Some(self.0.clone())
            }
            fn execution_spawn_policy(
                &self,
                _: &SharedState,
            ) -> Option<cognia_external_agent::presets::SpawnPolicy> {
                Some(cognia_external_agent::presets::SpawnPolicy::from_env(
                    &self.0,
                ))
            }
            fn execution_workspace_base(&self, _: &SharedState) -> Option<std::path::PathBuf> {
                self.0.parent().map(|parent| parent.join("workspaces"))
            }
            fn ide_relay_routes(&self) -> axum::Router<SharedState> {
                axum::Router::new()
            }
            fn can_dispatch(&self, _: &SharedState) -> bool {
                true
            }
            async fn dispatch(
                &self,
                _: &str,
                _: Value,
                _: &SharedState,
                _: &middleware::DeviceContext,
                _: remote_execution::ExecutionPlane,
            ) -> runtime::DispatchResult {
                unreachable!("test calls the actual service-plane arm directly")
            }
        }
        Arc::new(CompanionState {
            secret: parking_lot::RwLock::new(vec![0; 32]),
            deny_list: Arc::new(deny_list::DenyList::new()),
            renderer: None,
            runtime: Arc::new(Runtime(root)),
            idempotency: Arc::new(idempotency::IdempotencyCache::new()),
            event_bus: event_bus::EventBus::new(),
            sync_bridge: sync_bridge::SyncBridge::new(),
            desktop_messages_bridge: desktop_messages_bridge::DesktopMessagesBridge::new(),
            desktop_writes_bridge: desktop_writes_bridge::DesktopWritesBridge::new(),
            sync_registry: sync_registry::SyncTableRegistry::with_defaults(),
            rate_limiter: rate_limit::RateLimiter::with_defaults(),
            push_tokens: push::PushTokenRegistry::new(),
        })
    }

    #[test]
    fn p6d_backend_credential_refusal_keeps_its_code_and_forbidden_status() {
        let error = spawn_execution_error(
            "credential_delivery_refused: person runs require brokered credentials only".into(),
        );
        assert_eq!(error.0, StatusCode::FORBIDDEN);
        assert_eq!(error.1.code, "credential_delivery_refused");
    }

    #[tokio::test]
    async fn p6d_single_user_operator_spawn_keeps_plain_env_and_needs_no_person_lease() {
        use std::sync::Arc;
        let _slot = cognia_companion::ws_bridge::test_support::lock_slot().await;
        struct Restore(Option<std::ffi::OsString>);
        impl Drop for Restore {
            fn drop(&mut self) {
                match self.0.take() {
                    Some(value) => unsafe { std::env::set_var("COGNIA_DEPLOYMENT_MODE", value) },
                    None => unsafe { std::env::remove_var("COGNIA_DEPLOYMENT_MODE") },
                }
            }
        }
        let _mode = Restore(std::env::var_os("COGNIA_DEPLOYMENT_MODE"));
        unsafe {
            std::env::set_var("COGNIA_DEPLOYMENT_MODE", "single-user");
        }
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspaces/project");
        std::fs::create_dir_all(&workspace).unwrap();
        let backend = Arc::new(BoundBackend::default());
        let mut host = crate::headless::HeadlessServices::stub_for_tests();
        let services = Arc::get_mut(&mut host).unwrap();
        services.exec = backend.clone();
        services.spawn_policy =
            cognia_external_agent::presets::SpawnPolicy::new(temp.path().join("workspaces"), false);
        let state = bound_state(temp.path().join("data"));
        let result = dispatch(
            "spawn_external_agent",
            serde_json::json!({"origin":"person","config":{"id":"p6d-operator","command":"codex-acp",
            "cwd":workspace.to_str().unwrap(),"env":{"ANTHROPIC_API_KEY":"operator-own-key"}}}),
            &state,
            &host,
            "operator",
            Some("operator"),
            Some("service"),
        )
        .await
        .unwrap();
        assert_eq!(result, "p6d-operator");
        let config = backend.agents.lock()["p6d-operator"].clone();
        assert_eq!(config.env["ANTHROPIC_API_KEY"], "operator-own-key");
        assert!(config.sandbox.is_none());
        assert!(!config.env.contains_key("COGNIA_GATEWAY_TASK_CONFIG"));
    }

    fn live_brain(
        person: &cognia_companion::person_partition::PersonPartition,
    ) -> cognia_companion::person_partition::CallerBrain {
        cognia_companion::person_partition::person_test_support::live_brain(
            &person.local_account_id,
        )
        .1
    }

    #[tokio::test]
    async fn p6d_watchdog_kills_over_cap_and_preserves_reason_in_exit_event() {
        use cognia_external_agent::exec_backend::AgentEventEmitter;
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        let temp = tempfile::tempdir().unwrap();
        let person = cognia_companion::person_partition::PersonPartition::new(
            "org_p6d_quota".into(),
            "usr_p6d_quota".into(),
        );
        let _standing =
            cognia_companion::host_surface_gate::person_standing_test_support::Installed::new(
                &person.org_id,
            );
        let binding = cognia_external_agent::spawn_authority::PlacementBinding {
            org_id: person.org_id.clone(),
            actor_user_id: person.user_id.clone(),
            workspace_id: format!("person:{}", person.local_account_id),
            run_id: "p6d-quota-generation".into(),
        };
        let backend = Arc::new(BoundBackend::default());
        let config = serde_json::from_value(
            serde_json::json!({"id":"p6d-quota-agent","command":"pi","sandbox":{
            "kind":"container","spec":{},"isolationMandatory":true,"binding":binding}}),
        )
        .unwrap();
        backend
            .agents
            .lock()
            .insert("p6d-quota-agent".into(), config);
        let file = std::fs::File::create(temp.path().join("over-cap")).unwrap();
        file.set_len(
            cognia_external_agent::person_workspace::person_workspace_max_bytes().unwrap() + 1,
        )
        .unwrap();
        let bus = cognia_companion::event_bus::EventBus::new();
        struct UnexpectedEmitter;
        impl AgentEventEmitter for UnexpectedEmitter {
            fn emit(&self, _: &str, _: Value) {
                panic!("person event leaked to operator emitter");
            }
        }
        let reason = Arc::new(parking_lot::RwLock::new(None));
        let exited = Arc::new(AtomicBool::new(false));
        let emitter = Arc::new(BindingEmitter {
            inner: Arc::new(UnexpectedEmitter),
            directory: temp.path().join("data"),
            binding: binding.clone(),
            agent_id: "p6d-quota-agent".into(),
            exited: exited.clone(),
            runtime: tokio::runtime::Handle::current(),
            person_bus: Some(bus.clone()),
            person_reason: reason.clone(),
        });
        person_watchdog_with_interval(
            temp.path().into(),
            "p6d-quota-agent".into(),
            binding,
            backend.clone(),
            emitter.clone(),
            exited.clone(),
            reason.clone(),
            live_brain(&person),
            std::time::Duration::from_millis(1),
        );
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while backend.killed.lock().is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            reason.read().as_deref(),
            Some("person_workspace_quota_exceeded")
        );
        assert_eq!(*backend.killed.lock(), vec!["p6d-quota-agent"]);
        emitter.emit(
            "external-agent://exit",
            serde_json::json!({"agentId":"p6d-quota-agent","code":0}),
        );
        emitter.emit(
            "external-agent://session-event",
            serde_json::json!({"agentId":"p6d-quota-agent","data":"event"}),
        );
        assert!(exited.load(Ordering::SeqCst));
        let cognia_companion::event_bus::SubscribeResult::Ok { replay, .. } =
            bus.subscribe(Some(0), 0)
        else {
            panic!("replay");
        };
        for event in replay {
            assert_eq!(
                event.partition_account_id.as_deref(),
                Some(person.local_account_id.as_str())
            );
            if event.event_type != "external-agent://session-event" {
                assert_eq!(event.payload["reason"], "person_workspace_quota_exceeded");
            }
        }
        assert_eq!(
            cognia_external_agent::person_workspace::PERSON_WORKSPACE_INTERVAL,
            std::time::Duration::from_secs(30)
        );
    }

    #[tokio::test]
    async fn p6d_purge_kills_only_owned_runs_and_refuses_failed_kill() {
        use cognia_companion::{host_surface_gate, person_partition::PersonPartition};
        use cognia_external_agent::spawn_authority::{
            with_execution_admission, ExecutionAdmission, PlacementBinding,
        };
        use std::sync::Arc;
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let state = bound_state(data.clone());
        let backend = Arc::new(BoundBackend::default());
        let policy = cognia_external_agent::presets::SpawnPolicy::from_env(&data);
        let a = PersonPartition::new("org_p6d_stop".into(), "usr_p6d_stop_a".into());
        let b = PersonPartition::new(a.org_id.clone(), "usr_p6d_stop_b".into());
        let mut roots = Vec::new();
        for person in [&a, &b] {
            let (root, _) = cognia_external_agent::person_workspace::person_workspace_prepare(
                &policy,
                &person.local_account_id,
                None,
                1024,
            )
            .unwrap();
            let binding = PlacementBinding {
                org_id: person.org_id.clone(),
                actor_user_id: person.user_id.clone(),
                workspace_id: format!("person:{}", person.local_account_id),
                run_id: person.local_account_id.clone(),
            };
            let config = serde_json::from_value(serde_json::json!({"id":person.local_account_id,"command":"pi","cwd":root.to_str().unwrap(),
                "sandbox":{"kind":"container","spec":{},"isolationMandatory":true,"binding":binding}})).unwrap();
            backend
                .agents
                .lock()
                .insert(person.local_account_id.clone(), config);
            with_execution_admission(
                Some(ExecutionAdmission {
                    binding,
                    actions: vec!["execution.request".into(), "workspace.write".into()],
                }),
                host_surface_gate::persist_execution_binding(
                    &state,
                    "spawn_external_agent",
                    &serde_json::json!({"config":{"id":person.local_account_id}}),
                    root.to_str().unwrap(),
                ),
            )
            .await
            .unwrap();
            roots.push(root);
        }
        backend
            .fail_kill
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            host_surface_gate::person_stop_execution(
                Some(&data),
                &a,
                backend.as_ref(),
                std::time::Duration::from_secs(1)
            )
            .await,
            Err("person_brain_busy")
        );
        assert!(roots[0].exists());
        assert!(backend.agents.lock().contains_key(&a.local_account_id));
        backend
            .person_keep_running_after_kill
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            host_surface_gate::person_stop_execution(
                Some(&data),
                &a,
                backend.as_ref(),
                std::time::Duration::from_millis(20)
            )
            .await,
            Err("person_brain_busy")
        );
        assert!(roots[0].exists());
        backend
            .person_keep_running_after_kill
            .store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            host_surface_gate::person_stop_execution(
                Some(&data),
                &a,
                backend.as_ref(),
                std::time::Duration::from_secs(1)
            )
            .await,
            Ok(1)
        );
        cognia_external_agent::person_workspace::person_workspace_remove(&policy, &a.local_account_id)
            .unwrap();
        host_surface_gate::person_remove_execution_records(&data, &a).unwrap();
        assert!(!roots[0].exists());
        assert!(roots[1].exists());
        assert!(backend.agents.lock().contains_key(&b.local_account_id));
        let records: Value = serde_json::from_slice(
            &std::fs::read(data.join("companion/execution-bindings.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(records.as_object().unwrap().len(), 1);
        assert!(records
            .get(format!("external-agent:{}", b.local_account_id))
            .is_some());
    }

    #[tokio::test]
    async fn p6d_purge_stale_record_never_kills_a_foreign_replacement() {
        use cognia_companion::{host_surface_gate, person_partition::PersonPartition};
        let temp = tempfile::tempdir().unwrap();
        let a = PersonPartition::new("org_p6d_stale".into(), "usr_p6d_stale_a".into());
        let b = PersonPartition::new(a.org_id.clone(), "usr_p6d_stale_b".into());
        let binding = |person: &PersonPartition| {
            serde_json::json!({"orgId":person.org_id,
            "workspaceId":format!("person:{}",person.local_account_id),"actorUserId":person.user_id,"runId":person.local_account_id})
        };
        let directory = temp.path().join("companion");
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            directory.join("execution-bindings.json"),
            serde_json::to_vec(&serde_json::json!({"external-agent:reused":binding(&a)})).unwrap(),
        )
        .unwrap();
        let backend = BoundBackend::default();
        backend.agents.lock().insert(
            "reused".into(),
            serde_json::from_value(serde_json::json!({
            "id":"reused","command":"pi","sandbox":{"kind":"container","spec":{},
                "isolationMandatory":true,"binding":binding(&b)}}))
            .unwrap(),
        );
        assert_eq!(
            host_surface_gate::person_stop_execution(
                Some(temp.path()),
                &a,
                &backend,
                std::time::Duration::from_secs(1)
            )
            .await,
            Err("person_brain_busy")
        );
        assert!(backend.killed.lock().is_empty());
        assert!(backend.agents.lock().contains_key("reused"));
    }

    // P6d uses the existing fake execution backend, real dispatch and replay bus.
    // Run with --features test-support,cognia-gateway/test-support: the gateway
    // publishes fixture listener facts without attempting a forbidden bind.
    fn person_p6e_lease(
        person: &cognia_companion::person_partition::PersonPartition,
        task: &str,
    ) -> (
        cognia_gateway::GatewayState,
        cognia_gateway::task_lease::TaskLease,
    ) {
        let gateway = cognia_gateway::GatewayState::new();
        let provider = serde_json::from_value(
            serde_json::json!({"id":"p6e-provider","protocol":"openai","enabled":true,
            "apiKey":"p6e-private-key","baseUrl":"https://fixture.invalid/v1","models":["model"]}),
        )
        .unwrap();
        let lease = gateway
            .person_mint_task_lease(
                &person.local_account_id,
                cognia_gateway::route_ticket::MemberBinding {
                    org_id: person.org_id.clone(),
                    user_id: person.user_id.clone(),
                },
                "pi",
                task,
                gateway.status().account_generation,
                provider,
                "model".into(),
                "openai-chat",
            )
            .unwrap();
        (gateway, lease)
    }

    #[tokio::test]
    async fn p6e_operator_send_waits_for_spawn_fence_and_rechecks_person_owner() {
        use std::sync::Arc;
        let temp = tempfile::tempdir().unwrap();
        let state = bound_state(temp.path().join("data"));
        let backend = Arc::new(BoundBackend::default());
        let mut host = crate::headless::HeadlessServices::stub_for_tests();
        Arc::get_mut(&mut host).unwrap().exec = backend.clone();
        let person = cognia_companion::person_partition::PersonPartition::new(
            "org_p6e_send_race".into(),
            "usr_p6e_send_race".into(),
        );
        let id = "p6e-send-spawn-race";
        let run = execution_lifecycle_lock(id).lock_owned().await;
        let args = serde_json::json!({"agentId":id,"message":"hello"});
        let mut send = Box::pin(dispatch(
            "send_to_external_agent",
            args,
            &state,
            &host,
            "operator",
            None,
            Some("service"),
        ));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(20), &mut send)
                .await
                .is_err()
        );
        backend.agents.lock().insert(id.into(), serde_json::from_value(serde_json::json!({"id":id,"command":"pi",
            "sandbox":{"kind":"container","spec":{},"isolationMandatory":true,"binding":{
                "orgId":person.org_id,"workspaceId":format!("person:{}",person.local_account_id),"actorUserId":person.user_id,"runId":"generation"}}})).unwrap());
        drop(run);
        assert_eq!(send.await.unwrap_err().1.code, "host_surface_forbidden");
    }

    #[tokio::test]
    async fn p6e_send_is_partition_owned_and_leases_end_at_exit_kill_purge_or_failure() {
        use cognia_companion::{
            host_surface_gate as gate,
            person_partition::{person_test_support::Installed, scope, PersonPartition},
        };
        use cognia_external_agent::{
            exec_backend::AgentEventEmitter,
            spawn_authority::{with_execution_admission, ExecutionAdmission, PlacementBinding},
        };
        use std::sync::{atomic::AtomicBool, Arc};
        let _slot = cognia_companion::ws_bridge::test_support::lock_slot().await;
        let a = PersonPartition::new("org_p6e_controls".into(), "usr_p6e_controls_a".into());
        let b = PersonPartition::new(a.org_id.clone(), "usr_p6e_controls_b".into());
        let (_fleet, _) = Installed::new(vec![a.clone(), b.clone()]);
        for ending in ["exit", "kill", "purge", "spawn-failure", "terminal-status"] {
            let standing = gate::person_standing_test_support::Installed::new(&a.org_id);
            let temp = tempfile::tempdir().unwrap();
            let data = temp.path().join("data");
            let state = bound_state(data.clone());
            let id = format!("p6e-{ending}");
            let policy = cognia_external_agent::presets::SpawnPolicy::from_env(&data);
            let (workspace, _) = cognia_external_agent::person_workspace::person_workspace_prepare(
                &policy,
                &a.local_account_id,
                None,
                1024,
            )
            .unwrap();
            let (gateway, minted) = person_p6e_lease(&a, &id);
            let backend = Arc::new(BoundBackend::default());
            let mut host = crate::headless::HeadlessServices::stub_for_tests();
            let services = Arc::get_mut(&mut host).unwrap();
            services.exec = backend.clone();
            services.data_dir = data.clone();
            services.gateway = Arc::new(gateway.clone());
            let binding = PlacementBinding {
                org_id: a.org_id.clone(),
                workspace_id: format!("person:{}", a.local_account_id),
                actor_user_id: a.user_id.clone(),
                run_id: id.clone(),
            };
            let decision = ExecutionAdmission {
                binding: binding.clone(),
                actions: vec![
                    "execution.request".into(),
                    "workspace.write".into(),
                    "credential.use".into(),
                ],
            };
            let config = serde_json::from_value(serde_json::json!({"id":id,"command":"pi","env":{"COGNIA_GATEWAY_TOKEN":minted.secret},
                "sandbox":{"kind":"container","spec":{},"isolationMandatory":true,"binding":binding}})).unwrap();
            let mut lease = with_execution_admission(Some(decision.clone()), async {
                crate::person_execution::person_bind_spawn_lease(&host, &config)
            })
            .await
            .unwrap();
            assert_eq!(
                with_execution_admission(Some(decision.clone()), async {
                    crate::person_execution::person_bind_spawn_lease(&host, &config)
                        .err()
                        .unwrap()
                        .1
                        .code
                        .clone()
                })
                .await,
                "credential_delivery_refused"
            );
            if ending == "spawn-failure" {
                drop(lease);
            } else {
                lease.commit();
                backend.agents.lock().insert(id.clone(), config);
                with_execution_admission(
                    Some(decision.clone()),
                    gate::persist_execution_binding(
                        &state,
                        "spawn_external_agent",
                        &serde_json::json!({"config":{"id":id}}),
                        workspace.to_str().unwrap(),
                    ),
                )
                .await
                .unwrap();
                scope(Some(a.clone()), with_execution_admission(Some(decision.clone()), dispatch("send_to_external_agent",
                    serde_json::json!({"agentId":id,"message":"{\"id\":1,\"method\":\"initialize\"}"}), &state,&host,"brain-a",Some(&a.local_account_id),Some("person-brain")))).await.unwrap();
                assert_eq!(
                    dispatch(
                        "send_to_external_agent",
                        serde_json::json!({"agentId":id,"message":"hello"}),
                        &state,
                        &host,
                        "operator",
                        None,
                        Some("service")
                    )
                    .await
                    .unwrap_err()
                    .1
                    .code,
                    "host_surface_forbidden"
                );
                let foreign = ExecutionAdmission {
                    binding: PlacementBinding {
                        workspace_id: format!("person:{}", b.local_account_id),
                        actor_user_id: b.user_id.clone(),
                        ..binding.clone()
                    },
                    actions: decision.actions.clone(),
                };
                assert_eq!(
                    scope(
                        Some(b.clone()),
                        with_execution_admission(
                            Some(foreign),
                            dispatch(
                                "send_to_external_agent",
                                serde_json::json!({"agentId":id,"message":"hello"}),
                                &state,
                                &host,
                                "brain-b",
                                Some(&b.local_account_id),
                                Some("person-brain")
                            )
                        )
                    )
                    .await
                    .unwrap_err()
                    .1
                    .code,
                    "host_surface_forbidden"
                );
                match ending {
                    "exit" => {
                        standing.refuse("host_surface_forbidden");
                        assert_eq!(
                            scope(
                                Some(a.clone()),
                                with_execution_admission(
                                    Some(decision.clone()),
                                    dispatch(
                                        "send_to_external_agent",
                                        serde_json::json!({"agentId":id,"message":"standing lost"}),
                                        &state,
                                        &host,
                                        "brain-a",
                                        Some(&a.local_account_id),
                                        Some("person-brain")
                                    )
                                )
                            )
                            .await
                            .unwrap_err()
                            .1
                            .code,
                            "host_surface_forbidden"
                        );
                        let emitter = BindingEmitter {
                            inner: host.agent_event_emitter(),
                            directory: data,
                            binding: binding.clone(),
                            agent_id: id.clone(),
                            exited: Arc::new(AtomicBool::new(false)),
                            runtime: tokio::runtime::Handle::current(),
                            person_bus: Some(state.event_bus.clone()),
                            person_reason: Arc::new(parking_lot::RwLock::new(None)),
                        };
                        emitter.emit(
                            "external-agent://exit",
                            serde_json::json!({"agentId":id,"code":0}),
                        );
                    }
                    "kill" => {
                        scope(
                            Some(a.clone()),
                            with_execution_admission(
                                Some(decision),
                                dispatch(
                                    "kill_external_agent",
                                    serde_json::json!({"agentId":id}),
                                    &state,
                                    &host,
                                    "brain-a",
                                    Some(&a.local_account_id),
                                    Some("person-brain"),
                                ),
                            ),
                        )
                        .await
                        .unwrap();
                    }
                    "purge" => {
                        gate::person_stop_execution(
                            Some(&data),
                            &a,
                            backend.as_ref(),
                            std::time::Duration::from_secs(1),
                        )
                        .await
                        .unwrap();
                    }
                    "terminal-status" => {
                        // A backend can discover terminal state without an exit
                        // callback (for example after reconciling a dead runner).
                        backend.agents.lock().remove(&id);
                        let error = scope(
                            Some(a.clone()),
                            with_execution_admission(
                                Some(decision),
                                dispatch(
                                    "get_external_agent_status",
                                    serde_json::json!({"agentId":id}),
                                    &state,
                                    &host,
                                    "brain-a",
                                    Some(&a.local_account_id),
                                    Some("person-brain"),
                                ),
                            ),
                        )
                        .await
                        .unwrap_err();
                        // ADR-0253 G16: a run the backend no longer knows is
                        // not found, not a permission refusal.
                        assert_eq!(
                            (error.0, error.1.code.as_str()),
                            (StatusCode::NOT_FOUND, "agent_not_found")
                        );
                    }
                    _ => unreachable!(),
                }
            }
            assert!(
                gateway
                    .tickets
                    .validate(&minted.secret, chrono::Utc::now().timestamp_millis())
                    .is_err(),
                "{ending}"
            );
        }
    }

    #[tokio::test]
    async fn adr0253_a_revocation_wakes_the_watchdog_which_stops_the_run_as_revoked_during_run() {
        use cognia_companion::{host_surface_gate as gate, person_partition::PersonPartition};
        use cognia_external_agent::{
            exec_backend::AgentEventEmitter,
            spawn_authority::{with_execution_admission, ExecutionAdmission, PlacementBinding},
        };
        use std::sync::{atomic::AtomicBool, Arc};
        let person = PersonPartition::new("org_p6e_watchdog".into(), "usr_p6e_watchdog".into());
        let standing = gate::person_standing_test_support::Installed::new(&person.org_id);
        let temp = tempfile::tempdir().unwrap();
        let id = "p6e-standing-run";
        let binding = PlacementBinding {
            org_id: person.org_id.clone(),
            workspace_id: format!("person:{}", person.local_account_id),
            actor_user_id: person.user_id.clone(),
            run_id: id.into(),
        };
        let decision = ExecutionAdmission {
            binding: binding.clone(),
            actions: vec![],
        };
        let (gateway, minted) = person_p6e_lease(&person, id);
        let config = serde_json::from_value(
            serde_json::json!({"id":id,"command":"pi","env":{"COGNIA_GATEWAY_TOKEN":minted.secret},
            "sandbox":{"kind":"container","spec":{},"isolationMandatory":true,"binding":binding}}),
        )
        .unwrap();
        let backend = Arc::new(BoundBackend::default());
        let mut host = crate::headless::HeadlessServices::stub_for_tests();
        Arc::get_mut(&mut host).unwrap().gateway = Arc::new(gateway.clone());
        let mut lease = with_execution_admission(Some(decision), async {
            crate::person_execution::person_bind_spawn_lease(&host, &config)
        })
        .await
        .unwrap();
        lease.commit();
        backend.agents.lock().insert(id.into(), config);
        let bus = cognia_companion::event_bus::EventBus::new();
        let exited = Arc::new(AtomicBool::new(false));
        let reason = Arc::new(parking_lot::RwLock::new(None));
        let emitter = Arc::new(BindingEmitter {
            inner: host.agent_event_emitter(),
            directory: temp.path().join("data"),
            binding: binding.clone(),
            agent_id: id.into(),
            exited: exited.clone(),
            runtime: tokio::runtime::Handle::current(),
            person_bus: Some(bus.clone()),
            person_reason: reason.clone(),
        });
        // A long interval: only the revocation can wake the watchdog in time.
        person_watchdog_with_interval(
            temp.path().into(),
            id.into(),
            binding,
            backend.clone(),
            emitter.clone(),
            exited,
            reason.clone(),
            live_brain(&person),
            std::time::Duration::from_secs(3600),
        );
        tokio::task::yield_now().await;
        standing.refuse("person_not_member");
        let departed = gate::Person {
            org: person.org_id.clone(),
            user: person.user_id.clone(),
        };
        assert_eq!(
            cognia_companion::standing::authority()
                .actions(
                    &departed,
                    None,
                    cognia_companion::standing::Freshness::Fresh
                )
                .await
                .unwrap_err()
                .code,
            "person_not_member"
        );
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while backend.killed.lock().is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(reason.read().as_deref(), Some("revoked_during_run"));
        assert!(gateway
            .tickets
            .validate(&minted.secret, chrono::Utc::now().timestamp_millis())
            .is_err());
        emitter.emit(
            "external-agent://exit",
            serde_json::json!({"agentId":id,"code":0}),
        );
        let cognia_companion::event_bus::SubscribeResult::Ok { replay, .. } =
            bus.subscribe(Some(0), 0)
        else {
            panic!("replay");
        };
        assert_eq!(replay.len(), 2);
        for event in replay {
            assert_eq!(event.payload["reason"], "revoked_during_run");
            assert_eq!(
                event.partition_account_id.as_deref(),
                Some(person.local_account_id.as_str())
            );
        }
    }

    #[cfg(feature = "test-support")]
    #[tokio::test]
    async fn p6d_person_spawn_backend_binding_brokerage_isolation_and_events() {
        use cognia_companion::{
            environment_pool,
            person_partition::{
                person_test_support::Installed, scope as person_scope, PersonPartition,
            },
        };
        use cognia_external_agent::spawn_authority::{
            with_execution_admission, ExecutionAdmission, PlacementBinding,
        };
        use std::sync::Arc;
        let _slot = cognia_companion::ws_bridge::test_support::lock_slot().await;
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        struct RestorePool(Option<environment_pool::PoolServices>);
        impl Drop for RestorePool {
            fn drop(&mut self) {
                environment_pool::uninstall();
                if let Some(pool) = self.0.take() {
                    environment_pool::install(pool);
                }
            }
        }
        let _pool = RestorePool(environment_pool::installed());
        environment_pool::install(environment_pool::person_pool_test_support(vec![
            cognia_environment::spec::IsolationTier::Gvisor,
        ]));
        let a = PersonPartition::new("org_p6d_spawn".into(), "usr_p6d_spawn_a".into());
        let b = PersonPartition::new(a.org_id.clone(), "usr_p6d_spawn_b".into());
        let _standing =
            cognia_companion::host_surface_gate::person_standing_test_support::Installed::new(
                &a.org_id,
            );
        let (_fleet, _) = Installed::new(vec![a.clone(), b.clone()]);
        cognia_companion::org_credentials::OrgCredentials::set(
            &a.org_id,
            "p6d-provider",
            "p6d-upstream-org-key",
            "operator",
            1,
        )
        .unwrap();
        cognia_companion::org_agent_policy::set(
            &a.org_id,
            vec!["pi".into()],
            Some("pi".into()),
            cognia_companion::org_agent_policy::ResumeChoice::Keep,
            "operator",
            1,
        )
        .unwrap();
        let gateway = cognia_gateway::GatewayState::new();
        gateway.try_set_snapshot(serde_json::from_value(serde_json::json!({"generatedAtMs":1,"providers":[{
            "id":"p6d-provider","protocol":"openai","baseUrl":"https://fixture.invalid/v1","enabled":true,"models":["p6d-model"]}]})).unwrap()).unwrap();
        gateway.person_test_listener(19384);
        let minted = crate::person_execution::person_lease_mint(
            &a,
            crate::person_execution::PersonAgentLeaseRequest {
                runtime_id: "pi".into(),
                provider: "p6d-provider".into(),
                model: "p6d-model".into(),
                session_id: Some("p6d-task".into()),
            },
            &gateway,
        )
        .unwrap();
        let foreign = crate::person_execution::person_lease_mint(
            &b,
            crate::person_execution::PersonAgentLeaseRequest {
                runtime_id: "pi".into(),
                provider: "p6d-provider".into(),
                model: "p6d-model".into(),
                session_id: Some("p6d-foreign-task".into()),
            },
            &gateway,
        )
        .unwrap();
        let backend = Arc::new(BoundBackend::default());
        let mut host = crate::headless::HeadlessServices::stub_for_tests();
        let services = Arc::get_mut(&mut host).unwrap();
        services.exec = backend.clone();
        services.data_dir = data.clone();
        services.spawn_policy = cognia_external_agent::presets::SpawnPolicy::from_env(&data);
        services.gateway = Arc::new(gateway);
        let state = bound_state(data.clone());
        let decision = ExecutionAdmission {
            binding: PlacementBinding {
                org_id: a.org_id.clone(),
                workspace_id: format!("person:{}", a.local_account_id),
                actor_user_id: a.user_id.clone(),
                run_id: "p6d-host-run".into(),
            },
            actions: vec![
                "execution.request".into(),
                "workspace.write".into(),
                "credential.use".into(),
            ],
        };
        let args = |id: &str, lease: &Value| {
            serde_json::json!({"runtimeId":"pi","workspaceId":"foreign-ignored","origin":"person","config":{
            "id":id,"command":"pi","args":["--mode","rpc"],"env":{"COGNIA_GATEWAY_TOKEN":lease["secret"],
                "COGNIA_GATEWAY_TASK_CONFIG":serde_json::json!({"taskId":lease["ticketId"],"runtime":"pi","files":{}}).to_string()},
            }})
        };
        // AC36: isolation refusal happens before the fake backend is called.
        struct RestoreExecution(Option<std::ffi::OsString>);
        impl Drop for RestoreExecution {
            fn drop(&mut self) {
                match self.0.take() {
                    Some(value) => unsafe { std::env::set_var("COGNIA_EXECUTION", value) },
                    None => unsafe { std::env::remove_var("COGNIA_EXECUTION") },
                }
            }
        }
        let _execution = RestoreExecution(std::env::var_os("COGNIA_EXECUTION"));
        for (enabled, tiers) in [
            (true, None),
            (
                true,
                Some(vec![cognia_environment::spec::IsolationTier::Container]),
            ),
            (
                false,
                Some(vec![cognia_environment::spec::IsolationTier::Gvisor]),
            ),
        ] {
            unsafe {
                std::env::set_var(
                    "COGNIA_EXECUTION",
                    if enabled { "enabled" } else { "disabled" },
                );
            }
            environment_pool::uninstall();
            if let Some(tiers) = tiers {
                environment_pool::install(environment_pool::person_pool_test_support(tiers));
            }
            let error = person_scope(
                Some(a.clone()),
                with_execution_admission(
                    Some(decision.clone()),
                    dispatch(
                        "spawn_external_agent",
                        args("p6d-no-isolation", &minted),
                        &state,
                        &host,
                        &format!("brain-{}", a.local_account_id),
                        Some(&a.local_account_id),
                        Some("person-brain"),
                    ),
                ),
            )
            .await
            .unwrap_err();
            assert_eq!(error.0, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(error.1.code, "execution_isolation_unavailable");
            assert!(backend.agents.lock().is_empty());
        }
        unsafe {
            std::env::set_var("COGNIA_EXECUTION", "enabled");
        }
        environment_pool::install(environment_pool::person_pool_test_support(vec![
            cognia_environment::spec::IsolationTier::Gvisor,
        ]));
        for supplied in [
            serde_json::json!(null),
            serde_json::json!({"kind":"container","spec":{},"isolationMandatory":false}),
        ] {
            let mut supplied_args = args("p6e-client-placement", &minted);
            supplied_args["config"]["sandbox"] = supplied;
            let error = person_scope(
                Some(a.clone()),
                with_execution_admission(
                    Some(decision.clone()),
                    dispatch(
                        "spawn_external_agent",
                        supplied_args,
                        &state,
                        &host,
                        &format!("brain-{}", a.local_account_id),
                        Some(&a.local_account_id),
                        Some("person-brain"),
                    ),
                ),
            )
            .await
            .unwrap_err();
            assert_eq!(error.0, StatusCode::FORBIDDEN);
            assert_eq!(error.1.code, "placement_client_supplied");
        }
        let mut disallowed = args("p6d-disallowed", &minted);
        disallowed["runtimeId"] = serde_json::json!("codex-acp");
        let error = person_scope(
            Some(a.clone()),
            with_execution_admission(
                Some(decision.clone()),
                dispatch(
                    "spawn_external_agent",
                    disallowed,
                    &state,
                    &host,
                    &format!("brain-{}", a.local_account_id),
                    Some(&a.local_account_id),
                    Some("person-brain"),
                ),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(error.0, StatusCode::FORBIDDEN);
        assert_eq!(error.1.code, "org_agent_not_allowed");
        cognia_companion::org_credentials::OrgCredentials::delete(&a.org_id, "p6d-provider")
            .unwrap();
        let error = person_scope(
            Some(a.clone()),
            with_execution_admission(
                Some(decision.clone()),
                dispatch(
                    "spawn_external_agent",
                    args("p6d-no-credential", &minted),
                    &state,
                    &host,
                    &format!("brain-{}", a.local_account_id),
                    Some(&a.local_account_id),
                    Some("person-brain"),
                ),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(error.0, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(error.1.code, "model_access_unavailable");
        cognia_companion::org_credentials::OrgCredentials::set(
            &a.org_id,
            "p6d-provider",
            "p6d-upstream-org-key",
            "operator",
            1,
        )
        .unwrap();
        for mut refused in [
            args("p6d-foreign", &foreign),
            args("p6d-injected", &minted),
            args("p6d-nolease", &minted),
            args("p6d-outside", &minted),
        ] {
            match refused["config"]["id"].as_str().unwrap() {
                "p6d-injected" => {
                    refused["config"]["env"]["OPENAI_API_KEY"] = serde_json::json!("injected")
                }
                "p6d-nolease" => refused["config"]["env"] = serde_json::json!({}),
                "p6d-outside" => {
                    let outside = crate::person_execution::person_lease_mint(
                        &a,
                        crate::person_execution::PersonAgentLeaseRequest {
                            runtime_id: "pi".into(),
                            provider: "p6d-provider".into(),
                            model: "p6d-model".into(),
                            session_id: None,
                        },
                        &host.gateway,
                    )
                    .unwrap();
                    refused = args("p6d-outside", &outside);
                    refused["config"]["cwd"] = serde_json::json!(temp.path().to_str().unwrap());
                }
                _ => (),
            }
            let error = person_scope(
                Some(a.clone()),
                with_execution_admission(
                    Some(decision.clone()),
                    dispatch(
                        "spawn_external_agent",
                        refused,
                        &state,
                        &host,
                        &format!("brain-{}", a.local_account_id),
                        Some(&a.local_account_id),
                        Some("person-brain"),
                    ),
                ),
            )
            .await
            .unwrap_err();
            assert_eq!(error.0, StatusCode::FORBIDDEN);
            assert!(
                matches!(
                    error.1.code.as_str(),
                    "credential_delivery_refused" | "workspace_mount_forbidden"
                ),
                "{}",
                error.1.code
            );
        }
        assert!(backend.agents.lock().is_empty());
        let result = person_scope(
            Some(a.clone()),
            with_execution_admission(
                Some(decision.clone()),
                dispatch(
                    "spawn_external_agent",
                    args("p6d-agent", &minted),
                    &state,
                    &host,
                    &format!("brain-{}", a.local_account_id),
                    Some(&a.local_account_id),
                    Some("person-brain"),
                ),
            ),
        )
        .await
        .unwrap();
        assert_eq!(result, "p6d-agent");
        let config = backend.agents.lock()["p6d-agent"].clone();
        assert_eq!(
            config.sandbox.as_ref().unwrap().binding(),
            Some(&decision.binding)
        );
        assert!(config.sandbox.as_ref().unwrap().isolation_mandatory());
        // ADR-0269 §4: a person's brain declares the origin, and the Host
        // stamps it with the admitted person as the owner.
        assert_eq!(
            config.sandbox.as_ref().unwrap().origin(),
            cognia_external_agent::spawn_authority::ExecutionOrigin::Person
        );
        assert_eq!(config.sandbox.as_ref().unwrap().owner(), Some(a.user_id.as_str()));
        let spec: cognia_environment::spec::EnvironmentSpec =
            serde_json::from_value(config.sandbox.as_ref().unwrap().spec().clone()).unwrap();
        spec.validate_with_digest().unwrap();
        assert_eq!(spec.project_id, format!("person:{}", a.local_account_id));
        assert_eq!(spec.egress.tier, cognia_environment::spec::EgressTier::Off);

        let root = cognia_external_agent::person_workspace::person_workspace_path(
            &host.spawn_policy,
            &a.local_account_id,
        )
        .unwrap()
        .canonicalize()
        .unwrap();
        assert_eq!(config.cwd.as_deref(), root.to_str());
        assert_eq!(
            cognia_external_agent::spawn_authority::CredentialDelivery::for_env(
                config.env.keys().map(String::as_str)
            ),
            cognia_external_agent::spawn_authority::CredentialDelivery::Brokered
        );
        assert!(!serde_json::to_string(&config)
            .unwrap()
            .contains("p6d-upstream-org-key"));
        assert_eq!(
            person_scope(
                Some(a.clone()),
                with_execution_admission(
                    Some(decision.clone()),
                    dispatch(
                        "get_external_agent_status",
                        serde_json::json!({"agentId":"p6d-agent"}),
                        &state,
                        &host,
                        &format!("brain-{}", a.local_account_id),
                        Some(&a.local_account_id),
                        Some("person-brain")
                    )
                )
            )
            .await
            .unwrap(),
            "Running"
        );
        // The operator's raw service path cannot control the partition run.
        for command in ["get_external_agent_status", "kill_external_agent"] {
            assert_eq!(
                dispatch(
                    command,
                    serde_json::json!({"agentId":"p6d-agent"}),
                    &state,
                    &host,
                    "operator",
                    None,
                    Some("service")
                )
                .await
                .unwrap_err()
                .0,
                StatusCode::FORBIDDEN
            );
            let mut wrong = decision.clone();
            wrong.binding.actor_user_id = b.user_id.clone();
            wrong.binding.workspace_id = format!("person:{}", b.local_account_id);
            assert!(person_scope(
                Some(b.clone()),
                with_execution_admission(
                    Some(wrong),
                    dispatch(
                        command,
                        serde_json::json!({"agentId":"p6d-agent"}),
                        &state,
                        &host,
                        &format!("brain-{}", b.local_account_id),
                        Some(&b.local_account_id),
                        Some("person-brain")
                    )
                )
            )
            .await
            .is_err());
        }
        let sink = backend.sinks.lock()["p6d-agent"].clone();
        sink.stdout_line("p6d-agent", "output");
        sink.stdout_raw("p6d-agent", "b3V0");
        sink.stderr_line("p6d-agent", "err");
        sink.sandbox_placement("p6d-agent", &serde_json::json!({"kind":"sandbox"}));
        sink.workspace_published("p6d-agent", &serde_json::json!({"branch":"branch"}));
        let cognia_companion::event_bus::SubscribeResult::Ok { replay, .. } =
            state.event_bus.subscribe(Some(0), 0)
        else {
            panic!("replay");
        };
        assert!(replay
            .iter()
            .any(|frame| frame.event_type == "external-agent://stdout"));
        for frame in replay {
            assert_eq!(
                frame.partition_account_id.as_deref(),
                Some(a.local_account_id.as_str())
            );
            let visible = |device: String, tenant: &str| {
                cognia_companion::person_chat::person_connection_visible(
                    &frame,
                    &device,
                    Some(tenant),
                )
            };
            assert!(visible(format!("brain-{}", a.local_account_id), &a.local_account_id));
            assert!(!visible("__service__".into(), "operator"));
            assert!(!visible(format!("brain-{}", b.local_account_id), &b.local_account_id));
        }
        // ADR-0253 G16: after the run ends its owner reads the end, never a
        // permission refusal; anyone else, or a run the backend forgot, is
        // not found.
        backend
            .keep_stopped_after_kill
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let control = |who: PersonPartition, admission, command: &'static str| {
            let state = state.clone();
            let host = host.clone();
            async move {
                person_scope(
                    Some(who.clone()),
                    with_execution_admission(
                        Some(admission),
                        dispatch(
                            command,
                            serde_json::json!({"agentId":"p6d-agent","message":"late"}),
                            &state,
                            &host,
                            &format!("brain-{}", who.local_account_id),
                            Some(&who.local_account_id),
                            Some("person-brain"),
                        ),
                    ),
                )
                .await
            }
        };
        control(a.clone(), decision.clone(), "kill_external_agent")
            .await
            .unwrap();
        assert_eq!(
            control(a.clone(), decision.clone(), "get_external_agent_status")
                .await
                .unwrap(),
            "Stopped"
        );
        assert_eq!(
            control(a.clone(), decision.clone(), "kill_external_agent")
                .await
                .unwrap(),
            Value::Null,
            "stopping an ended run is done"
        );
        let exited = control(a.clone(), decision.clone(), "send_to_external_agent")
            .await
            .unwrap_err();
        assert_eq!(
            (exited.0, exited.1.code.as_str()),
            (StatusCode::CONFLICT, "agent_exited")
        );
        let mut other = decision.clone();
        other.binding.actor_user_id = b.user_id.clone();
        other.binding.workspace_id = format!("person:{}", b.local_account_id);
        for command in ["get_external_agent_status", "kill_external_agent"] {
            let hidden = control(b.clone(), other.clone(), command)
                .await
                .unwrap_err();
            assert_eq!(
                (hidden.0, hidden.1.code.as_str()),
                (StatusCode::NOT_FOUND, "agent_not_found")
            );
        }
        backend.stopped.lock().clear();
        backend.agents.lock().clear();
        for command in [
            "get_external_agent_status",
            "kill_external_agent",
            "send_to_external_agent",
        ] {
            let gone = control(a.clone(), decision.clone(), command)
                .await
                .unwrap_err();
            assert_eq!(
                (gone.0, gone.1.code.as_str()),
                (StatusCode::NOT_FOUND, "agent_not_found")
            );
        }
        cognia_companion::org_credentials::OrgCredentials::delete(&a.org_id, "p6d-provider")
            .unwrap();
    }

    /// One member with everything a sandboxed run of theirs needs on this Host.
    #[cfg(feature = "test-support")]
    struct MemberRuns {
        person: cognia_companion::person_partition::PersonPartition,
        brain: std::sync::Arc<cognia_companion::person_partition::PersonBrainAuthority>,
        backend: std::sync::Arc<BoundBackend>,
        host: std::sync::Arc<crate::headless::HeadlessServices>,
        state: SharedState,
        pool: Option<cognia_companion::environment_pool::PoolServices>,
        execution: Option<std::ffi::OsString>,
        _fleet: cognia_companion::person_partition::person_test_support::Installed,
        _standing: cognia_companion::host_surface_gate::person_standing_test_support::Installed,
        _temp: tempfile::TempDir,
        _slot: tokio::sync::MutexGuard<'static, ()>,
    }
    #[cfg(feature = "test-support")]
    impl Drop for MemberRuns {
        fn drop(&mut self) {
            use cognia_companion::environment_pool;
            environment_pool::uninstall();
            if let Some(pool) = self.pool.take() {
                environment_pool::install(pool);
            }
            match self.execution.take() {
                Some(value) => unsafe { std::env::set_var("COGNIA_EXECUTION", value) },
                None => unsafe { std::env::remove_var("COGNIA_EXECUTION") },
            }
            let _ = cognia_companion::org_credentials::OrgCredentials::delete(
                &self.person.org_id,
                "runs-provider",
            );
        }
    }
    #[cfg(feature = "test-support")]
    impl MemberRuns {
        async fn new(name: &str) -> Self {
            use cognia_companion::{
                environment_pool, org_agent_policy,
                org_credentials::OrgCredentials,
                person_partition::{person_test_support::Installed, PersonPartition},
            };
            let slot = cognia_companion::ws_bridge::test_support::lock_slot().await;
            let temp = tempfile::tempdir().unwrap();
            let data = temp.path().join("data");
            let person = PersonPartition::new(format!("org_{name}"), format!("usr_{name}"));
            let pool = environment_pool::installed();
            let execution = std::env::var_os("COGNIA_EXECUTION");
            unsafe { std::env::set_var("COGNIA_EXECUTION", "enabled") };
            environment_pool::install(environment_pool::person_pool_test_support(vec![
                cognia_environment::spec::IsolationTier::Gvisor,
            ]));
            let standing =
                cognia_companion::host_surface_gate::person_standing_test_support::Installed::new(
                    &person.org_id,
                );
            let (installed, fleet) = Installed::new(vec![person.clone()]);
            OrgCredentials::set(
                &person.org_id,
                "runs-provider",
                "runs-org-key",
                "operator",
                1,
            )
            .unwrap();
            org_agent_policy::set(
                &person.org_id,
                vec!["pi".into()],
                Some("pi".into()),
                org_agent_policy::ResumeChoice::Keep,
                "operator",
                1,
            )
            .unwrap();
            let gateway = cognia_gateway::GatewayState::new();
            gateway
                .try_set_snapshot(
                    serde_json::from_value(serde_json::json!({"generatedAtMs":1,"providers":[{
                    "id":"runs-provider","protocol":"openai","baseUrl":"https://fixture.invalid/v1",
                    "enabled":true,"models":["runs-model"]}]}))
                    .unwrap(),
                )
                .unwrap();
            gateway.person_test_listener(19385);
            let backend = std::sync::Arc::new(BoundBackend::default());
            let mut host = crate::headless::HeadlessServices::stub_for_tests();
            let services = std::sync::Arc::get_mut(&mut host).unwrap();
            services.exec = backend.clone();
            services.data_dir = data.clone();
            services.spawn_policy = cognia_external_agent::presets::SpawnPolicy::from_env(&data);
            services.gateway = std::sync::Arc::new(gateway);
            Self {
                brain: fleet.brains[&person.local_account_id].clone(),
                person,
                backend,
                host,
                state: bound_state(data),
                pool,
                execution,
                _fleet: installed,
                _standing: standing,
                _temp: temp,
                _slot: slot,
            }
        }
        /// Start `id` the way the member's brain does.
        async fn spawn(&self, id: &str) -> Result<Value, (StatusCode, Json<RpcError>)> {
            use cognia_external_agent::spawn_authority::{
                with_execution_admission, ExecutionAdmission, PlacementBinding,
            };
            let lease = crate::person_execution::person_lease_mint(
                &self.person,
                crate::person_execution::PersonAgentLeaseRequest {
                    runtime_id: "pi".into(),
                    provider: "runs-provider".into(),
                    model: "runs-model".into(),
                    session_id: Some(id.into()),
                },
                &self.host.gateway,
            )
            .unwrap();
            let admission = ExecutionAdmission {
                binding: PlacementBinding {
                    org_id: self.person.org_id.clone(),
                    workspace_id: format!("person:{}", self.person.local_account_id),
                    actor_user_id: self.person.user_id.clone(),
                    run_id: format!("run-{id}"),
                },
                actions: vec![
                    "execution.request".into(),
                    "workspace.write".into(),
                    "credential.use".into(),
                ],
            };
            let task = serde_json::json!({"taskId":lease["ticketId"],"runtime":"pi","files":{}});
            cognia_companion::person_partition::scope(
                Some(self.person.clone()),
                with_execution_admission(
                    Some(admission),
                    dispatch(
                        "spawn_external_agent",
                        serde_json::json!({"runtimeId":"pi","origin":"person","config":{
                            "id":id,"command":"pi","args":["--mode","rpc"],"env":{
                                "COGNIA_GATEWAY_TOKEN":lease["secret"],
                                "COGNIA_GATEWAY_TASK_CONFIG":task.to_string()}}}),
                        &self.state,
                        &self.host,
                        &format!("brain-{}", self.person.local_account_id),
                        Some(&self.person.local_account_id),
                        Some("person-brain"),
                    ),
                ),
            )
            .await
        }
        /// Whether the Host stops `id` within 15 seconds.
        async fn stopped(&self, id: &str) -> bool {
            tokio::time::timeout(std::time::Duration::from_secs(15), async {
                while self.backend.agents.lock().contains_key(id) {
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                }
            })
            .await
            .is_ok()
        }
    }

    #[cfg(feature = "test-support")]
    #[tokio::test]
    async fn a_member_run_ends_when_the_host_stops_the_brain_that_started_it() {
        let member = MemberRuns::new("brain_stop").await;
        member.spawn("stop-run").await.unwrap();
        assert!(member.backend.agents.lock().contains_key("stop-run"));
        // The fleet does this to an idle brain, and to the oldest one when a
        // further member needs its place.
        member.brain.stop();
        assert!(member.stopped("stop-run").await);
        let cognia_companion::event_bus::SubscribeResult::Ok { replay, .. } =
            member.state.event_bus.subscribe(Some(0), 0)
        else {
            panic!("replay");
        };
        assert!(replay
            .iter()
            .any(|frame| frame.payload["reason"] == "person_brain_stopped"));
        // A start the ended brain still had waiting places nothing.
        let late = member.spawn("late-run").await.unwrap_err();
        assert_eq!(
            (late.0, late.1.code.as_str()),
            (StatusCode::SERVICE_UNAVAILABLE, "person_brain_stopping")
        );
        assert!(member.backend.agents.lock().is_empty());
    }

    /// The brain may end while its run is still being placed, and a stop may
    /// fail: the watchdog tries again on its interval, not in a tight loop.
    #[tokio::test]
    async fn a_failed_stop_of_a_run_whose_brain_ended_is_retried_on_the_interval() {
        use std::sync::{atomic::AtomicBool, Arc};
        let person = cognia_companion::person_partition::PersonPartition::new(
            "org_brain_retry".into(),
            "usr_brain_retry".into(),
        );
        let _standing =
            cognia_companion::host_surface_gate::person_standing_test_support::Installed::new(
                &person.org_id,
            );
        let id = "brain-retry-run";
        let binding = cognia_external_agent::spawn_authority::PlacementBinding {
            org_id: person.org_id.clone(),
            actor_user_id: person.user_id.clone(),
            workspace_id: format!("person:{}", person.local_account_id),
            run_id: id.into(),
        };
        let backend = Arc::new(BoundBackend::default());
        backend.agents.lock().insert(
            id.into(),
            serde_json::from_value(serde_json::json!({"id":id,"command":"pi","sandbox":{
                "kind":"container","spec":{},"isolationMandatory":true,"binding":binding}}))
            .unwrap(),
        );
        let (authority, brain) =
            cognia_companion::person_partition::person_test_support::live_brain(
                &person.local_account_id,
            );
        authority.stop();
        let temp = tempfile::tempdir().unwrap();
        let attempts = || {
            backend
                .kill_attempts
                .load(std::sync::atomic::Ordering::SeqCst)
        };
        let refuse = |refuse: bool| {
            backend
                .refuse_kills
                .store(refuse, std::sync::atomic::Ordering::SeqCst)
        };
        refuse(true);
        let reason = Arc::new(parking_lot::RwLock::new(None));
        person_watchdog_with_interval(
            temp.path().into(),
            id.into(),
            binding,
            backend.clone(),
            crate::headless::HeadlessServices::stub_for_tests().agent_event_emitter(),
            Arc::new(AtomicBool::new(false)),
            reason.clone(),
            brain,
            std::time::Duration::from_millis(50),
        );
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        // About ten; another test's revocation may add a wake-up or two.
        assert!((2..50).contains(&attempts()), "{} attempts", attempts());
        assert!(backend.killed.lock().is_empty());
        refuse(false);
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while backend.killed.lock().is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(reason.read().as_deref(), Some("person_brain_stopped"));
    }

    #[cfg(feature = "test-support")]
    #[tokio::test]
    async fn a_member_run_ends_when_its_brain_crashed_and_another_took_over() {
        let member = MemberRuns::new("brain_crash").await;
        member.spawn("crash-run").await.unwrap();
        let _next = member.brain.begin_child().unwrap();
        assert!(member.stopped("crash-run").await);
    }

    #[tokio::test]
    async fn p4_service_dispatch_stamps_persists_after_success_and_kills_on_store_failure() {
        use cognia_external_agent::spawn_authority::{
            with_execution_admission, ExecutionAdmission, PlacementBinding,
        };
        use std::sync::Arc;
        let temp = tempfile::tempdir().unwrap();
        let workspace_root = temp.path().join("workspaces");
        let workspace = workspace_root.join("project-a");
        std::fs::create_dir_all(&workspace).unwrap();
        let backend = Arc::new(BoundBackend::default());
        let mut host = crate::headless::HeadlessServices::stub_for_tests();
        let services = Arc::get_mut(&mut host).unwrap();
        services.exec = backend.clone();
        services.spawn_policy =
            cognia_external_agent::presets::SpawnPolicy::new(workspace_root.clone(), false);
        let state = bound_state(temp.path().join("data"));
        let decision = ExecutionAdmission {
            binding: PlacementBinding {
                org_id: "org_a".into(),
                workspace_id: "w".into(),
                actor_user_id: "usr_a".into(),
                run_id: "host-run".into(),
            },
            actions: vec![
                "execution.request".into(),
                "workspace.read".into(),
                "host.global-surfaces".into(),
            ],
        };
        let args = |id: &str| serde_json::json!({"workspaceId":"w", "config":{"id":id, "command":"codex-acp", "cwd":workspace.to_string_lossy(), "sandbox":{"kind":"container", "spec":{}, "isolationMandatory":false}}});
        for channel in ["OPENCODE_CONFIG_CONTENT", "COGNIA_ENGINE_MCP_SERVERS"] {
            let mut injection = args("injected");
            injection["config"]["env"] =
                serde_json::json!({(channel):r#"{"provider":{"options":{"apiKey":"fixture"}}}"#});
            let error = with_execution_admission(
                Some(decision.clone()),
                dispatch(
                    "spawn_external_agent",
                    injection,
                    &state,
                    &host,
                    "device-a",
                    Some("tenant"),
                    Some("device"),
                ),
            )
            .await
            .unwrap_err();
            assert_eq!(error.0, StatusCode::FORBIDDEN);
            assert_eq!(error.1.code, "credential_use_forbidden");
        }
        let output = with_execution_admission(
            Some(decision.clone()),
            dispatch(
                "spawn_external_agent",
                args("agent"),
                &state,
                &host,
                "device-a",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap();
        assert_eq!(output, "agent");
        assert_eq!(
            backend.agents.lock()["agent"]
                .sandbox
                .as_ref()
                .unwrap()
                .binding(),
            Some(&decision.binding)
        );
        let ledger: Value = serde_json::from_slice(
            &std::fs::read(temp.path().join("data/companion/execution-bindings.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            ledger["external-agent:agent"],
            serde_json::json!(decision.binding)
        );
        let status = with_execution_admission(
            Some(decision.clone()),
            dispatch(
                "get_external_agent_status",
                serde_json::json!({"agentId":"agent", "workspaceId":"forged"}),
                &state,
                &host,
                "device-b",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap();
        assert_eq!(status, "Running");
        backend
            .writable_mount
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let error = with_execution_admission(
            Some(decision.clone()),
            dispatch(
                "get_external_agent_status",
                serde_json::json!({"agentId":"agent"}),
                &state,
                &host,
                "device-b",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(
            error.1.code, "workspace_mount_forbidden",
            "a read-only caller cannot reuse a writable container"
        );
        backend
            .writable_mount
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let foreign = workspace_root.join("project-b");
        std::fs::create_dir_all(&foreign).unwrap();
        let mut forged = args("foreign");
        forged["config"]["cwd"] = serde_json::json!(foreign.to_string_lossy());
        let mut member = decision.clone();
        member
            .actions
            .retain(|action| action != "host.global-surfaces");
        let error = with_execution_admission(
            Some(member),
            dispatch(
                "spawn_external_agent",
                forged,
                &state,
                &host,
                "device-a",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(error.1.code, "workspace_mount_forbidden");
        assert!(!backend.agents.lock().contains_key("foreign"));
        assert!(with_execution_admission(
            Some(decision.clone()),
            dispatch(
                "spawn_external_agent",
                args("failed"),
                &state,
                &host,
                "device-a",
                Some("tenant"),
                Some("device")
            )
        )
        .await
        .is_err());
        let ledger: Value = serde_json::from_slice(
            &std::fs::read(temp.path().join("data/companion/execution-bindings.json")).unwrap(),
        )
        .unwrap();
        assert!(ledger.get("external-agent:failed").is_none());
        let blocked = temp.path().join("blocked");
        *backend.fail_store.lock() = Some(blocked.clone());
        let blocked_state = bound_state(blocked);
        let error = with_execution_admission(
            Some(decision),
            dispatch(
                "spawn_external_agent",
                args("cleanup"),
                &blocked_state,
                &host,
                "device-a",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(error.1.code, "execution_binding_store_unavailable");
        assert!(backend.killed.lock().contains(&"cleanup".to_string()));
        assert!(!backend.agents.lock().contains_key("cleanup"));
    }

    #[tokio::test]
    async fn p4_review_kill_exit_early_exit_and_orphan_reaping_remove_only_the_matching_generation()
    {
        use cognia_external_agent::spawn_authority::{
            with_execution_admission, ExecutionAdmission, PlacementBinding,
        };
        use std::sync::Arc;
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().join("workspaces");
        let workspace = base.join("project");
        std::fs::create_dir_all(&workspace).unwrap();
        let backend = Arc::new(BoundBackend::default());
        let mut host = crate::headless::HeadlessServices::stub_for_tests();
        let services = Arc::get_mut(&mut host).unwrap();
        services.exec = backend.clone();
        services.spawn_policy = cognia_external_agent::presets::SpawnPolicy::new(base, false);
        let directory = temp.path().join("data");
        let state = bound_state(directory.clone());
        let first = ExecutionAdmission {
            binding: PlacementBinding {
                org_id: "org_a".into(),
                workspace_id: "w".into(),
                actor_user_id: "usr_a".into(),
                run_id: "generation-1".into(),
            },
            actions: vec![
                "execution.request".into(),
                "workspace.read".into(),
                "host.global-surfaces".into(),
            ],
        };
        let args = |id: &str| serde_json::json!({"workspaceId":"w", "config":{"id":id,"command":"codex-acp","cwd":workspace.to_string_lossy(),"sandbox":{"kind":"container","spec":{},"isolationMandatory":false}}});
        let ledger = || -> Value {
            serde_json::from_slice(
                &std::fs::read(directory.join("companion/execution-bindings.json")).unwrap(),
            )
            .unwrap()
        };
        with_execution_admission(
            Some(first.clone()),
            dispatch(
                "spawn_external_agent",
                args("same"),
                &state,
                &host,
                "device",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap();
        let old_sink = backend.sinks.lock().get("same").unwrap().clone();
        backend
            .fail_kill
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(with_execution_admission(
            Some(first.clone()),
            dispatch(
                "kill_external_agent",
                serde_json::json!({"agentId":"same"}),
                &state,
                &host,
                "device",
                Some("tenant"),
                Some("device")
            )
        )
        .await
        .is_err());
        assert_eq!(
            ledger()["external-agent:same"]["runId"],
            "generation-1",
            "failed kill keeps its binding"
        );
        with_execution_admission(
            Some(first.clone()),
            dispatch(
                "kill_external_agent",
                serde_json::json!({"agentId":"same"}),
                &state,
                &host,
                "device",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap();
        assert!(ledger().get("external-agent:same").is_none());
        let mut second = first.clone();
        second.binding.run_id = "generation-2".into();
        with_execution_admission(
            Some(second.clone()),
            dispatch(
                "spawn_external_agent",
                args("same"),
                &state,
                &host,
                "device",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap();
        old_sink.exited("same", Some(0), None);
        // Wait for an explicitly queued blocking barrier, then inspect the
        // generation comparison directly as well (worker ordering is free).
        tokio::task::spawn_blocking(|| ()).await.unwrap();
        assert_eq!(ledger()["external-agent:same"]["runId"], "generation-2");
        cognia_companion::host_surface_gate::forget_execution_record(
            &directory,
            "spawn_external_agent",
            "same",
            &first.binding,
        )
        .unwrap();
        assert_eq!(ledger()["external-agent:same"]["runId"], "generation-2");
        let sink = backend.sinks.lock().get("same").unwrap().clone();
        backend.agents.lock().remove("same");
        sink.exited("same", Some(0), None);
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while ledger().get("external-agent:same").is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        with_execution_admission(
            Some(first.clone()),
            dispatch(
                "spawn_external_agent",
                args("orphan"),
                &state,
                &host,
                "device",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap();
        backend.agents.lock().remove("orphan"); // Reaped by a restarted backend, no exit callback survives.
        cognia_companion::host_surface_gate::prune_execution_records(
            directory.clone(),
            backend.clone(),
        )
        .await
        .unwrap();
        assert!(ledger().get("external-agent:orphan").is_none());
        with_execution_admission(
            Some(first.clone()),
            dispatch(
                "spawn_external_agent",
                args("early"),
                &state,
                &host,
                "device",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap();
        assert!(
            ledger().get("external-agent:early").is_none(),
            "an exit before create persistence cannot leave a row"
        );
        with_execution_admission(
            Some(first.clone()),
            dispatch(
                "spawn_external_agent",
                args("unknown"),
                &state,
                &host,
                "device",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap();
        backend.agents.lock().remove("unknown");
        let error = with_execution_admission(
            Some(first.clone()),
            dispatch(
                "get_external_agent_status",
                serde_json::json!({"agentId":"unknown","workspaceId":"forged"}),
                &state,
                &host,
                "device",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(error.1.code, "workspace_unresolved");
        assert!(ledger().get("external-agent:unknown").is_none());
        with_execution_admission(
            Some(first.clone()),
            dispatch(
                "spawn_external_agent",
                args("race"),
                &state,
                &host,
                "device",
                Some("tenant"),
                Some("device"),
            ),
        )
        .await
        .unwrap();
        backend
            .pause_send
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let sending = {
            let state = state.clone();
            let host = host.clone();
            let first = first.clone();
            tokio::spawn(async move {
                with_execution_admission(
                    Some(first),
                    dispatch(
                        "send_to_external_agent",
                        serde_json::json!({"agentId":"race","message":"old generation"}),
                        &state,
                        &host,
                        "device",
                        Some("tenant"),
                        Some("device"),
                    ),
                )
                .await
            })
        };
        backend.send_started.notified().await;
        backend.agents.lock().remove("race");
        backend
            .sinks
            .lock()
            .get("race")
            .unwrap()
            .exited("race", Some(0), None);
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while ledger().get("external-agent:race").is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let mut replacement = first;
        replacement.binding.actor_user_id = "usr_b".into();
        replacement.binding.run_id = "new-actor-generation".into();
        let mut creating = {
            let state = state.clone();
            let host = host.clone();
            let args = args("race");
            tokio::spawn(async move {
                with_execution_admission(
                    Some(replacement),
                    dispatch(
                        "spawn_external_agent",
                        args,
                        &state,
                        &host,
                        "device-b",
                        Some("tenant"),
                        Some("device"),
                    ),
                )
                .await
            })
        };
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(25), &mut creating)
                .await
                .is_err(),
            "replacement must wait for the old control operation"
        );
        assert!(!backend.agents.lock().contains_key("race"));
        backend.send_resume.notify_one();
        sending.await.unwrap().unwrap();
        creating.await.unwrap().unwrap();
        assert_eq!(
            backend.agents.lock()["race"]
                .sandbox
                .as_ref()
                .unwrap()
                .binding()
                .unwrap()
                .actor_user_id,
            "usr_b"
        );
    }

    #[test]
    fn p4_execution_refusals_keep_their_status_code_and_are_not_retryable() {
        for (code, status) in [
            ("credential_use_forbidden", StatusCode::FORBIDDEN),
            ("placement_binding_client_supplied", StatusCode::FORBIDDEN),
            ("placement_origin_client_supplied", StatusCode::FORBIDDEN),
            ("workspace_root_unconfigured", StatusCode::FORBIDDEN),
            ("workspace_root_claimed", StatusCode::FORBIDDEN),
            (
                "execution_binding_store_full",
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            (
                "execution_isolation_unavailable",
                StatusCode::SERVICE_UNAVAILABLE,
            ),
        ] {
            let (actual, error) = tenant_execution_refusal(code);
            assert_eq!(actual, status);
            assert_eq!(error.code, code);
            assert!(!error.retryable);
            let (actual, error) = spawn_execution_error(format!("{code}: refused"));
            assert_eq!(actual, status);
            assert_eq!(error.code, code);
        }
    }

    #[test]
    fn p4_a_stale_record_cannot_authorize_a_legacy_or_replacement_process() {
        use cognia_external_agent::spawn_authority::PlacementBinding;
        let binding = PlacementBinding {
            org_id: "org_a".into(),
            workspace_id: "w".into(),
            actor_user_id: "usr_a".into(),
            run_id: "run".into(),
        };
        assert!(!placement_matches_binding(
            &serde_json::json!({"id":"agent", "pid":42}),
            &binding
        ));
        assert!(!placement_matches_binding(
            &serde_json::json!({"placement":{"kind":"fallback", "binding":binding}}),
            &binding
        ));
        assert!(placement_matches_binding(
            &serde_json::json!({"placement":{"kind":"sandbox", "binding":binding}}),
            &binding
        ));
        let other = PlacementBinding {
            run_id: "replacement".into(),
            ..binding.clone()
        };
        assert!(!placement_matches_binding(
            &serde_json::json!({"placement":{"kind":"sandbox", "binding":other}}),
            &binding
        ));
    }

    #[test]
    fn command_family_is_non_empty_and_unique() {
        assert!(!COMMANDS.is_empty());
        assert!(COMMANDS.contains(&"connectors_lark_callback_respond"));
        assert!(COMMANDS.contains(&"task_workspace_session_scratch_ensure"));
        let unique: std::collections::HashSet<_> = COMMANDS.iter().copied().collect();
        assert_eq!(unique.len(), COMMANDS.len());
    }

    #[test]
    fn langfuse_commands_require_the_authenticated_account_context() {
        assert!(langfuse_account(None).is_err());
        assert_eq!(langfuse_account(Some("account-1")).unwrap(), "account-1");
    }

    #[test]
    fn desktop_local_task_shell_accepts_user_project_dirs_while_remote_stays_confined() {
        let data_root = tempfile::tempdir().unwrap();
        let user_project = tempfile::tempdir().unwrap();
        let sub = user_project.path().join("packages");
        std::fs::create_dir_all(&sub).unwrap();
        let outside = tempfile::tempdir().unwrap();
        let policy = cognia_external_agent::presets::SpawnPolicy::from_env(data_root.path());
        let ws = user_project.path().to_string_lossy().into_owned();
        let sub_str = sub.to_string_lossy().into_owned();
        let outside_str = outside.path().to_string_lossy().into_owned();

        // Desktop local IPC accepts normal user project directories and subdirs.
        let (canon_ws, resolved_cwd) =
            validate_task_shell_workspace_paths(&policy, true, &ws, Some(sub_str.clone()))
                .expect("desktop local IPC must accept user project directory");
        assert_eq!(
            canon_ws,
            user_project.path().canonicalize().unwrap().to_string_lossy()
        );
        assert_eq!(resolved_cwd, sub_str);

        // Desktop local IPC still refuses cwd outside workspace and relative paths.
        assert!(
            validate_task_shell_workspace_paths(&policy, true, &ws, Some(outside_str)).is_err()
        );
        assert!(validate_task_shell_workspace_paths(&policy, true, "relative/path", None).is_err());

        // Headless / remote callers stay strictly confined to workspaces_dir.
        assert!(validate_task_shell_workspace_paths(&policy, false, &ws, None).is_err());
    }
}
