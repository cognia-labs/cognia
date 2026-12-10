use super::*;

pub(super) const COMMANDS: &[&str] = &[
    "read_text_file",
    "write_text_file",
    "write_text_file_confined",
    "ensure_dir",
    "ensure_dir_confined",
    "default_export_dir",
    "fs_search_workspace",
    "fs_search_content_workspace",
    "fs_read_workspace_file",
    "fs_read_workspace_file_versioned",
    "fs_read_workspace_file_base64",
    "fs_read_workspace_file_chunk",
    "fs_write_workspace_file",
    "project_environment_execute",
    "project_environment_cancel",
    "project_environment_secret_list",
    "project_environment_secret_preflight",
    "project_environment_secret_set",
    "project_environment_secret_grant",
    "project_environment_secret_delete",
    "task_workspace_status",
    "task_workspace_begin",
    "task_workspace_bundle_begin",
    "task_workspace_bundle_turn_begin",
    "task_workspace_bundle_turn_settle",
    "task_workspace_bundle_turn_abort",
    "task_workspace_bundle_turn_get",
    "task_workspace_managed_get",
    "task_workspace_managed_list",
    "task_workspace_environment_list",
    "task_workspace_bundle_get",
    "task_workspace_bundle_list",
    "task_workspace_bundle_acquire",
    "task_workspace_bundle_apply",
    "task_workspace_bundle_handoff_retry",
    "task_workspace_bundle_handoff_get",
    "task_workspace_bundle_handoff_undo",
    "task_workspace_bundle_handoff_undo_get",
    "task_workspace_reconcile",
    "task_workspace_policy_get",
    "task_workspace_policy_set",
    "task_workspace_port_lease_get",
    "task_workspace_port_lease_ensure",
    "task_workspace_port_lease_resolve",
    "task_workspace_port_lease_resolve_ensure",
    "task_workspace_port_lease_subject_ensure",
    "task_workspace_port_lease_subject_get",
    "task_workspace_port_lease_subject_release",
    "task_workspace_port_lease_release",
    "task_workspace_port_lease_list",
    "task_workspace_maintenance_run",
    "task_workspace_maintenance_events",
    "task_workspace_acquisition_cancel",
    "task_workspace_acquisition_list",
    "task_workspace_managed_pin",
    "task_workspace_managed_permanent",
    "task_workspace_managed_archive",
    "task_workspace_managed_adopt",
    "task_workspace_environment_adopt",
    "task_workspace_environment_create_branch",
    "task_workspace_environment_delete_branch",
    "task_workspace_changeset_get",
    "task_workspace_changeset_list",
    "task_workspace_changeset_eligibility",
    "task_workspace_integration_analyze",
    "task_workspace_integration_get",
    "task_workspace_integration_list",
    "task_workspace_canonical_root",
    "task_workspace_changeset_capture",
    "task_workspace_changeset_mark_ready",
    "task_workspace_changeset_record_review",
    "task_workspace_changeset_record_check",
    "task_workspace_changeset_approve",
    "task_workspace_changeset_record_pull_request",
    "task_workspace_changeset_record_pull_request_merge",
    "task_workspace_changeset_abandon",
    "task_workspace_integration_prepare",
    "task_workspace_integration_record_check",
    "task_workspace_integration_publish",
    "task_workspace_integration_rebuild",
    "task_workspace_integration_drop_item",
    "task_workspace_integration_abort",
    "task_workspace_integration_rollback",
    "task_workspace_managed_restore",
    "task_workspace_managed_delete",
    "task_workspace_settle",
    "task_workspace_get",
    "task_workspace_list",
    "task_workspace_list_runs",
    "task_workspace_list_resources",
    "task_workspace_list_resource_events",
    "task_workspace_list_resource_index",
    "task_workspace_read_resource_capture",
    "task_workspace_get_resource_summary",
    "task_workspace_record_tool_event",
    "task_workspace_export_resource_manifest",
    "task_workspace_get_resource",
    "task_workspace_get_patch_set",
    "task_workspace_session_net_changes",
    "task_resource_read_diff",
    "task_resource_read_session_net_diff",
    "task_resource_read_text",
    "task_resource_download_open",
    "task_resource_download_read_chunk",
    "task_resource_download_close",
    "task_resource_upload_open",
    "task_resource_upload_write_chunk",
    "task_resource_upload_commit",
    "task_resource_upload_abort",
    // A verified, chunked write into an authorized workspace root: team file
    // run inputs and agent downloads (ADR-0262 S6).
    "fs_workspace_file_upload_open",
    "fs_workspace_file_upload_write_chunk",
    "fs_workspace_file_upload_commit",
    "fs_workspace_file_upload_abort",
    // A working copy handed to this always-on host (ADR-0224 A11b).
    "code_snapshot_limits_get",
    "code_snapshot_upload_open",
    "code_snapshot_upload_write_chunk",
    "code_snapshot_upload_commit",
    "code_snapshot_upload_cancel",
    "code_snapshot_apply",
    "code_checkout_export",
    "code_result_read_chunk",
    "code_result_discard",
    "task_workspace_apply",
    "task_workspace_undo",
    "task_workspace_restore_snapshot",
    "task_workspace_pin",
    "task_workspace_resolve_conflict",
    "task_workspace_prune",
    "fs_workspace_roots",
    "fs_list_workspace_dir",
    "fs_list_workspace_dir_page",
    "fs_stat_workspace_file",
    "fs_create_workspace_dir",
    "fs_delete_workspace_entry",
    "fs_trash_workspace_entry",
    "fs_restore_workspace_trash",
    "fs_rename_workspace_entry",
    "fs_copy_workspace_entry",
];

// Bound disk work across all paired peers. A permit moves into the blocking
// closure, so disconnecting a caller cannot free capacity while its I/O runs.
static TRANSFER_IO_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);

/// Keep conflicts distinct; the stable message prefix carries their hash in
/// the existing three-field RPC error envelope.
fn workspace_write_error(
    error: cognia_files::files::WorkspaceWriteError,
) -> (StatusCode, Json<RpcError>) {
    match error {
        cognia_files::files::WorkspaceWriteError::Conflict { .. } => (
            StatusCode::CONFLICT,
            Json(RpcError::new("workspace_file_conflict", error.to_string())),
        ),
        cognia_files::files::WorkspaceWriteError::InvalidPrecondition { message } => {
            RpcError::validation_failed(message)
        }
        cognia_files::files::WorkspaceWriteError::Other { message } => RpcError::internal(message),
    }
}

/// HTTP status for the changeset / integration rejections the shared
/// problem table does not know: a state race is a conflict, an unmet gate is
/// unprocessable, a malformed reference is a bad request.
fn scm_status(code: &str) -> Option<StatusCode> {
    Some(match code {
        "busy"
        | "stale_head"
        | "stale_candidate"
        | "target_moved"
        | "illegal_transition"
        | "changeset_state"
        | "invalid_state"
        | "dependency"
        | "rollback_conflict"
        | "target_checked_out_dirty"
        | "overlay_conflict" => StatusCode::CONFLICT,
        "checks"
        | "ineligible"
        | "attempts_exhausted"
        | "cycles"
        | "nothing_to_capture"
        | "sensitive_history"
        | "overlay_unsupported" => StatusCode::UNPROCESSABLE_ENTITY,
        "invalid_input" | "invalid_target" | "invalid_workspace" | "target_required" => {
            StatusCode::BAD_REQUEST
        }
        _ => return None,
    })
}

fn scm_command_error(
    error: cognia_core::command_error::CommandError,
) -> (StatusCode, Json<RpcError>) {
    let problem: cognia_problem::Problem = error.into();
    (
        scm_status(&problem.code).unwrap_or_else(|| problem.status_code()),
        Json(RpcError {
            code: problem.code,
            message: problem.detail,
            retryable: problem.retryable,
            details: None,
        }),
    )
}

async fn run_transfer_io<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, (StatusCode, Json<RpcError>)> {
    let permit = TRANSFER_IO_SLOTS
        .acquire()
        .await
        .map_err(|error| RpcError::internal(error.to_string()))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        operation()
    })
    .await
    .map_err(|error| RpcError::internal(error.to_string()))?
    .map_err(RpcError::internal)
}

/// Desktop confinement uses the Host's registered-root registry. A headless
/// Host instead owns a spawn policy and never runs renderer registration.
fn confine_host_allowed_roots(
    requested_roots: &[String],
    policy: Option<&cognia_external_agent::presets::SpawnPolicy>,
) -> Result<Vec<std::path::PathBuf>, String> {
    let Some(policy) = policy else {
        return cognia_files::files::confine_remote_allowed_roots(requested_roots);
    };
    let effective: Vec<std::path::PathBuf> = requested_roots
        .iter()
        .filter_map(|root| policy.validate_workspace_root(root).ok())
        .map(std::path::PathBuf::from)
        .collect();
    if effective.is_empty() {
        return Err("no requested roots are inside the Host's workspace policy".into());
    }
    Ok(effective)
}

/// What `fs_workspace_roots` answers a restricted paired device (ADR-0245
/// §3), or `None` for any other caller: its grants joined to the workspaces
/// the Host still holds, by id and name only. A device that browses by grant
/// never learns a Host path, so `roots` stays empty.
fn restricted_workspace_roots(
    host: &dyn crate::rpc_host::RpcHost,
    device_id: &str,
    account_id: Option<&str>,
) -> Result<Option<cognia_files::files::WorkspaceRootsReport>, (StatusCode, Json<RpcError>)> {
    let (Some(account_id), Some(store)) = (
        account_id,
        cognia_companion::security_store::security_store(),
    ) else {
        return Ok(None);
    };
    if !store
        .is_restricted_device(account_id, device_id)
        .map_err(|error| RpcError::internal(error.to_string()))?
    {
        return Ok(None);
    }
    let grants = store
        .list_workspace_grants(account_id, Some(device_id))
        .map_err(|error| RpcError::internal(error.to_string()))?;
    let source = super::source_control::GitWorkspaceSource::for_host(host);
    Ok(Some(cognia_files::files::WorkspaceRootsReport {
        roots: Vec::new(),
        granted_workspaces: Some(granted_workspaces(&source, account_id, &grants)),
    }))
}

/// A device's grants as the workspaces it may browse: each workspace the Host
/// still holds that carries at least one grant in effect, with those grants
/// in a stable order. A grant on a workspace the Host no longer resolves is
/// left out (the device could only be refused there), and so is a dormant
/// grant (`sessions.read`), which authorizes nothing.
pub(super) fn granted_workspaces(
    source: &super::source_control::GitWorkspaceSource,
    account_id: &str,
    grants: &[cognia_companion::security_store::WorkspaceGrantRecord],
) -> Vec<cognia_files::files::GrantedWorkspace> {
    use cognia_companion::device_grants::WorkspaceCapability;
    let mut held: std::collections::BTreeMap<&str, Vec<(WorkspaceCapability, Option<&str>)>> =
        std::collections::BTreeMap::new();
    // A temporary grant past its expiry opens nothing, swept or not.
    let now = crate::command_services::unix_time_secs();
    for grant in grants.iter().filter(|grant| {
        grant.revoked_at.is_none() && grant.expires_at.is_none_or(|expires_at| expires_at > now)
    }) {
        let Some(capability) = WorkspaceCapability::parse(&grant.capability) else {
            continue;
        };
        if capability.is_dormant() {
            continue;
        }
        held.entry(grant.workspace_id.as_str())
            .or_default()
            .push((capability, grant.resource_key.as_deref()));
    }
    let mut workspaces: Vec<cognia_files::files::GrantedWorkspace> = source
        .list(account_id)
        .into_iter()
        .filter_map(|workspace| {
            let candidates = held.get(workspace.workspace_id.as_str())?;
            // A grant covers the directory it was made on (ADR-0245 §2): one
            // made on another directory under this id is not in effect here.
            let identity = cognia_files::files::workspace_root_identity(&workspace.path).ok()?;
            let capabilities: Vec<WorkspaceCapability> = candidates
                .iter()
                .filter(|(_, key)| *key == Some(identity.as_str()))
                .map(|(capability, _)| *capability)
                .collect();
            if capabilities.is_empty() {
                return None;
            }
            Some(cognia_files::files::GrantedWorkspace {
                capabilities: WorkspaceCapability::all()
                    .into_iter()
                    .filter(|capability| capabilities.contains(capability))
                    .map(|capability| capability.as_str().to_string())
                    .collect(),
                workspace_id: workspace.workspace_id,
                display_name: workspace.display_name,
            })
        })
        .collect();
    workspaces.sort_by(|a, b| {
        a.display_name
            .cmp(&b.display_name)
            .then_with(|| a.workspace_id.cmp(&b.workspace_id))
    });
    workspaces
}

/// The root a workspace file command runs under (ADR-0245 §3): the Host's own
/// root for the request's `workspaceId` (a project root the desktop renderer
/// registered, or a directory under the headless workspaces root), else a
/// requested `root` inside the roots the Host registered. A request names
/// one or the other; a restricted device may only name a workspace
/// (`remote_execution::authorize_capability`).
fn workspace_command_root(
    host: &dyn crate::rpc_host::RpcHost,
    device_id: &str,
    tenant_id: Option<&str>,
    command: &str,
    args: &Value,
) -> Result<String, (StatusCode, Json<RpcError>)> {
    let source = super::source_control::GitWorkspaceSource::for_host(host);
    match workspace_root_for_id(&source, tenant_id, args)? {
        Some(root) => {
            confirm_grant_binds_root(device_id, tenant_id, command, args, &root)?;
            Ok(root)
        }
        None => authorize_workspace_root(host, required(args, "root")?),
    }
}

/// For a restricted device, the grant that admitted this command must have
/// been made on the directory the Host resolves the workspace to **now**
/// (ADR-0245 §2–§3). `remote_execution` admitted the command on the grant's
/// existence, before the root was known; an id the Host since resolves to
/// another directory — a root moved or re-registered, a headless workspace
/// deleted and recreated under its name — does not carry the old grant over.
/// Any other caller reaches the root through its own Host-level grant.
pub(super) fn confirm_grant_binds_root(
    device_id: &str,
    tenant_id: Option<&str>,
    command: &str,
    args: &Value,
    root: &str,
) -> Result<(), (StatusCode, Json<RpcError>)> {
    let Some(tenant_id) = tenant_id else {
        return Ok(());
    };
    let store = cognia_companion::security_store::security_store()
        .ok_or_else(|| RpcError::internal("security store unavailable".into()))?;
    if !store
        .is_restricted_device(tenant_id, device_id)
        .map_err(|error| RpcError::internal(error.to_string()))?
    {
        return Ok(());
    }
    let capability = cognia_companion::device_grants::WorkspaceCapability::for_command(command)
        .ok_or_else(|| {
            RpcError::forbidden("this command is not covered by a workspace grant".to_string())
        })?;
    let workspace_id: String = required(args, "workspaceId")?;
    let resource_key =
        cognia_files::files::workspace_root_identity(root).map_err(RpcError::forbidden)?;
    if store
        .workspace_grant_bound(
            tenant_id,
            device_id,
            workspace_id.trim(),
            capability,
            &resource_key,
        )
        .map_err(|error| RpcError::internal(error.to_string()))?
    {
        Ok(())
    } else {
        Err(RpcError::forbidden(
            "the workspace grant was made on a different directory than this workspace now names; the Host owner has to grant it again"
                .to_string(),
        ))
    }
}

/// The canonical root the Host holds for the request's `workspaceId`, or
/// `None` when the request names no workspace.
pub(super) fn workspace_root_for_id(
    source: &super::source_control::GitWorkspaceSource,
    account_id: Option<&str>,
    args: &Value,
) -> Result<Option<String>, (StatusCode, Json<RpcError>)> {
    let Some(workspace_id) = optional::<String>(args, "workspaceId")? else {
        return Ok(None);
    };
    if args.get("root").is_some_and(|root| !root.is_null()) {
        return Err(RpcError::malformed(
            "name either `workspaceId` or `root`, not both".into(),
        ));
    }
    let account_id = account_id.ok_or_else(|| {
        RpcError::forbidden("a workspace request needs an account-bound device token")
    })?;
    let (_, root) = source
        .resolve(account_id, workspace_id.trim(), "")
        .map_err(RpcError::forbidden)?;
    root.canonicalize()
        .map(|path| Some(path.to_string_lossy().into_owned()))
        .map_err(|error| RpcError::malformed(format!("workspace root does not resolve: {error}")))
}

const REMOTE_GIT_TARGET_PREFIX: &str = "git-workspace:";

fn encode_opaque_git_target(workspace_id: &str, relative_path: &str) -> String {
    use base64::Engine as _;
    let payload = json!({
        "workspaceId": workspace_id,
        "relativePath": relative_path,
    })
    .to_string();
    format!(
        "{REMOTE_GIT_TARGET_PREFIX}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.as_bytes())
    )
}

fn decode_opaque_git_target(value: &str) -> Option<(String, String)> {
    use base64::Engine as _;
    let encoded = value.strip_prefix(REMOTE_GIT_TARGET_PREFIX)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(encoded)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(encoded))
        .ok()?;
    let parsed: Value = serde_json::from_slice(&bytes).ok()?;
    let workspace_id = parsed.get("workspaceId")?.as_str()?.to_string();
    let relative_path = parsed.get("relativePath")?.as_str()?.to_string();
    Some((workspace_id, relative_path))
}

fn opaque_target_for_host_path(
    host_path: &str,
    workspaces: &[cognia_files::files::RemoteGitWorkspace],
) -> Option<String> {
    let target_canon = std::path::Path::new(host_path).canonicalize().ok()?;
    for workspace in workspaces {
        let Ok(root_canon) = std::path::Path::new(&workspace.path).canonicalize() else {
            continue;
        };
        if let Ok(rel) = target_canon.strip_prefix(&root_canon) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            return Some(encode_opaque_git_target(&workspace.workspace_id, &rel_str));
        }
    }
    None
}

fn opaque_target_for_common_dir(
    common_dir: &str,
    workspaces: &[cognia_files::files::RemoteGitWorkspace],
) -> Option<String> {
    let target_canon = std::path::Path::new(common_dir).canonicalize().ok()?;
    // Common dir is typically `<repo>/.git`; its parent is the repository root.
    if let Some(parent) = target_canon.parent() {
        if target_canon.file_name().is_some_and(|n| n == ".git") {
            if let Some(opaque) = opaque_target_for_host_path(&parent.to_string_lossy(), workspaces)
            {
                return Some(opaque);
            }
        }
    }
    opaque_target_for_host_path(common_dir, workspaces)
}

fn scope_changeset_for_device(
    mut changeset: cognia_task_workspace::AgentChangeset,
    workspaces: &[cognia_files::files::RemoteGitWorkspace],
) -> Option<cognia_task_workspace::AgentChangeset> {
    let opaque = opaque_target_for_host_path(&changeset.source_root, workspaces)?;
    changeset.source_root = opaque.clone();
    changeset.repo_common_dir = opaque;
    changeset.execution_root = "<workspace>".to_string();
    Some(changeset)
}

fn scope_integration_for_device(
    mut run: cognia_task_workspace::IntegrationRun,
    workspaces: &[cognia_files::files::RemoteGitWorkspace],
) -> Option<cognia_task_workspace::IntegrationRun> {
    let opaque = opaque_target_for_common_dir(&run.repo_common_dir, workspaces)?;
    run.repo_common_dir = opaque;
    if run.worktree_path.is_some() {
        run.worktree_path = Some("<workspace>".to_string());
    }
    Some(run)
}

fn resolve_device_common_dir_filter(
    raw_common: &str,
    source: &super::source_control::GitWorkspaceSource,
    account_id: &str,
) -> Result<Option<String>, (StatusCode, Json<RpcError>)> {
    let Some((workspace_id, relative_path)) = decode_opaque_git_target(raw_common) else {
        return Ok(None);
    };
    let (ws, resolved) = source
        .resolve(account_id, &workspace_id, &relative_path)
        .map_err(|_| RpcError::forbidden("Git workspace is not authorized for this account"))?;
    let bounds = cognia_git::read::repository_boundaries(&resolved.to_string_lossy())
        .map_err(|e| RpcError::internal(e.to_string()))?;
    let root = std::path::Path::new(&ws.path)
        .canonicalize()
        .map_err(|_| RpcError::forbidden("authorized Git workspace unavailable"))?;
    if !bounds.workdir.starts_with(&root)
        || !bounds.git_dir.starts_with(&root)
        || !bounds.common_dir.starts_with(&root)
    {
        return Err(RpcError::forbidden(
            "discovered repository escapes the authorized Git workspace",
        ));
    }
    Ok(Some(bounds.common_dir.to_string_lossy().into_owned()))
}

pub(super) async fn dispatch(
    name: &str,
    args: Value,
    state: &SharedState,
    host: &dyn crate::rpc_host::RpcHost,
    device_id: &str,
    account_id: Option<&str>,
    scope: Option<&str>,
) -> Result<Value, (StatusCode, Json<RpcError>)> {
    let _ = (state, host, device_id, account_id, scope);
    let result = match name {
        // ── Filesystem ───────────────────────────────────────────────────────
        // Raw absolute-path ops have NO sandbox (desktop relied on a file-dialog
        // gesture for scope; remote exposure removes it). Both the writes AND
        // this read are therefore CONTROL-gated (see `CONTROL_COMMANDS`). The
        // `fs_*_workspace` variants enforce a root-relative path-traversal check
        // and remain the recommended, ungated client path for workspace files.
        "read_text_file" => {
            let path: String = required(&args, "path")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::read_text_file_impl(
                    path,
                    cognia_files::files::FsOrigin::Remote,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map(Value::String)
            .map_err(RpcError::internal)
        }
        "write_text_file" => {
            let path: String = required(&args, "path")?;
            let content: String = required(&args, "content")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::write_text_file_impl(
                    path,
                    content,
                    cognia_files::files::FsOrigin::Remote,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "write_text_file_confined" => {
            let path: String = required(&args, "path")?;
            let content: String = required(&args, "content")?;
            let allowed_roots: Vec<String> = required(&args, "allowedRoots")?;
            let policy = host
                .headless()
                .map(|services| services.spawn_policy.clone());
            tokio::task::spawn_blocking(move || {
                let allowed_roots = confine_host_allowed_roots(&allowed_roots, policy.as_ref())?;
                cognia_files::files::write_text_file_confined_with_canonical_roots(
                    &path,
                    &content,
                    &allowed_roots,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "ensure_dir" => {
            let path: String = required(&args, "path")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::ensure_dir_impl(path, cognia_files::files::FsOrigin::Remote)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "ensure_dir_confined" => {
            let path: String = required(&args, "path")?;
            let allowed_roots: Vec<String> = required(&args, "allowedRoots")?;
            let policy = host
                .headless()
                .map(|services| services.spawn_policy.clone());
            tokio::task::spawn_blocking(move || {
                let allowed_roots = confine_host_allowed_roots(&allowed_roots, policy.as_ref())?;
                cognia_files::files::ensure_dir_confined_with_canonical_roots(&path, &allowed_roots)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "default_export_dir" => {
            tokio::task::spawn_blocking(cognia_files::files::default_export_dir)
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map(Value::String)
                .map_err(RpcError::internal)
        }
        "fs_search_workspace" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let query: String = optional(&args, "query")?.unwrap_or_default();
            let limit: Option<usize> = optional(&args, "limit")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_search_workspace(root, query, limit)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "fs_search_content_workspace" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let query: String = optional(&args, "query")?.unwrap_or_default();
            let is_regex: Option<bool> = optional(&args, "isRegex")?;
            let case_sensitive: Option<bool> = optional(&args, "caseSensitive")?;
            let max_results: Option<usize> = optional(&args, "maxResults")?;
            // A chat-only device's matches never come from a sensitive file.
            let allow_sensitive = sensitive_reads_allowed(device_id, scope);
            tokio::task::spawn_blocking(move || {
                cognia_files::files::search_workspace_content(
                    root,
                    query,
                    is_regex,
                    case_sensitive,
                    max_results,
                    allow_sensitive,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "fs_read_workspace_file" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: String = required(&args, "relPath")?;
            let max_bytes: Option<usize> = optional(&args, "maxBytes")?;
            let allow_sensitive = authorize_workspace_read(&root, &rel_path, device_id, scope)?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::read_workspace_file(root, rel_path, max_bytes, allow_sensitive)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map(Value::String)
            .map_err(RpcError::internal)
        }
        "fs_read_workspace_file_versioned" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: String = required(&args, "relPath")?;
            let max_bytes: Option<usize> = optional(&args, "maxBytes")?;
            let allow_sensitive = authorize_workspace_read(&root, &rel_path, device_id, scope)?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::read_workspace_file_versioned(
                    root,
                    rel_path,
                    max_bytes,
                    allow_sensitive,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "fs_read_workspace_file_base64" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: String = required(&args, "relPath")?;
            let max_bytes: Option<usize> = optional(&args, "maxBytes")?;
            let allow_sensitive = authorize_workspace_read(&root, &rel_path, device_id, scope)?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::read_workspace_file_base64(
                    root,
                    rel_path,
                    max_bytes,
                    allow_sensitive,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map(Value::String)
            .map_err(RpcError::internal)
        }
        "fs_read_workspace_file_chunk" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: String = required(&args, "relPath")?;
            let offset: u64 = required(&args, "offset")?;
            let length: usize = required(&args, "length")?;
            let allow_sensitive = authorize_workspace_read(&root, &rel_path, device_id, scope)?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::read_workspace_file_chunk(
                    root,
                    rel_path,
                    offset,
                    length,
                    allow_sensitive,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "fs_write_workspace_file" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: String = required(&args, "relPath")?;
            let content: String = required(&args, "content")?;
            let encoding: Option<String> = optional(&args, "encoding")?;
            let expected_sha256: Option<String> = optional(&args, "expectedSha256")?;
            let expect_absent: Option<bool> = optional(&args, "expectAbsent")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_write_workspace_file(
                    root,
                    rel_path,
                    content,
                    encoding,
                    expected_sha256,
                    expect_absent,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(workspace_write_error)
            .and_then(to_json)
        }
        "project_environment_execute" => {
            let script: crate::project_environment::EnvironmentScript = required(&args, "script")?;
            let cwd = authorize_workspace_root(host, required(&args, "cwd")?)?;
            let variables: std::collections::BTreeMap<String, String> =
                optional(&args, "variables")?.unwrap_or_default();
            let keyring_references: Vec<crate::project_environment::EnvironmentKeyringReference> =
                optional(&args, "keyringReferences")?.unwrap_or_default();
            let policy: Option<crate::project_environment::EnvironmentPolicy> =
                optional(&args, "policy")?;
            let timeout_secs: Option<u64> = optional(&args, "timeoutSecs")?;
            let operation_id: Option<String> = optional(&args, "operationId")?;
            crate::project_environment::project_environment_execute_cloud(
                script,
                cwd,
                variables,
                keyring_references,
                policy,
                timeout_secs,
                operation_id,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "project_environment_cancel" => {
            let operation_id: String = required(&args, "operationId")?;
            crate::project_environment::project_environment_cancel(operation_id)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "project_environment_secret_list" => {
            crate::project_environment::project_environment_secret_list()
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "project_environment_secret_preflight" => {
            let cwd = authorize_workspace_root(host, required(&args, "cwd")?)?;
            let refs: Vec<String> = optional(&args, "refs")?.unwrap_or_default();
            crate::project_environment::project_environment_secret_preflight(cwd, refs)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "project_environment_secret_set" => {
            let name: String = required(&args, "name")?;
            let value: String = required(&args, "value")?;
            let cwd = match optional::<String>(&args, "cwd")? {
                Some(raw) if !raw.trim().is_empty() => Some(authorize_workspace_root(host, raw)?),
                _ => None,
            };
            let writer =
                (!device_id.is_empty()).then(|| cognia_secrets::host_secrets::SecretWriter {
                    device_id: device_id.to_string(),
                    label: None,
                });
            crate::project_environment::project_environment_secret_set_with_writer(
                name, value, cwd, writer,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "project_environment_secret_grant" => {
            let name: String = required(&args, "name")?;
            let cwd = authorize_workspace_root(host, required(&args, "cwd")?)?;
            crate::project_environment::project_environment_secret_grant(name, cwd)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "project_environment_secret_delete" => {
            let name: String = required(&args, "name")?;
            crate::project_environment::project_environment_secret_delete(name)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_status" => {
            to_json(cognia_task_workspace_host::host_surface::task_workspace_status())
        }
        "task_workspace_begin" => {
            let input: cognia_task_workspace::BeginTaskRun = required(&args, "input")?;
            let sink: std::sync::Arc<dyn cognia_task_workspace::TaskWorkspaceEventSink> =
                std::sync::Arc::new(
                    cognia_task_workspace_host::host_surface::BusResourceEventSink(
                        std::sync::Arc::clone(&state.event_bus),
                    ),
                );
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::begin_hosted_turn(
                    input.session_id.clone(),
                    cognia_task_workspace_host::host_surface::TaskWorkspaceTurnEnvelope {
                        task_id: input.task_id,
                        run_id: input.run_id,
                        parent_run_id: input.parent_run_id,
                        workspace_root: input.workspace_root,
                        base: input.base,
                        agent_id: input.agent_id,
                        agent_kind: input.agent_kind,
                        workspace_key: input.workspace_key,
                        execution_run_id: input.execution_run_id,
                        trace_id: input.trace_id,
                        turn_id: input.turn_id,
                        attempt_id: input.attempt_id,
                        provider_attempt_id: input.provider_attempt_id,
                        surface: input.surface,
                        tracking_policy: input.tracking_policy,
                    },
                    sink,
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_bundle_begin" => {
            let bundle_id: String = required(&args, "bundleId")?;
            let logical_root_id: String = required(&args, "logicalRootId")?;
            let input: cognia_task_workspace::BeginTaskRun = required(&args, "input")?;
            let sink: std::sync::Arc<dyn cognia_task_workspace::TaskWorkspaceEventSink> =
                std::sync::Arc::new(
                    cognia_task_workspace_host::host_surface::BusResourceEventSink(
                        std::sync::Arc::clone(&state.event_bus),
                    ),
                );
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::begin_hosted_bundle_turn(
                    bundle_id,
                    logical_root_id,
                    input,
                    sink,
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_bundle_turn_begin" => {
            let bundle_id: String = required(&args, "bundleId")?;
            let request: cognia_task_workspace::BeginWorkspaceBundleTurn =
                required(&args, "request")?;
            let executor_stop_required: Option<bool> = optional(&args, "executorStopRequired")?;
            let sink: std::sync::Arc<dyn cognia_task_workspace::TaskWorkspaceEventSink> =
                std::sync::Arc::new(
                    cognia_task_workspace_host::host_surface::BusResourceEventSink(
                        std::sync::Arc::clone(&state.event_bus),
                    ),
                );
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::begin_hosted_workspace_bundle_turn(
                    bundle_id,
                    request,
                    executor_stop_required,
                    sink,
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_bundle_turn_settle" => {
            let bundle_turn_id: String = required(&args, "bundleTurnId")?;
            let final_state: Option<cognia_task_workspace::RunState> =
                optional(&args, "finalState")?;
            let executor_stop_unproven: Option<bool> = optional(&args, "executorStopUnproven")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .settle_workspace_bundle_turn_with_stop_status(
                        &bundle_turn_id,
                        final_state.unwrap_or(cognia_task_workspace::RunState::Ready),
                        executor_stop_unproven,
                    )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_bundle_turn_abort" => {
            let bundle_turn_id: String = required(&args, "bundleTurnId")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .abort_workspace_bundle_turn(&bundle_turn_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_bundle_turn_get" => {
            let bundle_turn_id: String = required(&args, "bundleTurnId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.get_workspace_bundle_turn(&bundle_turn_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_managed_get" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.get_managed_workspace(&workspace_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_managed_list" => cognia_task_workspace_host::host_surface::service()
            .and_then(|service| service.list_managed_workspaces())
            .map_err(RpcError::internal)
            .and_then(to_json),
        "task_workspace_environment_list" => {
            let root_dir: Option<String> = optional(&args, "rootDir")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service().and_then(|service| {
                    service
                        .list_workspace_environments(root_dir.as_deref().map(std::path::Path::new))
                })
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_bundle_get" => {
            let bundle_id: String = required(&args, "bundleId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.get_workspace_bundle(&bundle_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_bundle_list" => cognia_task_workspace_host::host_surface::service()
            .and_then(|service| service.list_workspace_bundles())
            .map_err(RpcError::internal)
            .and_then(to_json),
        "task_workspace_bundle_acquire" => {
            let input: cognia_task_workspace::AcquireWorkspaceBundle = required(&args, "input")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?.acquire_workspace_bundle(input)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_bundle_apply" => {
            let bundle_id: String = required(&args, "bundleId")?;
            let request: cognia_task_workspace::BundleHandoffRequest = required(&args, "request")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .apply_workspace_bundle(&bundle_id, request)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_bundle_handoff_retry" => {
            let bundle_id: String = required(&args, "bundleId")?;
            let request: cognia_task_workspace::BundleHandoffRequest = required(&args, "request")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .retry_workspace_bundle_handoff(&bundle_id, request)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_bundle_handoff_get" => {
            let bundle_turn_id: String = required(&args, "bundleTurnId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.get_bundle_handoff_outcome(&bundle_turn_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_bundle_handoff_undo" => {
            let bundle_id: String = required(&args, "bundleId")?;
            let bundle_turn_id: String = required(&args, "bundleTurnId")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .undo_workspace_bundle_handoff(&bundle_id, &bundle_turn_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_bundle_handoff_undo_get" => {
            let bundle_turn_id: String = required(&args, "bundleTurnId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.get_bundle_handoff_undo_outcome(&bundle_turn_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_reconcile" => tokio::task::spawn_blocking(move || {
            cognia_task_workspace_host::host_surface::service()?.reconcile_known_worktrees()
        })
        .await
        .map_err(|error| RpcError::internal(error.to_string()))?
        .map_err(RpcError::internal)
        .and_then(to_json),
        "task_workspace_policy_get" => cognia_task_workspace_host::host_surface::service()
            .map(|service| service.workspace_lifecycle_policy())
            .map_err(RpcError::internal)
            .and_then(to_json),
        "task_workspace_policy_set" => {
            let policy: cognia_task_workspace::WorkspaceLifecyclePolicy =
                required(&args, "policy")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.set_workspace_lifecycle_policy(policy))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_port_lease_get" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            let namespace: Option<String> = optional(&args, "namespace")?;
            cognia_task_workspace_host::host_surface::task_workspace_port_lease_get(
                workspace_id,
                namespace,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_port_lease_ensure" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            let namespace: Option<String> = optional(&args, "namespace")?;
            cognia_task_workspace_host::host_surface::task_workspace_port_lease_ensure(
                workspace_id,
                namespace,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_port_lease_resolve" => {
            let cwd: String = required(&args, "cwd")?;
            let workspace_id: Option<String> = optional(&args, "workspaceId")?;
            let namespace: Option<String> = optional(&args, "namespace")?;
            cognia_task_workspace_host::host_surface::task_workspace_port_lease_resolve(
                cwd,
                workspace_id,
                namespace,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_port_lease_resolve_ensure" => {
            let cwd: String = required(&args, "cwd")?;
            let workspace_id: Option<String> = optional(&args, "workspaceId")?;
            let namespace: Option<String> = optional(&args, "namespace")?;
            cognia_task_workspace_host::host_surface::task_workspace_port_lease_resolve_ensure(
                cwd,
                workspace_id,
                namespace,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_port_lease_subject_ensure" => {
            let kind: cognia_task_workspace::ExternalPortSubjectKind = required(&args, "kind")?;
            let key: String = required(&args, "key")?;
            let root: String = required(&args, "root")?;
            let namespace: Option<String> = optional(&args, "namespace")?;
            cognia_task_workspace_host::host_surface::task_workspace_port_lease_subject_ensure(
                kind, key, root, namespace,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_port_lease_subject_get" => {
            let kind: cognia_task_workspace::ExternalPortSubjectKind = required(&args, "kind")?;
            let key: String = required(&args, "key")?;
            let namespace: Option<String> = optional(&args, "namespace")?;
            cognia_task_workspace_host::host_surface::task_workspace_port_lease_subject_get(
                kind, key, namespace,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_port_lease_subject_release" => {
            let kind: cognia_task_workspace::ExternalPortSubjectKind = required(&args, "kind")?;
            let key: String = required(&args, "key")?;
            let namespace: Option<String> = optional(&args, "namespace")?;
            let lease_id: Option<String> = optional(&args, "leaseId")?;
            cognia_task_workspace_host::host_surface::task_workspace_port_lease_subject_release(
                kind, key, namespace, lease_id,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_port_lease_release" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            let namespace: Option<String> = optional(&args, "namespace")?;
            cognia_task_workspace_host::host_surface::task_workspace_port_lease_release(
                workspace_id,
                namespace,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_port_lease_list" => {
            cognia_task_workspace_host::host_surface::task_workspace_port_lease_list()
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_maintenance_run" => {
            let request: Option<cognia_task_workspace::WorkspaceMaintenanceRequest> =
                optional(&args, "request")?;
            cognia_task_workspace_host::host_surface::task_workspace_maintenance_run(request)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_maintenance_events" => {
            let page = page_request(&args)?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| {
                    cognia_task_workspace_host::host_surface::maintenance_events_page(
                        &service, &page,
                    )
                })
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_acquisition_cancel" => {
            let input: cognia_task_workspace::CancelWorkspaceAcquisition =
                required(&args, "input")?;
            input.validate().map_err(RpcError::validation_failed)?;
            cognia_task_workspace_host::host_surface::task_workspace_acquisition_cancel(input)
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_acquisition_list" => {
            let page = page_request(&args)?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service().and_then(|service| {
                    cognia_task_workspace_host::host_surface::acquisitions_page(&service, &page)
                })
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_managed_pin" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            let pinned: bool = required(&args, "pinned")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.set_managed_workspace_pinned(&workspace_id, pinned))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_managed_permanent" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.make_workspace_permanent(&workspace_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_managed_archive" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .archive_managed_workspace(&workspace_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_managed_adopt" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .adopt_imported_workspace(&workspace_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_environment_adopt" => {
            let environment_id: String = required(&args, "environmentId")?;
            let source_root: String = required(&args, "sourceRoot")?;
            let path: String = required(&args, "path")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?.adopt_workspace_environment(
                    &environment_id,
                    std::path::Path::new(&source_root),
                    std::path::Path::new(&path),
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_environment_create_branch" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            let branch: String = required(&args, "branch")?;
            cognia_task_workspace_host::host_surface::task_workspace_environment_create_branch(
                workspace_id,
                branch,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_environment_delete_branch" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            let branch: String = required(&args, "branch")?;
            cognia_task_workspace_host::host_surface::task_workspace_environment_delete_branch(
                workspace_id,
                branch,
            )
            .await
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_changeset_get" => {
            let changeset_id: String = required(&args, "changesetId")?;
            let found = cognia_task_workspace_host::host_surface::task_workspace_changeset_get(
                changeset_id,
            )
            .await
            .map_err(scm_command_error)?;
            if cognia_companion::jwt::is_service_scope(scope) {
                to_json(found)
            } else {
                let Some(account_id) = account_id else {
                    return Err(RpcError::forbidden(
                        "paired changeset access requires an account-bound device token",
                    ));
                };
                let workspaces =
                    super::source_control::GitWorkspaceSource::for_host(host).list(account_id);
                let scoped = found.and_then(|item| scope_changeset_for_device(item, &workspaces));
                to_json(scoped)
            }
        }
        "task_workspace_changeset_list" => {
            let mut filter: cognia_task_workspace::ChangesetFilter = required(&args, "filter")?;
            if cognia_companion::jwt::is_service_scope(scope) {
                cognia_task_workspace_host::host_surface::task_workspace_changeset_list(filter)
                    .await
                    .map_err(scm_command_error)
                    .and_then(to_json)
            } else {
                let Some(account_id) = account_id else {
                    return Err(RpcError::forbidden(
                        "paired changeset listing requires an account-bound device token",
                    ));
                };
                let source = super::source_control::GitWorkspaceSource::for_host(host);
                let workspaces = source.list(account_id);
                if let Some(raw_common) = filter.repo_common_dir.clone() {
                    if let Some(resolved_common) =
                        resolve_device_common_dir_filter(&raw_common, &source, account_id)?
                    {
                        filter.repo_common_dir = Some(resolved_common);
                    }
                }
                let list =
                    cognia_task_workspace_host::host_surface::task_workspace_changeset_list(filter)
                        .await
                        .map_err(scm_command_error)?;
                let scoped: Vec<cognia_task_workspace::AgentChangeset> = list
                    .into_iter()
                    .filter_map(|item| scope_changeset_for_device(item, &workspaces))
                    .collect();
                to_json(scoped)
            }
        }
        "task_workspace_changeset_eligibility" => {
            let changeset_id: String = required(&args, "changesetId")?;
            cognia_task_workspace_host::host_surface::task_workspace_changeset_eligibility(
                changeset_id,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_integration_analyze" => {
            let changeset_ids: Vec<String> = required(&args, "changesetIds")?;
            let target_ref: Option<String> = optional(&args, "targetRef")?;
            cognia_task_workspace_host::host_surface::task_workspace_integration_analyze(
                changeset_ids,
                target_ref,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_integration_get" => {
            let integration_id: String = required(&args, "integrationId")?;
            let found = cognia_task_workspace_host::host_surface::task_workspace_integration_get(
                integration_id,
            )
            .await
            .map_err(scm_command_error)?;
            if cognia_companion::jwt::is_service_scope(scope) {
                to_json(found)
            } else {
                let Some(account_id) = account_id else {
                    return Err(RpcError::forbidden(
                        "paired integration access requires an account-bound device token",
                    ));
                };
                let workspaces =
                    super::source_control::GitWorkspaceSource::for_host(host).list(account_id);
                let scoped = found.and_then(|run| scope_integration_for_device(run, &workspaces));
                to_json(scoped)
            }
        }
        "task_workspace_integration_list" => {
            let mut filter: cognia_task_workspace_host::host_surface::IntegrationRunFilter =
                required(&args, "filter")?;
            if cognia_companion::jwt::is_service_scope(scope) {
                cognia_task_workspace_host::host_surface::task_workspace_integration_list(filter)
                    .await
                    .map_err(scm_command_error)
                    .and_then(to_json)
            } else {
                let Some(account_id) = account_id else {
                    return Err(RpcError::forbidden(
                        "paired integration listing requires an account-bound device token",
                    ));
                };
                let source = super::source_control::GitWorkspaceSource::for_host(host);
                let workspaces = source.list(account_id);
                if let Some(raw_common) = filter.repo_common_dir.clone() {
                    if let Some(resolved_common) =
                        resolve_device_common_dir_filter(&raw_common, &source, account_id)?
                    {
                        filter.repo_common_dir = Some(resolved_common);
                    }
                }
                let list =
                    cognia_task_workspace_host::host_surface::task_workspace_integration_list(
                        filter,
                    )
                    .await
                    .map_err(scm_command_error)?;
                let scoped: Vec<cognia_task_workspace::IntegrationRun> = list
                    .into_iter()
                    .filter_map(|run| scope_integration_for_device(run, &workspaces))
                    .collect();
                to_json(scoped)
            }
        }
        "task_workspace_changeset_capture" => {
            let input: cognia_task_workspace::CaptureChangeset = required(&args, "input")?;
            cognia_task_workspace_host::host_surface::task_workspace_changeset_capture(input)
                .await
                .map_err(scm_command_error)
                .and_then(to_json)
        }
        "task_workspace_changeset_mark_ready" => {
            let changeset_id: String = required(&args, "changesetId")?;
            cognia_task_workspace_host::host_surface::task_workspace_changeset_mark_ready(
                changeset_id,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_changeset_record_review" => {
            let changeset_id: String = required(&args, "changesetId")?;
            let review: cognia_task_workspace::ChangesetReview = required(&args, "review")?;
            cognia_task_workspace_host::host_surface::task_workspace_changeset_record_review(
                changeset_id,
                review,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_changeset_record_check" => {
            let changeset_id: String = required(&args, "changesetId")?;
            let check: cognia_task_workspace::ChangesetCheck = required(&args, "check")?;
            cognia_task_workspace_host::host_surface::task_workspace_changeset_record_check(
                changeset_id,
                check,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_changeset_approve" => {
            let changeset_id: String = required(&args, "changesetId")?;
            let head_sha: String = required(&args, "headSha")?;
            let approver: String = required(&args, "approver")?;
            cognia_task_workspace_host::host_surface::task_workspace_changeset_approve(
                changeset_id,
                head_sha,
                approver,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_changeset_record_pull_request" => {
            let changeset_id: String = required(&args, "changesetId")?;
            let pull_request: cognia_task_workspace::RecordChangesetPullRequest =
                required(&args, "pullRequest")?;
            cognia_task_workspace_host::host_surface::task_workspace_changeset_record_pull_request(
                changeset_id,
                pull_request,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_changeset_record_pull_request_merge" => {
            let changeset_id: String = required(&args, "changesetId")?;
            let merge: cognia_task_workspace::RecordChangesetPullRequestMerge =
                required(&args, "merge")?;
            cognia_task_workspace_host::host_surface::task_workspace_changeset_record_pull_request_merge(
                changeset_id,
                merge,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_changeset_abandon" => {
            let changeset_id: String = required(&args, "changesetId")?;
            cognia_task_workspace_host::host_surface::task_workspace_changeset_abandon(changeset_id)
                .await
                .map_err(scm_command_error)
                .and_then(to_json)
        }
        "task_workspace_canonical_root" => {
            let path = authorize_workspace_root(host, required(&args, "path")?)?;
            cognia_task_workspace_host::host_surface::task_workspace_canonical_root(path)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_integration_prepare" => {
            let input: cognia_task_workspace::PrepareIntegration = required(&args, "input")?;
            cognia_task_workspace_host::host_surface::task_workspace_integration_prepare(input)
                .await
                .map_err(scm_command_error)
                .and_then(to_json)
        }
        "task_workspace_integration_record_check" => {
            let integration_id: String = required(&args, "integrationId")?;
            let candidate_sha: String = required(&args, "candidateSha")?;
            let check: cognia_task_workspace::ChangesetCheck = required(&args, "check")?;
            let executor_stop_unproven_until: Option<i64> =
                optional(&args, "executorStopUnprovenUntil")?;
            cognia_task_workspace_host::host_surface::task_workspace_integration_record_check(
                integration_id,
                candidate_sha,
                check,
                executor_stop_unproven_until,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_integration_publish" => {
            let integration_id: String = required(&args, "integrationId")?;
            let candidate_sha: String = required(&args, "candidateSha")?;
            let required_checks: Vec<String> = required(&args, "requiredChecks")?;
            cognia_task_workspace_host::host_surface::task_workspace_integration_publish(
                integration_id,
                candidate_sha,
                required_checks,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_integration_rebuild" => {
            let integration_id: String = required(&args, "integrationId")?;
            cognia_task_workspace_host::host_surface::task_workspace_integration_rebuild(
                integration_id,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_integration_drop_item" => {
            let integration_id: String = required(&args, "integrationId")?;
            let changeset_id: String = required(&args, "changesetId")?;
            cognia_task_workspace_host::host_surface::task_workspace_integration_drop_item(
                integration_id,
                changeset_id,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_integration_abort" => {
            let integration_id: String = required(&args, "integrationId")?;
            let executor_stopped: Option<bool> = optional(&args, "executorStopped")?;
            cognia_task_workspace_host::host_surface::task_workspace_integration_abort(
                integration_id,
                executor_stopped,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_integration_rollback" => {
            let integration_id: String = required(&args, "integrationId")?;
            cognia_task_workspace_host::host_surface::task_workspace_integration_rollback(
                integration_id,
            )
            .await
            .map_err(scm_command_error)
            .and_then(to_json)
        }
        "task_workspace_managed_restore" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .restore_managed_workspace(&workspace_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_managed_delete" => {
            let workspace_id: String = required(&args, "workspaceId")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .delete_managed_workspace(&workspace_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }
        "task_workspace_settle" => {
            let run_id: String = required(&args, "runId")?;
            let final_state: Option<cognia_task_workspace::RunState> =
                optional(&args, "finalState")?;
            let settle_run_id = run_id.clone();
            let resources = tokio::task::spawn_blocking(move || {
                let service = cognia_task_workspace_host::host_surface::service()?;
                match final_state.unwrap_or(cognia_task_workspace::RunState::Ready) {
                    cognia_task_workspace::RunState::Ready => service.settle_run(&settle_run_id),
                    cognia_task_workspace::RunState::Failed => {
                        service.settle_failed_run(&settle_run_id)
                    }
                    cognia_task_workspace::RunState::Cancelled => {
                        service.settle_cancelled_run(&settle_run_id)
                    }
                    state => Err(format!("invalid settle state: {state:?}")),
                }
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            to_json(resources)
        }
        "task_workspace_get" => {
            let task_id: String = required(&args, "taskId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.get_task(&task_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_list" => {
            let session_id: Option<String> = optional(&args, "sessionId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.list_tasks(session_id.as_deref()))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_list_runs" => {
            let task_id: String = required(&args, "taskId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.list_runs(&task_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_list_resources" => {
            let task_id: String = required(&args, "taskId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.list_resources(&task_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_list_resource_events" => {
            let run_id: String = required(&args, "runId")?;
            let page = page_request(&args)?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| {
                    cognia_task_workspace_host::host_surface::resource_events_page(
                        &service, &run_id, &page,
                    )
                })
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_list_resource_index" => {
            let page = page_request(&args)?;
            // A scan of the whole ledger when it has changed: off the runtime.
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service().and_then(|service| {
                    cognia_task_workspace_host::host_surface::resource_index_page(&service, &page)
                })
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_read_resource_capture" => {
            let run_id: String = required(&args, "runId")?;
            let path: String = required(&args, "path")?;
            let offset: u64 = required(&args, "offset")?;
            let length: u64 = required(&args, "length")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service().and_then(|service| {
                    service.read_resource_capture(&run_id, &path, offset, length)
                })
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_get_resource_summary" => {
            let run_id: String = required(&args, "runId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.get_resource_summary(&run_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_record_tool_event" => {
            let run_id: String = required(&args, "runId")?;
            let path: String = required(&args, "path")?;
            let old_path: Option<String> = optional(&args, "oldPath")?;
            let kind: cognia_task_workspace::ResourceEventKind = required(&args, "kind")?;
            let tool_call_id: Option<String> = optional(&args, "toolCallId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| {
                    service.record_tool_event(
                        &run_id,
                        &path,
                        old_path.as_deref(),
                        kind,
                        tool_call_id.as_deref(),
                    )
                })
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_export_resource_manifest" => {
            let task_id: String = required(&args, "taskId")?;
            let run_id: Option<String> = optional(&args, "runId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.export_resource_manifest(&task_id, run_id.as_deref()))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_get_resource" => {
            let task_id: String = required(&args, "taskId")?;
            let path: String = required(&args, "path")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.list_resources(&task_id))
                .map(|resources| {
                    resources
                        .into_iter()
                        .filter(|resource| resource.path == path)
                        .max_by_key(|resource| resource.revision)
                })
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_get_patch_set" => {
            let run_id: String = required(&args, "runId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.get_patch_set(&run_id))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_resource_read_diff" => {
            let run_id: String = required(&args, "runId")?;
            let path: String = required(&args, "path")?;
            let requested_sensitive: Option<bool> = optional(&args, "allowSensitive")?;
            let allow_sensitive = authorize_sensitive_resource(
                requested_sensitive.unwrap_or(false),
                device_id,
                scope,
            )?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.read_patch_diff(&run_id, &path, allow_sensitive))
                .map(Value::String)
                .map_err(RpcError::internal)
        }
        "task_workspace_session_net_changes" => {
            let session_id: String = required(&args, "sessionId")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .session_net_changes(&session_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_resource_read_session_net_diff" => {
            let session_id: String = required(&args, "sessionId")?;
            let workspace_root: String = required(&args, "workspaceRoot")?;
            let path: String = required(&args, "path")?;
            let requested_sensitive: Option<bool> = optional(&args, "allowSensitive")?;
            let allow_sensitive = authorize_sensitive_resource(
                requested_sensitive.unwrap_or(false),
                device_id,
                scope,
            )?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?.read_session_net_diff(
                    &session_id,
                    &workspace_root,
                    &path,
                    allow_sensitive,
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map(Value::String)
            .map_err(RpcError::internal)
        }
        "task_resource_read_text" => {
            let run_id: String = required(&args, "runId")?;
            let rel_path: String = required(&args, "relPath")?;
            let offset: Option<u64> = optional(&args, "offset")?;
            let max_bytes: Option<usize> = optional(&args, "maxBytes")?;
            let requested_sensitive: Option<bool> = optional(&args, "allowSensitive")?;
            let allow_sensitive = authorize_sensitive_resource(
                requested_sensitive.unwrap_or(false),
                device_id,
                scope,
            )?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?.read_resource(
                    &run_id,
                    &rel_path,
                    offset.unwrap_or(0),
                    max_bytes,
                    allow_sensitive,
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_resource_download_open" => {
            let run_id: String = required(&args, "runId")?;
            let rel_path: String = required(&args, "relPath")?;
            let requested_sensitive: Option<bool> = optional(&args, "allowSensitive")?;
            let allow_sensitive = authorize_sensitive_resource(
                requested_sensitive.unwrap_or(false),
                device_id,
                scope,
            )?;
            run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?.open_resource_download(
                    &run_id,
                    &rel_path,
                    allow_sensitive,
                )
            })
            .await
            .and_then(to_json)
        }
        "task_resource_download_read_chunk" => {
            let handle_id: String = required(&args, "handleId")?;
            let offset: u64 = required(&args, "offset")?;
            let length: Option<usize> = optional(&args, "length")?;
            run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .read_download_chunk(&handle_id, offset, length)
            })
            .await
            .and_then(to_json)
        }
        "task_resource_download_close" => {
            let handle_id: String = required(&args, "handleId")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.close_resource_download(&handle_id))
                .map(|_| Value::Null)
                .map_err(RpcError::internal)
        }
        "task_resource_upload_open" => {
            let run_id: String = required(&args, "runId")?;
            let rel_path: String = required(&args, "relPath")?;
            let expected_size: u64 = required(&args, "expectedSize")?;
            let expected_hash: String = required(&args, "expectedHash")?;
            let allow_sensitive: Option<bool> = optional(&args, "allowSensitive")?;
            let opened = run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?.open_resource_upload(
                    &run_id,
                    &rel_path,
                    expected_size,
                    &expected_hash,
                    allow_sensitive.unwrap_or(false),
                )
            })
            .await?;
            record_upload_handle_owner(
                &opened.handle_id,
                account_id,
                device_id,
                UploadHandleKind::TaskResource,
            );
            to_json(opened)
        }
        "task_resource_upload_write_chunk" => {
            let handle_id: String = required(&args, "handleId")?;
            verify_upload_handle_owner(
                &handle_id,
                account_id,
                device_id,
                UploadHandleKind::TaskResource,
            )?;
            let offset: u64 = required(&args, "offset")?;
            let data_base64: String = required(&args, "dataBase64")?;
            let chunk_hash: String = required(&args, "chunkHash")?;
            run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?.write_upload_chunk(
                    &handle_id,
                    offset,
                    &data_base64,
                    &chunk_hash,
                )
            })
            .await
            .and_then(to_json)
        }
        "task_resource_upload_commit" => {
            let handle_id: String = required(&args, "handleId")?;
            verify_upload_handle_owner(
                &handle_id,
                account_id,
                device_id,
                UploadHandleKind::TaskResource,
            )?;
            let handle_for_cleanup = handle_id.clone();
            let result = run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .commit_resource_upload(&handle_id)
            })
            .await
            .and_then(to_json);
            release_upload_handle_owner(&handle_for_cleanup);
            result
        }
        "task_resource_upload_abort" => {
            let handle_id: String = required(&args, "handleId")?;
            verify_upload_handle_owner(
                &handle_id,
                account_id,
                device_id,
                UploadHandleKind::TaskResource,
            )?;
            let handle_for_cleanup = handle_id.clone();
            let result = run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .abort_resource_upload(&handle_id)
            })
            .await
            .map(|_| Value::Null);
            release_upload_handle_owner(&handle_for_cleanup);
            result
        }
        // ADR-0262 S6. The same verified transfer as a task resource upload,
        // into a root this Host authorizes (as `fs_write_workspace_file`)
        // rather than a task run's root, and recorded in no run's ledger.
        // Each opened handle is bound to the (tenant, device, kind) that opened
        // it so another paired device or command family cannot write, commit,
        // or abort its upload.
        "fs_workspace_file_upload_open" => {
            let root = authorize_workspace_root(host, required(&args, "root")?)?;
            let rel_path: String = required(&args, "relPath")?;
            let expected_size: u64 = required(&args, "expectedSize")?;
            let expected_hash: String = required(&args, "expectedHash")?;
            let allow_sensitive: Option<bool> = optional(&args, "allowSensitive")?;
            let replace: Option<bool> = optional(&args, "replace")?;
            let opened = run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?.open_workspace_upload(
                    &root,
                    &rel_path,
                    expected_size,
                    &expected_hash,
                    allow_sensitive.unwrap_or(false),
                    replace.unwrap_or(false),
                )
            })
            .await?;
            record_upload_handle_owner(
                &opened.handle_id,
                account_id,
                device_id,
                UploadHandleKind::Workspace,
            );
            to_json(opened)
        }
        "fs_workspace_file_upload_write_chunk" => {
            let handle_id: String = required(&args, "handleId")?;
            verify_upload_handle_owner(
                &handle_id,
                account_id,
                device_id,
                UploadHandleKind::Workspace,
            )?;
            let offset: u64 = required(&args, "offset")?;
            let data_base64: String = required(&args, "dataBase64")?;
            let chunk_hash: String = required(&args, "chunkHash")?;
            run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?.write_upload_chunk(
                    &handle_id,
                    offset,
                    &data_base64,
                    &chunk_hash,
                )
            })
            .await
            .and_then(to_json)
        }
        "fs_workspace_file_upload_commit" => {
            let handle_id: String = required(&args, "handleId")?;
            verify_upload_handle_owner(
                &handle_id,
                account_id,
                device_id,
                UploadHandleKind::Workspace,
            )?;
            let handle_for_cleanup = handle_id.clone();
            let result = run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .commit_workspace_upload(&handle_id)
            })
            .await
            .and_then(to_json);
            // TransferRegistry::commit_upload removes the handle whether it
            // succeeds or fails, so always drop the owner record too.
            release_upload_handle_owner(&handle_for_cleanup);
            result
        }
        "fs_workspace_file_upload_abort" => {
            let handle_id: String = required(&args, "handleId")?;
            verify_upload_handle_owner(
                &handle_id,
                account_id,
                device_id,
                UploadHandleKind::Workspace,
            )?;
            let handle_for_cleanup = handle_id.clone();
            let result = run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .abort_resource_upload(&handle_id)
            })
            .await
            .map(|_| Value::Null);
            release_upload_handle_owner(&handle_for_cleanup);
            result
        }
        // ADR-0224 A11b. A device continuing a conversation here hands over
        // its working copy: what this host accepts, a chunked upload into a
        // staging area, and the apply that turns it into a checkout. Every
        // write is interactive in the manifest, so each call carries the
        // admin lease the hand-over was granted.
        "code_snapshot_limits_get" => {
            cognia_task_workspace_host::host_surface::code_snapshot_limits_get()
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "code_snapshot_upload_open" => {
            let size_bytes: u64 = required(&args, "sizeBytes")?;
            let sha256: String = required(&args, "sha256")?;
            cognia_task_workspace_host::host_surface::code_snapshot_upload_open(size_bytes, sha256)
                .await
                .map_err(RpcError::validation_failed)
                .and_then(to_json)
        }
        "code_snapshot_upload_write_chunk" => {
            let upload_id: String = required(&args, "uploadId")?;
            let offset: u64 = required(&args, "offset")?;
            let data_base64: String = required(&args, "dataBase64")?;
            let chunk_hash: String = required(&args, "chunkHash")?;
            let permit = TRANSFER_IO_SLOTS
                .acquire()
                .await
                .map_err(|error| RpcError::internal(error.to_string()))?;
            let written =
                cognia_task_workspace_host::host_surface::code_snapshot_upload_write_chunk(
                    upload_id,
                    offset,
                    data_base64,
                    chunk_hash,
                )
                .await;
            drop(permit);
            written
                .map_err(RpcError::validation_failed)
                .and_then(to_json)
        }
        "code_snapshot_upload_commit" => {
            let upload_id: String = required(&args, "uploadId")?;
            cognia_task_workspace_host::host_surface::code_snapshot_upload_commit(upload_id)
                .await
                .map_err(RpcError::validation_failed)
                .and_then(to_json)
        }
        "code_snapshot_upload_cancel" => {
            let upload_id: String = required(&args, "uploadId")?;
            cognia_task_workspace_host::host_surface::code_snapshot_upload_cancel(upload_id)
                .await
                .map(|_| Value::Null)
                .map_err(RpcError::validation_failed)
        }
        "code_snapshot_apply" => {
            let input: cognia_task_workspace::ApplyCodeSnapshot = required(&args, "input")?;
            cognia_task_workspace_host::host_surface::code_snapshot_apply(input)
                .await
                .map_err(RpcError::validation_failed)
                .and_then(to_json)
        }
        "code_checkout_export" => {
            let input: cognia_task_workspace::ExportCodeCheckout = required(&args, "input")?;
            cognia_task_workspace_host::host_surface::code_checkout_export(input)
                .await
                .map_err(RpcError::validation_failed)
                .and_then(to_json)
        }
        "code_result_read_chunk" => {
            let result_id: String = required(&args, "resultId")?;
            let offset: u64 = required(&args, "offset")?;
            run_transfer_io(move || {
                cognia_task_workspace_host::host_surface::service()?
                    .read_code_result_chunk(&result_id, offset)
            })
            .await
            .and_then(to_json)
        }
        "code_result_discard" => {
            let result_id: String = required(&args, "resultId")?;
            cognia_task_workspace_host::host_surface::code_result_discard(result_id)
                .await
                .map(|_| Value::Null)
                .map_err(RpcError::validation_failed)
        }
        "task_workspace_apply" => {
            let run_id: String = required(&args, "runId")?;
            let selection: Option<Vec<cognia_task_workspace::PatchSelection>> =
                optional(&args, "selection")?;
            let allow_irreversible: Option<bool> = optional(&args, "allowIrreversible")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?.apply_patch_set_with_options(
                    &run_id,
                    &selection.unwrap_or_default(),
                    allow_irreversible.unwrap_or(false),
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_undo" => {
            let run_id: String = required(&args, "runId")?;
            let selection: Option<Vec<cognia_task_workspace::PatchSelection>> =
                optional(&args, "selection")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?.undo_patch_set_with_selection(
                    &run_id,
                    &selection.unwrap_or_default(),
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_restore_snapshot" => {
            let run_id: String = required(&args, "runId")?;
            cognia_task_workspace_host::host_surface::task_workspace_restore_snapshot(run_id)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_pin" => {
            let task_id: String = required(&args, "taskId")?;
            let pinned: bool = required(&args, "pinned")?;
            cognia_task_workspace_host::host_surface::service()
                .and_then(|service| service.set_task_pinned(&task_id, pinned))
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "task_workspace_resolve_conflict" => {
            let run_id: String = required(&args, "runId")?;
            let selection: Option<Vec<cognia_task_workspace::PatchSelection>> =
                optional(&args, "selection")?;
            let resolution: cognia_task_workspace::ConflictResolution =
                required(&args, "resolution")?;
            let allow_irreversible: Option<bool> = optional(&args, "allowIrreversible")?;
            tokio::task::spawn_blocking(move || {
                cognia_task_workspace_host::host_surface::service()?.resolve_conflict_with_options(
                    &run_id,
                    &selection.unwrap_or_default(),
                    resolution,
                    allow_irreversible.unwrap_or(false),
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "task_workspace_prune" => tokio::task::spawn_blocking(move || {
            cognia_task_workspace_host::host_surface::service()?.prune()
        })
        .await
        .map_err(|error| RpcError::internal(error.to_string()))?
        .map_err(RpcError::internal)
        .and_then(to_json),
        // File-tree browser: list children / stat one path (reads), and
        // mkdir / delete / rename / copy (CONTROL-gated writes). All use the
        // `root` + `relPath` sandbox shape of the read/write variants above.
        // The one command a client can issue *before* it knows anything. Every
        // other entry point here takes a `root` the caller had to already know,
        // and a caller that guesses wrong gets a refusal it has no way to act
        // on. The headless answer is produced by the enforcement path itself
        // (`validate_workspace_root` creates and canonicalizes the directory),
        // so the reported root is by construction a root this Host accepts.
        "fs_workspace_roots" => {
            if let Some(report) = restricted_workspace_roots(host, device_id, account_id)? {
                return to_json(report);
            }
            if let Some(services) = host.headless() {
                let policy = services.spawn_policy.clone();
                tokio::task::spawn_blocking(move || {
                    let requested = policy.workspaces_dir().to_string_lossy().into_owned();
                    policy.validate_workspace_root(&requested)
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map(|path| cognia_files::files::WorkspaceRootsReport {
                    granted_workspaces: None,
                    roots: vec![cognia_files::files::WorkspaceRoot {
                        path,
                        source: cognia_files::files::WORKSPACE_ROOT_SOURCE_HEADLESS.to_string(),
                    }],
                })
                .map_err(|error| {
                    RpcError::internal(format!("workspaces root unavailable: {error}"))
                })
                .and_then(to_json)
            } else {
                to_json(cognia_files::files::fs_workspace_roots())
            }
        }
        "fs_list_workspace_dir" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: Option<String> = optional(&args, "relPath")?;
            let include_ignored: Option<bool> = optional(&args, "includeIgnored")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_list_workspace_dir(root, rel_path, include_ignored)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "fs_list_workspace_dir_page" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: Option<String> = optional(&args, "relPath")?;
            let include_ignored: Option<bool> = optional(&args, "includeIgnored")?;
            let page_size: Option<usize> = optional(&args, "pageSize")?;
            let page_token: Option<String> = optional(&args, "pageToken")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_list_workspace_dir_page(
                    root,
                    rel_path,
                    include_ignored,
                    page_size,
                    page_token,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "fs_stat_workspace_file" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: String = required(&args, "relPath")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_stat_workspace_file(root, rel_path)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "fs_create_workspace_dir" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: String = required(&args, "relPath")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_create_workspace_dir(root, rel_path)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "fs_delete_workspace_entry" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: String = required(&args, "relPath")?;
            let recursive: Option<bool> = optional(&args, "recursive")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_delete_workspace_entry(root, rel_path, recursive)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "fs_trash_workspace_entry" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let rel_path: String = required(&args, "relPath")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_trash_workspace_entry(root, rel_path)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "fs_restore_workspace_trash" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let trash_id: String = required(&args, "trashId")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_restore_workspace_trash(root, trash_id)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        "fs_rename_workspace_entry" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let from_rel_path: String = required(&args, "fromRelPath")?;
            let to_rel_path: String = required(&args, "toRelPath")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_rename_workspace_entry(root, from_rel_path, to_rel_path)
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }
        "fs_copy_workspace_entry" => {
            let root = workspace_command_root(host, device_id, account_id, name, &args)?;
            let from_rel_path: String = required(&args, "fromRelPath")?;
            let to_rel_path: String = required(&args, "toRelPath")?;
            let recursive: Option<bool> = optional(&args, "recursive")?;
            tokio::task::spawn_blocking(move || {
                cognia_files::files::fs_copy_workspace_entry(
                    root,
                    from_rel_path,
                    to_rel_path,
                    recursive,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(to_json)
        }
        unknown => Err(RpcError::unknown_command(unknown)),
    };
    result
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum UploadHandleKind {
    Workspace,
    TaskResource,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct UploadHandleOwner {
    tenant_id: Option<String>,
    device_id: String,
    kind: UploadHandleKind,
    expires_at: std::time::Instant,
}

const UPLOAD_HANDLE_OWNER_TTL: std::time::Duration = std::time::Duration::from_secs(5 * 60);

static UPLOAD_HANDLE_OWNERS: once_cell::sync::Lazy<
    parking_lot::RwLock<std::collections::HashMap<String, UploadHandleOwner>>,
> = once_cell::sync::Lazy::new(|| parking_lot::RwLock::new(std::collections::HashMap::new()));

fn record_upload_handle_owner_in(
    owners: &mut std::collections::HashMap<String, UploadHandleOwner>,
    handle_id: &str,
    tenant_id: Option<&str>,
    device_id: &str,
    kind: UploadHandleKind,
    now: std::time::Instant,
) {
    owners.retain(|_, owner| owner.expires_at > now);
    owners.insert(
        handle_id.to_string(),
        UploadHandleOwner {
            tenant_id: tenant_id.map(str::to_owned),
            device_id: device_id.to_string(),
            kind,
            expires_at: now + UPLOAD_HANDLE_OWNER_TTL,
        },
    );
}

fn record_upload_handle_owner(
    handle_id: &str,
    tenant_id: Option<&str>,
    device_id: &str,
    kind: UploadHandleKind,
) {
    record_upload_handle_owner_in(
        &mut UPLOAD_HANDLE_OWNERS.write(),
        handle_id,
        tenant_id,
        device_id,
        kind,
        std::time::Instant::now(),
    );
}

fn verify_upload_handle_owner_in(
    owners: &mut std::collections::HashMap<String, UploadHandleOwner>,
    handle_id: &str,
    tenant_id: Option<&str>,
    device_id: &str,
    expected_kind: UploadHandleKind,
    now: std::time::Instant,
) -> Result<(), (StatusCode, Json<RpcError>)> {
    owners.retain(|_, owner| owner.expires_at > now);
    let Some(owner) = owners.get_mut(handle_id) else {
        return Err(RpcError::forbidden(
            "upload handle is unknown or not owned by this device".to_string(),
        ));
    };
    if owner.kind != expected_kind {
        return Err(RpcError::forbidden(
            "upload handle does not match this upload command family".to_string(),
        ));
    }
    if owner.device_id != device_id || owner.tenant_id.as_deref() != tenant_id {
        return Err(RpcError::forbidden(
            "upload handle belongs to another device or tenant".to_string(),
        ));
    }
    owner.expires_at = now + UPLOAD_HANDLE_OWNER_TTL;
    Ok(())
}

fn verify_upload_handle_owner(
    handle_id: &str,
    tenant_id: Option<&str>,
    device_id: &str,
    expected_kind: UploadHandleKind,
) -> Result<(), (StatusCode, Json<RpcError>)> {
    verify_upload_handle_owner_in(
        &mut UPLOAD_HANDLE_OWNERS.write(),
        handle_id,
        tenant_id,
        device_id,
        expected_kind,
        std::time::Instant::now(),
    )
}

fn release_upload_handle_owner(handle_id: &str) {
    UPLOAD_HANDLE_OWNERS.write().remove(handle_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integration_executor_hold_arguments_are_optional_and_typed() {
        let none = serde_json::json!({});
        assert_eq!(
            optional::<i64>(&none, "executorStopUnprovenUntil").unwrap(),
            None
        );
        assert_eq!(optional::<bool>(&none, "executorStopped").unwrap(), None);
        let given = serde_json::json!({"executorStopUnprovenUntil": 42, "executorStopped": true});
        assert_eq!(
            optional::<i64>(&given, "executorStopUnprovenUntil").unwrap(),
            Some(42)
        );
        assert_eq!(
            optional::<bool>(&given, "executorStopped").unwrap(),
            Some(true)
        );
        let wrong =
            serde_json::json!({"executorStopUnprovenUntil": "42", "executorStopped": "true"});
        assert!(optional::<i64>(&wrong, "executorStopUnprovenUntil").is_err());
        assert!(optional::<bool>(&wrong, "executorStopped").is_err());
    }

    #[test]
    fn bundle_executor_stop_observations_require_booleans() {
        for name in ["executorStopRequired", "executorStopUnproven"] {
            assert_eq!(
                optional::<bool>(&serde_json::json!({}), name).unwrap(),
                None
            );
            for value in [true, false] {
                assert_eq!(
                    optional::<bool>(&serde_json::json!({name: value}), name).unwrap(),
                    Some(value)
                );
            }
            assert!(optional::<bool>(&serde_json::json!({name: "false"}), name).is_err());
        }
    }

    fn headless_host_with_workspace_root(
        root: &std::path::Path,
    ) -> std::sync::Arc<crate::headless::HeadlessServices> {
        let mut host = crate::headless::HeadlessServices::stub_for_tests();
        std::sync::Arc::get_mut(&mut host).unwrap().spawn_policy =
            cognia_external_agent::presets::SpawnPolicy::new(root.to_path_buf(), false);
        host
    }

    #[test]
    fn confined_rpc_desktop_roots_still_use_the_registered_registry() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().join("registered");
        let narrow = root.join("narrow");
        let outside = sandbox.path().join("outside");
        std::fs::create_dir_all(&narrow).unwrap();
        std::fs::create_dir(&outside).unwrap();
        cognia_files::files::add_allowed_root(root.to_string_lossy().into_owned());
        let outside = outside.to_string_lossy().into_owned();
        let narrow = narrow.to_string_lossy().into_owned();
        let filesystem_root = sandbox
            .path()
            .ancestors()
            .last()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let effective =
            confine_host_allowed_roots(&[narrow.clone(), outside.clone()], None).unwrap();
        assert_eq!(
            effective,
            vec![std::path::Path::new(&narrow).canonicalize().unwrap()]
        );
        for roots in [
            vec![outside],
            vec![filesystem_root],
            vec![],
            vec![root.join("missing").to_string_lossy().into_owned()],
        ] {
            assert!(confine_host_allowed_roots(&roots, None).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn confined_rpc_keeps_canonical_roots_after_validation_for_both_hosts() {
        for headless in [false, true] {
            for command in ["write_text_file_confined", "ensure_dir_confined"] {
                let sandbox = tempfile::tempdir().unwrap();
                let root = sandbox.path().join("registered");
                let narrow = root.join("narrow");
                let outside = sandbox.path().join("outside");
                std::fs::create_dir_all(&narrow).unwrap();
                std::fs::create_dir(&outside).unwrap();
                let policy = if headless {
                    Some(cognia_external_agent::presets::SpawnPolicy::new(
                        root.clone(),
                        false,
                    ))
                } else {
                    cognia_files::files::add_allowed_root(root.to_string_lossy().into_owned());
                    None
                };
                let roots = confine_host_allowed_roots(
                    &[narrow.to_string_lossy().into_owned()],
                    policy.as_ref(),
                )
                .unwrap();
                std::fs::rename(&narrow, root.join("original")).unwrap();
                std::os::unix::fs::symlink(&outside, &narrow).unwrap();
                let target = narrow.join("new/entry").to_string_lossy().into_owned();
                let result = if command == "write_text_file_confined" {
                    cognia_files::files::write_text_file_confined_with_canonical_roots(
                        &target, "x", &roots,
                    )
                } else {
                    cognia_files::files::ensure_dir_confined_with_canonical_roots(&target, &roots)
                };
                assert!(
                    result.is_err(),
                    "{command} widened authority (headless={headless})"
                );
                assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
            }
        }
    }

    #[tokio::test]
    async fn confined_rpc_headless_roots_use_policy_without_renderer_registration() {
        let sandbox = tempfile::tempdir().unwrap();
        let workspaces = sandbox.path().join("workspaces");
        let root = workspaces.join("project");
        let outside = sandbox.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir(&outside).unwrap();
        let state = super::super::tests::test_state();
        let host = headless_host_with_workspace_root(&workspaces);

        for command in ["write_text_file_confined", "ensure_dir_confined"] {
            let filesystem_root = sandbox.path().ancestors().last().unwrap().to_path_buf();
            for requested_root in [&outside, &filesystem_root] {
                let result = dispatch(
                    command,
                    json!({
                        "path": outside.join(command).join("entry"),
                        "content": "x",
                        "allowedRoots": [requested_root],
                    }),
                    &state,
                    &host,
                    "confined-device",
                    None,
                    None,
                )
                .await;
                assert!(
                    result.is_err(),
                    "{command} accepted a root outside the policy"
                );
                assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
            }

            // Relative roots must use the canonical path returned by the
            // policy, rather than resolving against the Host process's cwd.
            for (index, requested_root) in [root.to_string_lossy().into_owned(), "project".into()]
                .into_iter()
                .enumerate()
            {
                let target = root.join(format!("{command}-{index}")).join("entry");
                let result = dispatch(
                    command,
                    json!({
                        "path": target,
                        "content": "x",
                        "allowedRoots": [requested_root],
                    }),
                    &state,
                    &host,
                    "confined-device",
                    None,
                    None,
                )
                .await;
                assert_eq!(result.unwrap(), Value::Null);
                if command == "write_text_file_confined" {
                    assert_eq!(std::fs::read_to_string(target).unwrap(), "x");
                } else {
                    assert!(target.is_dir());
                }
            }
        }
    }

    #[tokio::test]
    async fn confined_rpc_roots_are_bounded_by_the_host_and_keep_the_requester_limit() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().join("registered");
        let narrow = root.join("narrow");
        let outside = sandbox.path().join("outside");
        std::fs::create_dir_all(&narrow).unwrap();
        std::fs::create_dir(&outside).unwrap();
        cognia_files::files::add_allowed_root(root.to_string_lossy().into_owned());
        let state = super::super::tests::test_state();
        let host = headless_host_with_workspace_root(&root);

        for command in ["write_text_file_confined", "ensure_dir_confined"] {
            let filename = format!("{command}/file.txt");
            let denied_target = outside.join(&filename);
            let filesystem_root = sandbox.path().ancestors().last().unwrap().to_path_buf();
            for requested_roots in [
                vec![outside.clone()],
                vec![sandbox.path().to_path_buf()],
                vec![filesystem_root],
                vec![root.join("missing")],
                vec![],
            ] {
                let result = dispatch(
                    command,
                    json!({
                        "path": denied_target,
                        "content": "x",
                        "allowedRoots": requested_roots,
                    }),
                    &state,
                    &host,
                    "confined-device",
                    None,
                    None,
                )
                .await;
                assert!(result.is_err(), "{command} trusted a caller-supplied root");
                assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
            }

            // Even a registered target is refused when it is outside the
            // requester's narrower roots; invalid roots cannot widen them.
            let sibling = root.join(&filename);
            let result = dispatch(
                command,
                json!({
                    "path": sibling,
                    "content": "x",
                    "allowedRoots": [narrow, outside],
                }),
                &state,
                &host,
                "confined-device",
                None,
                None,
            )
            .await;
            assert!(result.is_err(), "{command} ignored the narrower root");
            assert!(!sibling.exists());
            assert!(!sibling.parent().unwrap().exists());

            let allowed_target = narrow.join(filename);
            let result = dispatch(
                command,
                json!({
                    "path": allowed_target,
                    "content": "x",
                    "allowedRoots": [narrow, outside],
                }),
                &state,
                &host,
                "confined-device",
                None,
                None,
            )
            .await;
            assert_eq!(result.unwrap(), Value::Null);
            if command == "write_text_file_confined" {
                assert_eq!(std::fs::read_to_string(allowed_target).unwrap(), "x");
            } else {
                assert!(allowed_target.is_dir());
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn confined_rpc_roots_are_checked_after_resolving_symlink_aliases() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().join("registered");
        let outside = sandbox.path().join("outside");
        let alias = sandbox.path().join("alias");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::os::unix::fs::symlink(&root, &alias).unwrap();
        let escape = root.join("escape");
        std::os::unix::fs::symlink(&outside, &escape).unwrap();
        cognia_files::files::add_allowed_root(root.to_string_lossy().into_owned());
        let state = super::super::tests::test_state();
        let host = headless_host_with_workspace_root(&root);
        for command in ["write_text_file_confined", "ensure_dir_confined"] {
            for (requested_root, permitted) in [(&escape, false), (&alias, true)] {
                let target = requested_root.join(command).join("nested");
                let result = dispatch(
                    command,
                    json!({
                        "path": target,
                        "content": "x",
                        "allowedRoots": [requested_root],
                    }),
                    &state,
                    &host,
                    "confined-device",
                    None,
                    None,
                )
                .await;
                assert_eq!(result.is_ok(), permitted, "{command}: {result:?}");
                assert_eq!(target.exists(), permitted);
            }
            assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
        }
    }

    #[test]
    fn workspace_write_conflict_preserves_current_hash_and_http_status() {
        for current_sha256 in [None, Some("a".repeat(64))] {
            let error = cognia_files::files::WorkspaceWriteError::Conflict {
                current_sha256: current_sha256.clone(),
            };
            let (status, Json(rpc_error)) = workspace_write_error(error);
            assert_eq!(status, StatusCode::CONFLICT);
            assert_eq!(rpc_error.code, "workspace_file_conflict");
            assert!(!rpc_error.retryable);
            let payload: Value = serde_json::from_str(
                rpc_error
                    .message
                    .strip_prefix("workspace_file_conflict:")
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(payload, json!({ "currentSha256": current_sha256 }));
        }
        assert_eq!(
            workspace_write_error(
                cognia_files::files::WorkspaceWriteError::InvalidPrecondition {
                    message: "invalid hash".into(),
                }
            )
            .0,
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn changeset_rejections_answer_a_client_status_not_a_server_fault() {
        let status = |code: &str| {
            scm_command_error(cognia_core::command_error::CommandError {
                code: code.into(),
                message: "m".into(),
                retryable: false,
            })
            .0
        };
        assert_eq!(status("busy"), StatusCode::CONFLICT);
        assert_eq!(status("stale_candidate"), StatusCode::CONFLICT);
        assert_eq!(status("checks"), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(status("invalid_workspace"), StatusCode::BAD_REQUEST);
        assert_eq!(status("not_found"), StatusCode::NOT_FOUND);
        assert_eq!(
            status("service_unavailable"),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(status("git"), StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[test]
    fn changeset_command_error_keeps_its_code_and_retryability_on_the_wire() {
        let error = cognia_task_workspace::IntegrationError::TargetMoved {
            expected: "expected-tip".into(),
            actual: Some("new-tip".into()),
        };
        let message = error.to_string();
        let (status, Json(rpc_error)) =
            scm_command_error(cognia_core::command_error::CommandError {
                code: error.code().to_string(),
                message: message.clone(),
                retryable: error.retryable(),
            });
        // A target that moved is a state race, not a server fault.
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(
            serde_json::to_value(rpc_error).unwrap(),
            json!({
                "code": "target_moved",
                "message": message,
                "retryable": true
            })
        );
    }

    #[tokio::test]
    async fn cancelled_transfer_io_keeps_its_slot_until_disk_work_finishes() {
        let reserved = TRANSFER_IO_SLOTS.acquire_many(7).await.unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let call = tokio::spawn(run_transfer_io(move || {
            let _ = started_tx.send(());
            release_rx.recv().unwrap();
            Ok(())
        }));
        started_rx.await.unwrap();
        call.abort();
        let _ = call.await;
        let held = TRANSFER_IO_SLOTS.available_permits();
        release_tx.send(()).unwrap();
        let last = TRANSFER_IO_SLOTS.acquire().await.unwrap();
        assert_eq!(
            held, 0,
            "cancelling a caller released a still-running disk slot"
        );
        drop((last, reserved));
    }

    #[test]
    fn command_family_is_non_empty_and_unique() {
        assert!(!COMMANDS.is_empty());
        let unique: std::collections::HashSet<_> = COMMANDS.iter().copied().collect();
        assert_eq!(unique.len(), COMMANDS.len());
    }

    #[test]
    fn registry_inventory_and_lifecycle_commands_are_remotely_routed() {
        for command in [
            "task_workspace_bundle_begin",
            "task_workspace_bundle_turn_begin",
            "task_workspace_bundle_turn_settle",
            "task_workspace_bundle_turn_abort",
            "task_workspace_bundle_turn_get",
            "task_workspace_managed_list",
            "task_workspace_environment_list",
            "task_workspace_bundle_list",
            "task_workspace_bundle_acquire",
            "task_workspace_bundle_apply",
            "task_workspace_bundle_handoff_retry",
            "task_workspace_bundle_handoff_get",
            "task_workspace_bundle_handoff_undo",
            "task_workspace_bundle_handoff_undo_get",
            "task_workspace_reconcile",
            "task_workspace_policy_get",
            "task_workspace_policy_set",
            "task_workspace_port_lease_get",
            "task_workspace_port_lease_ensure",
            "task_workspace_port_lease_resolve",
            "task_workspace_port_lease_resolve_ensure",
            "task_workspace_port_lease_subject_ensure",
            "task_workspace_port_lease_subject_get",
            "task_workspace_port_lease_subject_release",
            "task_workspace_port_lease_release",
            "task_workspace_port_lease_list",
            "task_workspace_maintenance_run",
            "task_workspace_maintenance_events",
            "task_workspace_managed_archive",
            "task_workspace_managed_adopt",
            "task_workspace_environment_adopt",
            "task_workspace_environment_create_branch",
            "task_workspace_environment_delete_branch",
            "task_workspace_changeset_get",
            "task_workspace_changeset_list",
            "task_workspace_changeset_eligibility",
            "task_workspace_integration_analyze",
            "task_workspace_integration_get",
            "task_workspace_integration_list",
            "task_workspace_changeset_capture",
            "task_workspace_changeset_mark_ready",
            "task_workspace_changeset_record_review",
            "task_workspace_changeset_record_check",
            "task_workspace_changeset_approve",
            "task_workspace_changeset_record_pull_request",
            "task_workspace_changeset_record_pull_request_merge",
            "task_workspace_changeset_abandon",
            "task_workspace_integration_prepare",
            "task_workspace_integration_record_check",
            "task_workspace_integration_publish",
            "task_workspace_integration_rebuild",
            "task_workspace_integration_drop_item",
            "task_workspace_integration_abort",
            "task_workspace_integration_rollback",
            "task_workspace_managed_restore",
            "task_workspace_managed_delete",
            "task_workspace_acquisition_cancel",
            "task_workspace_acquisition_list",
        ] {
            assert!(COMMANDS.contains(&command), "missing {command}");
        }
    }

    #[test]
    fn opaque_git_target_roundtrip_and_host_path_mapping() {
        let tmp = tempfile::TempDir::new().unwrap();
        let nested = tmp.path().join("packages/app");
        std::fs::create_dir_all(&nested).unwrap();
        let workspaces = vec![cognia_files::files::RemoteGitWorkspace {
            workspace_id: "ws-main".into(),
            display_name: "Main".into(),
            path: tmp.path().to_string_lossy().to_string(),
        }];

        let encoded_root =
            opaque_target_for_host_path(&tmp.path().to_string_lossy(), &workspaces).unwrap();
        assert_eq!(
            decode_opaque_git_target(&encoded_root),
            Some(("ws-main".to_string(), String::new()))
        );

        let encoded_nested =
            opaque_target_for_host_path(&nested.to_string_lossy(), &workspaces).unwrap();
        assert_eq!(
            decode_opaque_git_target(&encoded_nested),
            Some(("ws-main".to_string(), "packages/app".to_string()))
        );

        let outside = tempfile::TempDir::new().unwrap();
        assert!(
            opaque_target_for_host_path(&outside.path().to_string_lossy(), &workspaces).is_none()
        );
    }

    #[test]
    fn upload_handles_enforce_device_tenant_kind_and_ttl() {
        let mut owners = std::collections::HashMap::new();
        let now = std::time::Instant::now();
        let ws_handle = "upload-handle-ownership-ws";
        let task_handle = "upload-handle-ownership-task";
        assert!(verify_upload_handle_owner_in(
            &mut owners,
            ws_handle,
            Some("tenant-a"),
            "dev-1",
            UploadHandleKind::Workspace,
            now
        )
        .is_err());

        record_upload_handle_owner_in(
            &mut owners,
            ws_handle,
            Some("tenant-a"),
            "dev-1",
            UploadHandleKind::Workspace,
            now,
        );
        record_upload_handle_owner_in(
            &mut owners,
            task_handle,
            Some("tenant-a"),
            "dev-1",
            UploadHandleKind::TaskResource,
            now,
        );

        // Matching device, tenant, and command family succeed.
        assert!(verify_upload_handle_owner_in(
            &mut owners,
            ws_handle,
            Some("tenant-a"),
            "dev-1",
            UploadHandleKind::Workspace,
            now
        )
        .is_ok());
        assert!(verify_upload_handle_owner_in(
            &mut owners,
            task_handle,
            Some("tenant-a"),
            "dev-1",
            UploadHandleKind::TaskResource,
            now
        )
        .is_ok());

        // Cross-device, cross-tenant, and cross-command-family access are rejected.
        assert!(verify_upload_handle_owner_in(
            &mut owners,
            ws_handle,
            Some("tenant-a"),
            "dev-2",
            UploadHandleKind::Workspace,
            now
        )
        .is_err());
        assert!(verify_upload_handle_owner_in(
            &mut owners,
            ws_handle,
            Some("tenant-b"),
            "dev-1",
            UploadHandleKind::Workspace,
            now
        )
        .is_err());
        assert!(verify_upload_handle_owner_in(
            &mut owners,
            ws_handle,
            None,
            "dev-1",
            UploadHandleKind::Workspace,
            now
        )
        .is_err());
        assert!(verify_upload_handle_owner_in(
            &mut owners,
            ws_handle,
            Some("tenant-a"),
            "dev-1",
            UploadHandleKind::TaskResource,
            now
        )
        .is_err());
        assert!(verify_upload_handle_owner_in(
            &mut owners,
            task_handle,
            Some("tenant-a"),
            "dev-1",
            UploadHandleKind::Workspace,
            now
        )
        .is_err());

        // Expired handles are swept lazily and rejected after TTL.
        let after_ttl = now + UPLOAD_HANDLE_OWNER_TTL + std::time::Duration::from_secs(1);
        assert!(verify_upload_handle_owner_in(
            &mut owners,
            ws_handle,
            Some("tenant-a"),
            "dev-1",
            UploadHandleKind::Workspace,
            after_ttl
        )
        .is_err());
        assert!(owners.is_empty());
    }
}
