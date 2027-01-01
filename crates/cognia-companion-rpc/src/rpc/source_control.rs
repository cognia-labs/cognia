//! Companion RPC source-control (Git) command dispatcher and workspace root
//! resolver.
//!
//! Resolves tenant-authorized Git workspaces for both desktop (renderer-backed
//! root registry) and headless (policy-owned workspace root) hosts, and
//! dispatches Git status, diff, branch, commit, and remote commands.

use super::*;

#[derive(Clone)]
struct RemoteGitTarget {
    workspace: cognia_files::files::RemoteGitWorkspace,
    relative_path: String,
    resolved_path: std::path::PathBuf,
    workspace_ref: Option<HostWorkspaceRef>,
}

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum HostWorkspaceRef {
    AuthorizedRoot {
        root_id: String,
        relative_path: String,
    },
    PluginCache {
        plugin_id: String,
        segments: Vec<String>,
    },
}

fn relative_path_from_args(
    args: &Value,
    key: &str,
) -> Result<String, (StatusCode, Json<RpcError>)> {
    optional::<String>(args, key).map(|value| value.unwrap_or_default())
}

/// Where a host's remote Git workspaces come from.
///
/// On desktop, workspaces are the account-scoped roots the renderer registers
/// via `fs_set_allowed_roots` (`lib/files/allowed-roots-sync.ts`). Because
/// that command targets the client renderer and the headless backend never
/// runs a renderer, the headless host instead treats every directory directly
/// under its policy-owned workspaces root as a Git workspace—sharing the same
/// trust boundary that `authorize_workspace_root` applies to workspace file
/// commands (`filesystem::workspace_command_root`, ADR-0245).
#[derive(Clone)]
pub(super) enum GitWorkspaceSource {
    DesktopRegistry,
    HeadlessPolicy(cognia_external_agent::presets::SpawnPolicy),
}

impl GitWorkspaceSource {
    pub(super) fn for_host(host: &dyn crate::rpc_host::RpcHost) -> Self {
        match host.headless() {
            Some(services) => Self::HeadlessPolicy(services.spawn_policy.clone()),
            None => Self::DesktopRegistry,
        }
    }

    /// The workspaces the caller's tenant may name.
    ///
    /// `tenant_id` is the request's device tenant (the security store's id
    /// space). The desktop registry is keyed by the **local account** the
    /// renderer registered its roots under (`lib/files/allowed-roots-sync.ts`),
    /// a different id space: the Host translates through its own binding
    /// (`host_identity::namespace_for_tenant`) and never takes the requester's
    /// word for the account. A tenant no unlocked account is bound to has no
    /// workspaces.
    pub(super) fn list(&self, tenant_id: &str) -> Vec<cognia_files::files::RemoteGitWorkspace> {
        match self {
            Self::DesktopRegistry => desktop_registry_account(tenant_id)
                .map(|account| cognia_files::files::list_remote_git_workspaces(&account))
                .unwrap_or_default(),
            Self::HeadlessPolicy(policy) => list_headless_git_workspaces(policy),
        }
    }

    /// Resolve `relative_path` inside the workspace `tenant_id` names by
    /// `workspace_id` — see [`Self::list`] for the id spaces.
    pub(super) fn resolve(
        &self,
        tenant_id: &str,
        workspace_id: &str,
        relative_path: &str,
    ) -> Result<(cognia_files::files::RemoteGitWorkspace, std::path::PathBuf), String> {
        match self {
            Self::DesktopRegistry => cognia_files::files::resolve_remote_git_workspace_path(
                &desktop_registry_account(tenant_id).ok_or_else(|| {
                    "Git workspace is not authorized for this account".to_string()
                })?,
                workspace_id,
                Some(relative_path),
            ),
            Self::HeadlessPolicy(policy) => {
                let workspace = resolve_headless_git_workspace(policy, workspace_id)?;
                let resolved = cognia_files::files::resolve_git_workspace_relative_path(
                    &workspace,
                    Some(relative_path),
                )?;
                Ok((workspace, resolved))
            }
        }
    }
}

/// The local account whose desktop-registered roots a request from `tenant_id`
/// may name: the account this Host bound that tenant to, or none.
fn desktop_registry_account(tenant_id: &str) -> Option<String> {
    cognia_companion::host_identity::namespace_for_tenant(tenant_id)
}

/// A headless Git workspace id is the bare name of a directory directly under
/// the workspaces root — one normal path component, nothing that could climb.
fn headless_workspace_dir_name(workspace_id: &str) -> Option<&str> {
    let name = workspace_id.trim();
    let mut components = std::path::Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(only)), None)
            if only == name && !name.starts_with('.') && !name.contains(['/', '\\']) =>
        {
            Some(name)
        }
        _ => None,
    }
}

fn resolve_headless_git_workspace(
    policy: &cognia_external_agent::presets::SpawnPolicy,
    workspace_id: &str,
) -> Result<cognia_files::files::RemoteGitWorkspace, String> {
    let name = headless_workspace_dir_name(workspace_id)
        .ok_or_else(|| "Git workspace is not authorized for this account".to_string())?;
    // `validate_workspace_root` joins a relative name onto the workspaces root,
    // canonicalizes it and refuses anything that escapes — the policy owns the
    // boundary, this arm only names a directory inside it.
    let path = policy
        .validate_workspace_root(name)
        .map_err(|_| "Git workspace is not authorized for this account".to_string())?;
    if !std::path::Path::new(&path).is_dir() {
        return Err("Git workspace is not authorized for this account".to_string());
    }
    Ok(cognia_files::files::RemoteGitWorkspace {
        workspace_id: name.to_string(),
        display_name: name.to_string(),
        path,
    })
}

fn list_headless_git_workspaces(
    policy: &cognia_external_agent::presets::SpawnPolicy,
) -> Vec<cognia_files::files::RemoteGitWorkspace> {
    let Ok(root) = policy.validate_workspace_root(".") else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut workspaces = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_string();
            headless_workspace_dir_name(&name)?;
            Some(cognia_files::files::RemoteGitWorkspace {
                workspace_id: name.clone(),
                display_name: name,
                path: entry.path().to_string_lossy().into_owned(),
            })
        })
        .collect::<Vec<_>>();
    workspaces.sort_by(|left, right| left.workspace_id.cmp(&right.workspace_id));
    workspaces
}

fn resolve_remote_target(
    source: &GitWorkspaceSource,
    args: &Value,
    account_id: Option<&str>,
    relative_key: &str,
) -> Result<RemoteGitTarget, (StatusCode, Json<RpcError>)> {
    let account_id = account_id
        .ok_or_else(|| RpcError::forbidden("remote Git requires an account-bound device token"))?;
    let workspace_id: String = required(args, "workspaceId")?;
    let relative_path = relative_path_from_args(args, relative_key)?;
    let (workspace, resolved_path) = source
        .resolve(account_id, &workspace_id, &relative_path)
        .map_err(RpcError::forbidden)?;
    let workspace_ref = HostWorkspaceRef::AuthorizedRoot {
        root_id: workspace.workspace_id.clone(),
        relative_path: relative_path.clone(),
    };
    Ok(RemoteGitTarget {
        workspace,
        relative_path,
        resolved_path,
        workspace_ref: Some(workspace_ref),
    })
}

/// Which argument key carries the workspace-relative path for `name`.
///
/// Shared by `prepare_workspace_ref_args` and `prepare_remote_args` so an
/// `authorized-root` ref normalizes onto the exact key the workspace-id path
/// will read back.
fn relative_key_for(name: &str) -> &'static str {
    match name {
        "git_clone" | "git_clone_guarded" => "destinationRelativePath",
        "git_worktree_commit" | "git_worktree_remove" => "worktreeRelativePath",
        "git_worktree_add" => "destinationRelativePath",
        _ => "relativePath",
    }
}

/// Resolve an optional `workspaceRef` into concrete path arguments.
///
/// Returns the (possibly rewritten) args plus a target when this function
/// resolved one itself. An `authorized-root` ref is normalized onto
/// `workspaceId` + the command's relative-path key and handed back with no
/// target, so the existing workspace-id path resolves it under the same
/// account-scoped root check it always has — dropping it here instead would
/// leave `git_clone_guarded` with a ref it accepts in validation and then
/// silently ignores.
fn prepare_workspace_ref_args(
    host: &dyn crate::rpc_host::RpcHost,
    name: &str,
    mut args: Value,
    scope: Option<&str>,
) -> Result<(Value, Option<RemoteGitTarget>), (StatusCode, Json<RpcError>)> {
    if cognia_companion::jwt::is_service_scope(scope) {
        return Ok((args, None));
    }
    let Some(workspace_ref) = optional::<HostWorkspaceRef>(&args, "workspaceRef")? else {
        return Ok((args, None));
    };
    let (plugin_id, segments) = match &workspace_ref {
        HostWorkspaceRef::AuthorizedRoot {
            root_id,
            relative_path,
        } => {
            let object = args
                .as_object_mut()
                .ok_or_else(|| RpcError::malformed("Git RPC arguments must be an object".into()))?;
            object.remove("workspaceRef");
            object.insert("workspaceId".into(), Value::String(root_id.clone()));
            object.insert(
                relative_key_for(name).into(),
                Value::String(relative_path.clone()),
            );
            return Ok((args, None));
        }
        HostWorkspaceRef::PluginCache {
            plugin_id,
            segments,
        } => (plugin_id, segments),
    };
    let resolved = cognia_plugin_runtime::api_bridge::plugin_workspace_repo_dir_for_state(
        host.plugin_runtime(),
        plugin_id,
        segments,
    )
    .map_err(|error| RpcError::forbidden(error.to_string()))?;
    let resolved_path = std::path::PathBuf::from(&resolved);
    let mut cache_root = resolved_path.clone();
    for _ in segments {
        cache_root.pop();
    }
    let object = args
        .as_object_mut()
        .ok_or_else(|| RpcError::malformed("Git RPC arguments must be an object".into()))?;
    object.remove("workspaceRef");
    match name {
        "git_clone_guarded" => {
            object.insert("destination".into(), Value::String(resolved));
        }
        "git_init" => {
            object.insert("path".into(), Value::String(resolved));
        }
        "git_worktree_add" | "git_worktree_remove" | "git_worktree_commit" => {
            return Err(RpcError::malformed(
                "plugin cache refs do not support worktree operations".into(),
            ));
        }
        _ => {
            object.insert("repoPath".into(), Value::String(resolved));
        }
    }
    let target = RemoteGitTarget {
        workspace: cognia_files::files::RemoteGitWorkspace {
            workspace_id: format!("plugin-cache:{plugin_id}"),
            display_name: plugin_id.clone(),
            path: cache_root.to_string_lossy().into_owned(),
        },
        relative_path: segments.join("/"),
        resolved_path,
        workspace_ref: Some(workspace_ref),
    };
    if name != "git_clone_guarded"
        && name != "git_init"
        && cognia_git::read::repository_boundaries(&target.resolved_path.to_string_lossy()).is_ok()
    {
        authorize_discovered_repository(&target)?;
    }
    Ok((args, Some(target)))
}

fn authorize_discovered_repository(
    target: &RemoteGitTarget,
) -> Result<(), (StatusCode, Json<RpcError>)> {
    let bounds = cognia_git::read::repository_boundaries(&target.resolved_path.to_string_lossy())
        .map_err(|error| {
        let (status, Json(mut err)) = git_error_to_rpc(error);
        err.message = sanitize_text(&err.message, target);
        err.details = err.details.map(|v| sanitize_value(v, target));
        (status, Json(err))
    })?;
    let root = std::path::Path::new(&target.workspace.path)
        .canonicalize()
        .map_err(|_| RpcError::forbidden("authorized Git workspace is no longer available"))?;
    if !bounds.workdir.starts_with(&root)
        || !bounds.git_dir.starts_with(&root)
        || !bounds.common_dir.starts_with(&root)
    {
        return Err(RpcError::forbidden(
            "discovered repository escapes the authorized Git workspace",
        ));
    }
    Ok(())
}

/// Convert a typed `GitError` into an `RpcError` preserving `kind` (via both
/// `code = "git:<kind>"` for HTTP + WebRTC and `details.gitError`) so paired
/// clients can drive the same recovery UI as desktop Tauri.
fn git_error_to_rpc(error: cognia_git::error::GitError) -> (StatusCode, Json<RpcError>) {
    use cognia_git::error::GitError;
    let status = match &error {
        GitError::InvalidArgument(_)
        | GitError::IdentityRequired(_)
        | GitError::BranchCheckedOutElsewhere(_)
        | GitError::BranchNotFullyMerged(_)
        | GitError::DirtyWorkingTree(_)
        | GitError::MergeConflict(_)
        | GitError::PatchFailed(_)
        | GitError::NotARepo(_)
        | GitError::NotFound(_)
        | GitError::TargetChanged(_)
        | GitError::Cancelled
        | GitError::AuthRequired(_) => StatusCode::BAD_REQUEST,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    let serialized = serde_json::to_value(&error)
        .unwrap_or_else(|_| json!({ "kind": "commandFailed", "detail": error.to_string() }));
    let kind = serialized
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("commandFailed");
    let detail = serialized
        .get("detail")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| error.to_string());
    let mut rpc = RpcError::new(format!("git:{kind}"), detail);
    rpc.details = Some(json!({ "gitError": serialized }));
    (status, Json(rpc))
}

/// Extract a local filesystem path if `url` points at the local host (raw path,
/// relative path, or `file://` URL). Returns `None` for network URLs (`https://`,
/// `ssh://`, `git://`, SCP-style `user@host:path`).
fn local_remote_path(url: &str, repo_dir: &std::path::Path) -> Option<std::path::PathBuf> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("file:") {
        if let Ok(parsed) = url::Url::parse(trimmed) {
            if let Ok(path) = parsed.to_file_path() {
                return Some(path);
            }
        }
        let stripped = trimmed
            .strip_prefix("file://")
            .or_else(|| trimmed.strip_prefix("file:"))
            .unwrap_or(trimmed);
        return Some(std::path::PathBuf::from(stripped));
    }
    if is_local_remote_url(trimmed) {
        return Some(std::path::PathBuf::from(trimmed));
    }
    // Any explicit scheme (`https://`, `http://`, `ssh://`, `git://`, ...) or
    // SCP-like `host:repo` (without leading `./` or `../`) is a network remote.
    if trimmed.contains("://") {
        return None;
    }
    if !trimmed.starts_with('.')
        && !trimmed.starts_with('/')
        && trimmed
            .split_once(':')
            .is_some_and(|(host, rest)| !host.is_empty() && !host.contains('/') && !rest.is_empty())
    {
        return None;
    }
    // Relative filesystem path (e.g. `../other.git`).
    Some(repo_dir.join(trimmed))
}

fn canonicalize_nearest(path: &std::path::Path) -> Option<std::path::PathBuf> {
    if let Ok(canon) = path.canonicalize() {
        return Some(canon);
    }
    let mut current = path.to_path_buf();
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    while !current.exists() {
        let name = current.file_name()?.to_os_string();
        suffix.push(name);
        current = current.parent()?.to_path_buf();
    }
    let mut base = current.canonicalize().ok()?;
    for seg in suffix.into_iter().rev() {
        base.push(seg);
    }
    Some(base)
}

/// Ensure a remote URL used by a paired device cannot execute external helpers
/// (`ext::`, `fd::`) or read/write a local repository outside the authorized
/// workspace root.
fn authorize_remote_url_for_target(
    url: &str,
    repo_dir: &std::path::Path,
    target: &RemoteGitTarget,
) -> Result<(), (StatusCode, Json<RpcError>)> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("ext::") || lower.starts_with("fd::") {
        return Err(RpcError::forbidden(
            "remote protocol is not permitted for paired Git operations",
        ));
    }
    if let Some(local_path) = local_remote_path(trimmed, repo_dir) {
        let root = std::path::Path::new(&target.workspace.path)
            .canonicalize()
            .map_err(|_| RpcError::forbidden("authorized Git workspace is no longer available"))?;
        let canonical = canonicalize_nearest(&local_path).ok_or_else(|| {
            RpcError::forbidden(
                "remote repository path cannot be verified inside authorized workspace",
            )
        })?;
        if !canonical.starts_with(&root) {
            return Err(RpcError::forbidden(
                "remote repository target escapes the authorized Git workspace",
            ));
        }
    }
    Ok(())
}

/// Verify that the effective fetch/push URLs of the targeted remote(s) stay
/// within the authorized workspace boundary when a paired device runs fetch,
/// pull, push, sync, tag push, or stack push.
fn authorize_configured_remotes(
    repo_path: &str,
    remote: Option<&str>,
    target: &RemoteGitTarget,
) -> Result<(), (StatusCode, Json<RpcError>)> {
    let repo_dir = std::path::Path::new(repo_path);
    let repo = cognia_git::read::open_repo(repo_path).map_err(git_error_to_rpc)?;
    let remotes = cognia_git::remote::list_remotes(repo_path).map_err(git_error_to_rpc)?;
    if let Some(name) = remote {
        if let Some(found) = remotes.iter().find(|r| r.name == name) {
            authorize_remote_url_for_target(&found.fetch_url, repo_dir, target)?;
            authorize_remote_url_for_target(&found.push_url, repo_dir, target)?;
            return Ok(());
        }
        // Not a configured remote name: also reject raw URLs/paths escaping root.
        return Err(git_error_to_rpc(
            cognia_git::error::GitError::InvalidArgument(
                format!("unknown configured remote: {name}").into(),
            ),
        ));
    }
    // Check default / all configured remotes when no specific remote was named.
    let _ = repo;
    for entry in &remotes {
        authorize_remote_url_for_target(&entry.fetch_url, repo_dir, target)?;
        authorize_remote_url_for_target(&entry.push_url, repo_dir, target)?;
    }
    Ok(())
}

fn prepare_remote_args(
    source: &GitWorkspaceSource,
    name: &str,
    mut args: Value,
    account_id: Option<&str>,
    scope: Option<&str>,
) -> Result<(Value, Option<RemoteGitTarget>), (StatusCode, Json<RpcError>)> {
    if cognia_companion::jwt::is_service_scope(scope) || name == "git_workspace_list" {
        return Ok((args, None));
    }
    let object = args
        .as_object_mut()
        .ok_or_else(|| RpcError::malformed("Git RPC arguments must be an object".into()))?;
    let relative_key = relative_key_for(name);
    let target = resolve_remote_target(
        source,
        &Value::Object(object.clone()),
        account_id,
        relative_key,
    )?;
    let resolved = target.resolved_path.to_string_lossy().to_string();
    match name {
        "git_clone" | "git_clone_guarded" => {
            object.insert("destination".into(), Value::String(resolved));
        }
        "git_init" => {
            object.insert("path".into(), Value::String(resolved));
        }
        "git_worktree_add" | "git_worktree_remove" => {
            let repository_target = resolve_remote_target(
                source,
                &Value::Object(object.clone()),
                account_id,
                "relativePath",
            )?;
            authorize_discovered_repository(&repository_target)?;
            object.insert(
                "repoPath".into(),
                Value::String(
                    repository_target
                        .resolved_path
                        .to_string_lossy()
                        .to_string(),
                ),
            );
            object.insert("path".into(), Value::String(resolved));
            if name == "git_worktree_remove" {
                authorize_discovered_repository(&target)?;
            }
        }
        "git_worktree_commit" => {
            object.insert("worktreePath".into(), Value::String(resolved));
            authorize_discovered_repository(&target)?;
        }
        "git_repo_state" | "git_is_repo" | "git_snapshot" => {
            if cognia_git::read::repository_boundaries(&resolved).is_ok() {
                authorize_discovered_repository(&target)?;
            }
            object.insert("repoPath".into(), Value::String(resolved));
        }
        _ => {
            authorize_discovered_repository(&target)?;
            object.insert("repoPath".into(), Value::String(resolved));
        }
    }
    Ok((args, Some(target)))
}

fn sanitize_text(value: &str, target: &RemoteGitTarget) -> String {
    value
        .replace(&target.workspace.path, "<workspace>")
        .replace(
            &target.resolved_path.to_string_lossy().to_string(),
            "<workspace>",
        )
}

fn relative_to_workspace(path: &str, target: &RemoteGitTarget) -> Option<String> {
    let root = std::path::Path::new(&target.workspace.path)
        .canonicalize()
        .ok()?;
    let canonical = std::path::Path::new(path).canonicalize().ok()?;
    canonical
        .strip_prefix(root)
        .ok()
        .map(|relative| relative.to_string_lossy().replace('\\', "/"))
}

fn relative_root_dir(repo_state: &mut Value, target: &RemoteGitTarget) {
    if let Some(root_dir) = repo_state.get("rootDir").and_then(Value::as_str) {
        repo_state["rootDir"] = relative_to_workspace(root_dir, target)
            .map(Value::String)
            .unwrap_or(Value::Null);
    }
}

/// A worktree outside the workspace is not this device's to see.
fn relative_worktrees(worktrees: &mut Value, target: &RemoteGitTarget) {
    let entries = worktrees
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let path = entry.get("path")?.as_str()?;
            let relative = relative_to_workspace(path, target)?;
            let mut entry = entry.clone();
            entry["path"] = Value::String(relative);
            Some(entry)
        })
        .collect();
    *worktrees = Value::Array(entries);
}

fn sanitize_remote_result(name: &str, value: Value, target: &RemoteGitTarget) -> Value {
    if matches!(name, "git_clone" | "git_clone_guarded") {
        if let Some(workspace_ref) = &target.workspace_ref {
            return serde_json::to_value(workspace_ref).unwrap_or(Value::Null);
        }
        return json!({
            "workspaceId": target.workspace.workspace_id,
            "relativePath": target.relative_path,
        });
    }
    let mut value = value;
    if name == "git_repo_state" {
        relative_root_dir(&mut value, target);
    } else if name == "git_worktree_list" {
        relative_worktrees(&mut value, target);
    } else if name == "git_snapshot" {
        relative_root_dir(&mut value["repoState"], target);
        relative_worktrees(&mut value["worktrees"], target);
    } else if name == "git_remotes" {
        if let Some(remotes) = value.as_array_mut() {
            for remote in remotes {
                for key in ["fetchUrl", "pushUrl"] {
                    if let Some(url) = remote.get(key).and_then(Value::as_str) {
                        if is_local_remote_url(url) {
                            remote[key] = Value::String("local://redacted".into());
                        }
                    }
                }
            }
        }
    }
    let listed = match name {
        "git_submodules" => value.as_array_mut(),
        "git_identity_report" => value["remotes"].as_array_mut(),
        _ => None,
    };
    for entry in listed.into_iter().flatten() {
        if entry["url"].as_str().is_some_and(is_local_remote_url) {
            entry["url"] = Value::String("local://redacted".into());
        }
    }
    // The same address, in a push target.
    let shown = match name {
        "git_push_target" => Some("/url"),
        "git_push" | "git_push_check" => Some("/target/url"),
        _ => None,
    };
    if let Some(shown) = shown {
        if let Some(url) = value.pointer_mut(shown) {
            if url.as_str().is_some_and(is_local_remote_url) {
                *url = Value::String("local://redacted".into());
            }
        }
    }
    sanitize_value(value, target)
}

fn is_local_remote_url(value: &str) -> bool {
    let bytes = value.as_bytes();
    std::path::Path::new(value).is_absolute()
        || value.starts_with("file:")
        || value.starts_with("\\\\")
        || value.starts_with("//")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
}

fn sanitize_value(value: Value, target: &RemoteGitTarget) -> Value {
    match value {
        Value::String(value) => Value::String(sanitize_text(&value, target)),
        Value::Array(values) => Value::Array(
            values
                .into_iter()
                .map(|value| sanitize_value(value, target))
                .collect(),
        ),
        Value::Object(values) => Value::Object(
            values
                .into_iter()
                .map(|(key, value)| (key, sanitize_value(value, target)))
                .collect(),
        ),
        value => value,
    }
}

pub(super) const COMMANDS: &[&str] = &[
    "git_is_repo",
    "git_repo_state",
    "git_snapshot",
    "git_status",
    "git_diff_stat",
    "git_diff_file",
    "git_diff_commit",
    "git_commit_files",
    "git_log",
    "git_file_history",
    "git_branches",
    "git_remotes",
    "git_stash_list",
    "git_conflicts",
    "git_stage",
    "git_unstage",
    "git_discard",
    "git_discard_all",
    "git_discard_preview",
    "git_recovery_list",
    "git_reflog",
    "git_recovery_restore",
    "git_recovery_drop",
    "git_commit",
    "git_checkout_branch",
    "git_create_branch",
    "git_delete_branch",
    "git_rename_branch",
    "git_fetch",
    "git_pull",
    "git_push",
    "git_push_target",
    "git_sync",
    "git_operation_status",
    "git_operation_cancel",
    "git_stash_push",
    "git_stash_pop",
    "git_stash_apply",
    "git_stash_drop",
    "git_resolve_conflict",
    "git_merge_abort",
    "git_diff_refs_files",
    "git_diff_refs_file",
    "git_diff_staged_all",
    "git_refs",
    "git_blame",
    "git_tags",
    "git_worktree_list",
    "git_rebase_commits",
    "git_worktree_add",
    "git_worktree_remove",
    "git_worktree_commit",
    "git_worktree_prune",
    "git_remote_add",
    "git_remote_remove",
    "git_create_tag",
    "git_delete_tag",
    "git_push_tag",
    "git_reset",
    "git_restore",
    "git_rebase",
    "git_cherry_pick",
    "git_revert",
    "git_sequencer_continue",
    "git_sequencer_abort",
    "git_interactive_rebase",
    "git_init",
    "git_clone",
    "git_clone_guarded",
    "git_identity",
    "git_identity_report",
    "git_signing_test",
    "git_commit_signature",
    "git_push_check",
    "git_submodules",
    "git_submodule_update",
    "git_lfs_status",
    "git_lfs_install",
    "git_lfs_pull",
    "git_set_identity",
    "git_ignore_add",
    "git_merge",
    // Branch stacks (ADR-0151). The Stacks panel, the `action.stack.*`
    // workflow nodes and the Agent Team delivery adapter all reach these
    // through `lib/git/commands.ts`, on a surface whose contract is
    // `companion: "remote"` — so they have to cross the wire like every
    // other git command here.
    "git_default_branch",
    "git_read_blob_at_ref",
    "git_stack_capabilities",
    "git_stack_parents",
    "git_stack_set_parent",
    "git_stack_validate",
    "git_stack_restack",
    "git_stack_history",
    "git_stack_revert",
    "git_stack_push",
    "git_stack_pending",
    "git_stack_cancel",
    "git_workspace_list",
];

pub(super) async fn dispatch(
    name: &str,
    args: Value,
    state: &SharedState,
    host: &dyn crate::rpc_host::RpcHost,
    device_id: &str,
    account_id: Option<&str>,
    scope: Option<&str>,
) -> Result<Value, (StatusCode, Json<RpcError>)> {
    let _ = (state, device_id);
    let workspace_source = GitWorkspaceSource::for_host(host);
    let prepare_source = workspace_source.clone();
    let prepare_name = name.to_string();
    let prepare_account_id = account_id.map(str::to_string);
    let prepare_scope = scope.map(str::to_string);
    let (args, remote_target) = match prepare_workspace_ref_args(host, name, args, scope)? {
        (args, Some(target)) => (args, Some(target)),
        (args, None) => tokio::task::spawn_blocking(move || {
            prepare_remote_args(
                &prepare_source,
                &prepare_name,
                args,
                prepare_account_id.as_deref(),
                prepare_scope.as_deref(),
            )
        })
        .await
        .map_err(|error| RpcError::internal(format!("prepare Git request: {error}")))??,
    };
    let result = match name {
        // ── Source control (ADR-0038) — native git porcelain ────────────────
        // camelCase arg keys mirror `lib/git/commands.ts` (the shared desktop
        // client), so the entire git client works over Companion unchanged.
        "git_is_repo" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_is_repo(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_repo_state" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_repo_state(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_status" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_status(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_snapshot" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_snapshot(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_diff_stat" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_diff_stat(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_diff_file" => {
            let repo_path: String = required(&args, "repoPath")?;
            let path: String = required(&args, "path")?;
            let staged: bool = required(&args, "staged")?;
            let orig_path: Option<String> = optional(&args, "origPath")?;
            let include_full_content: Option<bool> = optional(&args, "includeFullContent")?;
            cognia_git::commands::git_diff_file(
                repo_path,
                path,
                staged,
                orig_path,
                include_full_content,
            )
            .await
            .map_err(git_error_to_rpc)
            .and_then(to_json)
        }
        "git_diff_commit" => {
            let repo_path: String = required(&args, "repoPath")?;
            let sha: String = required(&args, "sha")?;
            let path: String = required(&args, "path")?;
            let orig_path: Option<String> = optional(&args, "origPath")?;
            cognia_git::commands::git_diff_commit(repo_path, sha, path, orig_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_commit_files" => {
            let repo_path: String = required(&args, "repoPath")?;
            let sha: String = required(&args, "sha")?;
            cognia_git::commands::git_commit_files(repo_path, sha)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_log" => {
            let repo_path: String = required(&args, "repoPath")?;
            let max_count: usize = required(&args, "maxCount")?;
            let skip: usize = required(&args, "skip")?;
            let start_ref: Option<String> = optional(&args, "startRef")?;
            cognia_git::commands::git_log(repo_path, max_count, skip, start_ref)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_file_history" => {
            let repo_path: String = required(&args, "repoPath")?;
            let path: String = required(&args, "path")?;
            let max_count: usize = required(&args, "maxCount")?;
            let skip: Option<usize> = optional(&args, "skip")?;
            let start_ref: Option<String> = optional(&args, "startRef")?;
            cognia_git::commands::git_file_history(repo_path, path, max_count, skip, start_ref)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_branches" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_branches(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_remotes" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_remotes(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stash_list" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_stash_list(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_conflicts" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_conflicts(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stage" => {
            let repo_path: String = required(&args, "repoPath")?;
            let paths: Vec<String> = required(&args, "paths")?;
            let hunk_patch: Option<String> = optional(&args, "hunkPatch")?;
            cognia_git::commands::git_stage(repo_path, paths, hunk_patch)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_unstage" => {
            let repo_path: String = required(&args, "repoPath")?;
            let paths: Vec<String> = required(&args, "paths")?;
            let hunk_patch: Option<String> = optional(&args, "hunkPatch")?;
            cognia_git::commands::git_unstage(repo_path, paths, hunk_patch)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_discard" => {
            let repo_path: String = required(&args, "repoPath")?;
            let paths: Vec<String> = required(&args, "paths")?;
            let hunk_patch: Option<String> = optional(&args, "hunkPatch")?;
            let confirmed: Option<cognia_git::stage::DiscardPreview> =
                optional(&args, "confirmed")?;
            cognia_git::commands::git_discard(repo_path, paths, hunk_patch, confirmed)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_discard_preview" => {
            let repo_path: String = required(&args, "repoPath")?;
            let paths: Option<Vec<String>> = optional(&args, "paths")?;
            cognia_git::commands::git_discard_preview(repo_path, paths)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_recovery_list" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_recovery_list(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_reflog" => {
            let repo_path: String = required(&args, "repoPath")?;
            let max: usize = required(&args, "max")?;
            cognia_git::commands::git_reflog(repo_path, max)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_recovery_restore" => {
            let repo_path: String = required(&args, "repoPath")?;
            let id: String = required(&args, "id")?;
            let paths: Option<Vec<String>> = optional(&args, "paths")?;
            cognia_git::commands::git_recovery_restore(repo_path, id, paths)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_recovery_drop" => {
            let repo_path: String = required(&args, "repoPath")?;
            let id: String = required(&args, "id")?;
            cognia_git::commands::git_recovery_drop(repo_path, id)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_discard_all" => {
            let repo_path: String = required(&args, "repoPath")?;
            let include_untracked: bool = required(&args, "includeUntracked")?;
            let disposable: Option<bool> = optional(&args, "disposable")?;
            cognia_git::commands::git_discard_all(repo_path, include_untracked, disposable)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_commit" => {
            let repo_path: String = required(&args, "repoPath")?;
            let message: String = required(&args, "message")?;
            let amend: bool = required(&args, "amend")?;
            let signoff: bool = required(&args, "signoff")?;
            let expected: Option<cognia_git::types::HeadExpectation> = optional(&args, "expected")?;
            let paths: Option<Vec<String>> = optional(&args, "paths")?;
            cognia_git::commands::git_commit(repo_path, message, amend, signoff, expected, paths)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_checkout_branch" => {
            let repo_path: String = required(&args, "repoPath")?;
            let name: String = required(&args, "name")?;
            let detach: Option<bool> = optional(&args, "detach")?;
            cognia_git::commands::git_checkout_branch(repo_path, name, detach)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_create_branch" => {
            let repo_path: String = required(&args, "repoPath")?;
            let name: String = required(&args, "name")?;
            let checkout: bool = required(&args, "checkout")?;
            let from: Option<String> = optional(&args, "from")?;
            cognia_git::commands::git_create_branch(repo_path, name, checkout, from)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_delete_branch" => {
            let repo_path: String = required(&args, "repoPath")?;
            let name: String = required(&args, "name")?;
            let force: bool = required(&args, "force")?;
            let expected_oid: Option<String> = optional(&args, "expectedOid")?;
            cognia_git::commands::git_delete_branch(repo_path, name, force, expected_oid)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_rename_branch" => {
            let repo_path: String = required(&args, "repoPath")?;
            let old: Option<String> = optional(&args, "old")?;
            let new_name: String = required(&args, "newName")?;
            cognia_git::commands::git_rename_branch(repo_path, old, new_name)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_fetch" => {
            let repo_path: String = required(&args, "repoPath")?;
            let remote: Option<String> = optional(&args, "remote")?;
            let prune: bool = optional(&args, "prune")?.unwrap_or(false);
            let refspec: Option<String> = optional(&args, "refspec")?;
            let token: Option<cognia_git::repo::SecretToken> = optional(&args, "token")?;
            if let Some(target) = remote_target.as_ref() {
                let effective = match (refspec.as_ref(), remote.as_deref()) {
                    (Some(_), None) => Some("origin"),
                    (_, other) => other,
                };
                authorize_configured_remotes(&repo_path, effective, target)?;
            }
            let operation_id: Option<String> = optional(&args, "operationId")?;
            cognia_git::commands::git_fetch(repo_path, remote, prune, refspec, token, operation_id)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_pull" => {
            let repo_path: String = required(&args, "repoPath")?;
            let remote: Option<String> = optional(&args, "remote")?;
            let branch: Option<String> = optional(&args, "branch")?;
            let rebase: bool = optional(&args, "rebase")?.unwrap_or(false);
            if let Some(target) = remote_target.as_ref() {
                authorize_configured_remotes(&repo_path, remote.as_deref(), target)?;
            }
            let operation_id: Option<String> = optional(&args, "operationId")?;
            cognia_git::commands::git_pull(repo_path, remote, branch, rebase, operation_id)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_push" => {
            let repo_path: String = required(&args, "repoPath")?;
            let remote: Option<String> = optional(&args, "remote")?;
            let branch: Option<String> = optional(&args, "branch")?;
            let set_upstream: bool = optional(&args, "setUpstream")?.unwrap_or(false);
            let force_with_lease: bool = optional(&args, "forceWithLease")?.unwrap_or(false);
            let expected_remote_oid: Option<String> = optional(&args, "expectedRemoteOid")?;
            let confirmed: Option<cognia_git::remote::GitPushTarget> = optional(&args, "target")?;
            let operation_id: Option<String> = optional(&args, "operationId")?;
            if let Some(target) = remote_target.as_ref() {
                let writes_to = confirmed
                    .as_ref()
                    .map(|confirmed| confirmed.remote.as_str())
                    .or(remote.as_deref());
                authorize_configured_remotes(&repo_path, writes_to, target)?;
            }
            cognia_git::commands::git_push(
                repo_path,
                remote,
                branch,
                set_upstream,
                force_with_lease,
                expected_remote_oid,
                confirmed,
                operation_id,
            )
            .await
            .map_err(git_error_to_rpc)
            .and_then(to_json)
        }
        "git_push_target" => {
            let repo_path: String = required(&args, "repoPath")?;
            let remote: Option<String> = optional(&args, "remote")?;
            let branch: Option<String> = optional(&args, "branch")?;
            let set_upstream: Option<bool> = optional(&args, "setUpstream")?;
            cognia_git::commands::git_push_target(repo_path, remote, branch, set_upstream)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_operation_status" => {
            let repo_path: String = required(&args, "repoPath")?;
            let operation_id: String = required(&args, "operationId")?;
            cognia_git::commands::git_operation_status(repo_path, operation_id)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_operation_cancel" => {
            let repo_path: String = required(&args, "repoPath")?;
            let operation_id: String = required(&args, "operationId")?;
            cognia_git::commands::git_operation_cancel(repo_path, operation_id)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_sync" => {
            let repo_path: String = required(&args, "repoPath")?;
            if let Some(target) = remote_target.as_ref() {
                authorize_configured_remotes(&repo_path, None, target)?;
            }
            let operation_id: Option<String> = optional(&args, "operationId")?;
            cognia_git::commands::git_sync(repo_path, operation_id)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stash_push" => {
            let repo_path: String = required(&args, "repoPath")?;
            let message: Option<String> = optional(&args, "message")?;
            let include_untracked: bool = optional(&args, "includeUntracked")?.unwrap_or(false);
            let keep_index: bool = optional(&args, "keepIndex")?.unwrap_or(false);
            cognia_git::commands::git_stash_push(repo_path, message, include_untracked, keep_index)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_stash_pop" => {
            let repo_path: String = required(&args, "repoPath")?;
            let index: usize = required(&args, "index")?;
            let expected_oid: Option<String> = optional(&args, "expectedOid")?;
            cognia_git::commands::git_stash_pop(repo_path, index, expected_oid)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_stash_apply" => {
            let repo_path: String = required(&args, "repoPath")?;
            let index: usize = required(&args, "index")?;
            let expected_oid: Option<String> = optional(&args, "expectedOid")?;
            cognia_git::commands::git_stash_apply(repo_path, index, expected_oid)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_stash_drop" => {
            let repo_path: String = required(&args, "repoPath")?;
            let index: usize = required(&args, "index")?;
            let expected_oid: Option<String> = optional(&args, "expectedOid")?;
            cognia_git::commands::git_stash_drop(repo_path, index, expected_oid)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_resolve_conflict" => {
            let repo_path: String = required(&args, "repoPath")?;
            let path: String = required(&args, "path")?;
            let merged_content: Option<String> = optional(&args, "mergedContent")?;
            let side: Option<cognia_git::types::ConflictSide> = optional(&args, "side")?;
            let expected_stages: Option<cognia_git::types::ConflictStages> =
                optional(&args, "expectedStages")?;
            cognia_git::commands::git_resolve_conflict(
                repo_path,
                path,
                merged_content,
                side,
                expected_stages,
            )
            .await
            .map(|_| Value::Null)
            .map_err(git_error_to_rpc)
        }
        "git_merge_abort" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_merge_abort(repo_path)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_diff_refs_files" => {
            let repo_path: String = required(&args, "repoPath")?;
            let base: String = required(&args, "base")?;
            let target: String = required(&args, "target")?;
            cognia_git::commands::git_diff_refs_files(repo_path, base, target)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_diff_refs_file" => {
            let repo_path: String = required(&args, "repoPath")?;
            let base: String = required(&args, "base")?;
            let target: String = required(&args, "target")?;
            let path: String = required(&args, "path")?;
            let orig_path: Option<String> = optional(&args, "origPath")?;
            cognia_git::commands::git_diff_refs_file(repo_path, base, target, path, orig_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_diff_staged_all" => {
            let repo_path: String = required(&args, "repoPath")?;
            let max_bytes: Option<usize> = optional(&args, "maxBytes")?;
            cognia_git::commands::git_diff_staged_all(repo_path, max_bytes)
                .await
                .map(Value::String)
                .map_err(git_error_to_rpc)
        }
        "git_refs" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_refs(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_blame" => {
            let repo_path: String = required(&args, "repoPath")?;
            let path: String = required(&args, "path")?;
            let rev: Option<String> = optional(&args, "rev")?;
            cognia_git::commands::git_blame(repo_path, path, rev)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_tags" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_tags(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_worktree_list" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_worktree_list(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_rebase_commits" => {
            let repo_path: String = required(&args, "repoPath")?;
            let base: String = required(&args, "base")?;
            cognia_git::commands::git_rebase_commits(repo_path, base)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_worktree_add" => {
            let repo_path: String = required(&args, "repoPath")?;
            let path: String = required(&args, "path")?;
            let branch: String = required(&args, "branch")?;
            let base_ref: Option<String> = optional(&args, "baseRef")?;
            // Who asked, for the `WorktreeCreate` the Host reports.
            let hook_context: Option<
                cognia_task_workspace_host::host_surface::ManualWorktreeHookContext,
            > = optional(&args, "hookContext")?;
            cognia_task_workspace_host::host_surface::git_worktree_add(
                repo_path,
                path,
                branch,
                base_ref,
                hook_context,
            )
            .await
            .map(|_| Value::Null)
            .map_err(|e| RpcError::internal(e.to_string()))
        }
        "git_worktree_remove" => {
            let repo_path: String = required(&args, "repoPath")?;
            let path: String = required(&args, "path")?;
            let force: bool = required(&args, "force")?;
            let delete_branch: Option<String> = optional(&args, "deleteBranch")?;
            let expected_branch_oid: Option<String> = optional(&args, "expectedBranchOid")?;
            let hook_context: Option<
                cognia_task_workspace_host::host_surface::ManualWorktreeHookContext,
            > = optional(&args, "hookContext")?;
            cognia_task_workspace_host::host_surface::git_worktree_remove(
                repo_path,
                path,
                force,
                delete_branch,
                expected_branch_oid,
                hook_context,
            )
            .await
            .map(|_| Value::Null)
            .map_err(|e| RpcError::internal(e.to_string()))
        }
        "git_worktree_commit" => {
            let worktree_path: String = required(&args, "worktreePath")?;
            let message: String = required(&args, "message")?;
            cognia_git::commands::git_worktree_commit(worktree_path, message)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_worktree_prune" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_worktree_prune(repo_path)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_remote_add" => {
            let repo_path: String = required(&args, "repoPath")?;
            let name: String = required(&args, "name")?;
            let url: String = required(&args, "url")?;
            if let Some(target) = remote_target.as_ref() {
                authorize_remote_url_for_target(&url, std::path::Path::new(&repo_path), target)?;
            }
            cognia_git::commands::git_remote_add(repo_path, name, url)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_remote_remove" => {
            let repo_path: String = required(&args, "repoPath")?;
            let name: String = required(&args, "name")?;
            cognia_git::commands::git_remote_remove(repo_path, name)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_create_tag" => {
            let repo_path: String = required(&args, "repoPath")?;
            let name: String = required(&args, "name")?;
            let message: Option<String> = optional(&args, "message")?;
            let target: Option<String> = optional(&args, "target")?;
            cognia_git::commands::git_create_tag(repo_path, name, message, target)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_delete_tag" => {
            let repo_path: String = required(&args, "repoPath")?;
            let name: String = required(&args, "name")?;
            cognia_git::commands::git_delete_tag(repo_path, name)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_push_tag" => {
            let repo_path: String = required(&args, "repoPath")?;
            let remote: String = required(&args, "remote")?;
            let name: String = required(&args, "name")?;
            if let Some(target) = remote_target.as_ref() {
                authorize_configured_remotes(&repo_path, Some(&remote), target)?;
            }
            cognia_git::commands::git_push_tag(repo_path, remote, name)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_reset" => {
            let repo_path: String = required(&args, "repoPath")?;
            let mode: String = required(&args, "mode")?;
            let target: String = required(&args, "target")?;
            let expected: Option<cognia_git::types::HeadExpectation> = optional(&args, "expected")?;
            cognia_git::commands::git_reset(repo_path, mode, target, expected)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_restore" => {
            let repo_path: String = required(&args, "repoPath")?;
            let paths: Vec<String> = required(&args, "paths")?;
            let staged: bool = required(&args, "staged")?;
            let worktree: Option<bool> = optional(&args, "worktree")?;
            let source: Option<String> = optional(&args, "source")?;
            let hunk_patch: Option<String> = optional(&args, "hunkPatch")?;
            cognia_git::commands::git_restore(
                repo_path, paths, staged, worktree, source, hunk_patch,
            )
            .await
            .map(|_| Value::Null)
            .map_err(git_error_to_rpc)
        }
        "git_rebase" => {
            let repo_path: String = required(&args, "repoPath")?;
            let onto: String = required(&args, "onto")?;
            cognia_git::commands::git_rebase(repo_path, onto)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_cherry_pick" => {
            let repo_path: String = required(&args, "repoPath")?;
            let sha: String = required(&args, "sha")?;
            cognia_git::commands::git_cherry_pick(repo_path, sha)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_revert" => {
            let repo_path: String = required(&args, "repoPath")?;
            let sha: String = required(&args, "sha")?;
            cognia_git::commands::git_revert(repo_path, sha)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_sequencer_continue" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_sequencer_continue(repo_path)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_sequencer_abort" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_sequencer_abort(repo_path)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_interactive_rebase" => {
            let repo_path: String = required(&args, "repoPath")?;
            let base: String = required(&args, "base")?;
            let entries: Vec<cognia_git::types::RebaseTodoEntry> = required(&args, "entries")?;
            let expected: Option<cognia_git::types::HeadExpectation> = optional(&args, "expected")?;
            let expected_base: Option<String> = optional(&args, "expectedBase")?;
            cognia_git::commands::git_interactive_rebase(
                repo_path,
                base,
                entries,
                expected,
                expected_base,
            )
            .await
            .map(|_| Value::Null)
            .map_err(git_error_to_rpc)
        }
        "git_init" => {
            let path: String = required(&args, "path")?;
            cognia_git::commands::git_init(path)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_clone" => {
            let remote_url: String = required(&args, "remoteUrl")?;
            let destination: String = required(&args, "destination")?;
            if let Some(target) = remote_target.as_ref() {
                authorize_remote_url_for_target(
                    &remote_url,
                    std::path::Path::new(&destination),
                    target,
                )?;
            }
            cognia_git::commands::git_clone(remote_url, destination)
                .await
                .map(Value::String)
                .map_err(git_error_to_rpc)
        }
        "git_clone_guarded" => {
            let remote_url: String = required(&args, "remoteUrl")?;
            let destination: String = required(&args, "destination")?;
            let guards: Option<cognia_git::repo::CloneGuards> = optional(&args, "guards")?;
            cognia_git::commands::git_clone_guarded(remote_url, destination, guards)
                .await
                .map(Value::String)
                .map_err(git_error_to_rpc)
        }
        "git_identity" => {
            let repo_path: String = required(&args, "repoPath")?;
            let identity = if remote_target.is_some() {
                cognia_git::repo::identity_local(&repo_path)
            } else {
                cognia_git::repo::identity(&repo_path)
            }
            .map_err(git_error_to_rpc)?;
            serde_json::to_value(identity)
                .map_err(|e| RpcError::internal(format!("serialize git identity: {e}")))
        }
        "git_identity_report" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::signing::identity_report(&repo_path, remote_target.is_some())
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_signing_test" => {
            let repo_path: String = required(&args, "repoPath")?;
            let operation_id: Option<String> = optional(&args, "operationId")?;
            cognia_git::commands::git_signing_test(repo_path, operation_id)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_commit_signature" => {
            let repo_path: String = required(&args, "repoPath")?;
            let sha: String = required(&args, "sha")?;
            cognia_git::commands::git_commit_signature(repo_path, sha)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_push_check" => {
            let repo_path: String = required(&args, "repoPath")?;
            let remote: Option<String> = optional(&args, "remote")?;
            let branch: Option<String> = optional(&args, "branch")?;
            let operation_id: Option<String> = optional(&args, "operationId")?;
            if let Some(target) = remote_target.as_ref() {
                authorize_configured_remotes(&repo_path, remote.as_deref(), target)?;
            }
            cognia_git::commands::git_push_check(repo_path, remote, branch, operation_id)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_submodules" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_submodules(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_submodule_update" => {
            let repo_path: String = required(&args, "repoPath")?;
            let paths: Vec<String> = required(&args, "paths")?;
            let to: cognia_git::submodule::SubmoduleUpdateTo = required(&args, "to")?;
            let sync_url: Option<bool> = optional(&args, "syncUrl")?;
            let operation_id: Option<String> = optional(&args, "operationId")?;
            let options = cognia_git::submodule::SubmoduleUpdate {
                sync_url: sync_url.unwrap_or(false),
                // A url in the repository must not reach the rest of the disk.
                protocols: remote_target
                    .is_some()
                    .then_some(cognia_git::submodule::REMOTE_PROTOCOLS),
            };
            cognia_git::submodule::update(&repo_path, &paths, to, &options, operation_id.as_deref())
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_lfs_status" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_lfs_status(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_lfs_install" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_lfs_install(repo_path)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_lfs_pull" => {
            let repo_path: String = required(&args, "repoPath")?;
            let paths: Option<Vec<String>> = optional(&args, "paths")?;
            let operation_id: Option<String> = optional(&args, "operationId")?;
            if let Some(target) = remote_target.as_ref() {
                authorize_configured_remotes(&repo_path, None, target)?;
            }
            cognia_git::commands::git_lfs_pull(repo_path, paths, operation_id)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_set_identity" => {
            let repo_path: String = required(&args, "repoPath")?;
            let name: String = required(&args, "name")?;
            let email: String = required(&args, "email")?;
            let global: bool = optional(&args, "global")?.unwrap_or(false);
            if remote_target.is_some() && global {
                return Err(RpcError::forbidden(
                    "remote Git identity may only be changed for the selected repository",
                ));
            }
            cognia_git::commands::git_set_identity(repo_path, name, email, global)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_ignore_add" => {
            let repo_path: String = required(&args, "repoPath")?;
            let pattern: String = required(&args, "pattern")?;
            let is_path: Option<bool> = optional(&args, "isPath")?;
            cognia_git::commands::git_ignore_add(repo_path, pattern, is_path)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_merge" => {
            let repo_path: String = required(&args, "repoPath")?;
            let branch: String = required(&args, "branch")?;
            cognia_git::commands::git_merge(repo_path, branch)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        // ── Branch stacks (ADR-0151) ────────────────────────────────────────
        // `repoPath` is rewritten to the resolved workspace path by
        // `prepare_remote_args`'s default branch before we get here, so these
        // read exactly like their desktop counterparts.
        "git_read_blob_at_ref" => {
            let repo_path: String = required(&args, "repoPath")?;
            let git_ref: String = required(&args, "gitRef")?;
            let path: String = required(&args, "path")?;
            let require_text: Option<bool> = optional(&args, "requireText")?;
            cognia_git::commands::git_read_blob_at_ref(repo_path, git_ref, path, require_text)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_default_branch" => {
            let repo_path: String = required(&args, "repoPath")?;
            let remote: Option<String> = optional(&args, "remote")?;
            cognia_git::commands::git_default_branch(repo_path, remote)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stack_capabilities" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_stack_capabilities(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stack_parents" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_stack_parents(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stack_set_parent" => {
            let repo_path: String = required(&args, "repoPath")?;
            let branch: String = required(&args, "branch")?;
            let parent: Option<String> = optional(&args, "parent")?;
            cognia_git::commands::git_stack_set_parent(repo_path, branch, parent)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_stack_validate" => {
            let repo_path: String = required(&args, "repoPath")?;
            let branches: Vec<String> = required(&args, "branches")?;
            cognia_git::commands::git_stack_validate(repo_path, branches)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stack_restack" => {
            let repo_path: String = required(&args, "repoPath")?;
            let onto: String = required(&args, "onto")?;
            let branches: Vec<String> = required(&args, "branches")?;
            cognia_git::commands::git_stack_restack(repo_path, onto, branches)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stack_history" => {
            let repo_path: String = required(&args, "repoPath")?;
            let branch: String = required(&args, "branch")?;
            cognia_git::commands::git_stack_history(repo_path, branch)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stack_revert" => {
            let repo_path: String = required(&args, "repoPath")?;
            let branch: String = required(&args, "branch")?;
            let history_ref: String = required(&args, "historyRef")?;
            cognia_git::commands::git_stack_revert(repo_path, branch, history_ref)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stack_push" => {
            let repo_path: String = required(&args, "repoPath")?;
            let remote: String = required(&args, "remote")?;
            let branches: Vec<String> = required(&args, "branches")?;
            if let Some(target) = remote_target.as_ref() {
                authorize_configured_remotes(&repo_path, Some(&remote), target)?;
            }
            let expected_heads: Option<std::collections::BTreeMap<String, String>> =
                optional(&args, "expectedHeads")?;
            cognia_git::commands::git_stack_push(repo_path, remote, branches, expected_heads)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stack_pending" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_stack_pending(repo_path)
                .await
                .map_err(git_error_to_rpc)
                .and_then(to_json)
        }
        "git_stack_cancel" => {
            let repo_path: String = required(&args, "repoPath")?;
            cognia_git::commands::git_stack_cancel(repo_path)
                .await
                .map(|_| Value::Null)
                .map_err(git_error_to_rpc)
        }
        "git_workspace_list" => {
            let account_id = account_id
                .ok_or_else(|| {
                    RpcError::forbidden("remote Git requires an account-bound device token")
                })?
                .to_string();
            let list_source = workspace_source.clone();
            let workspaces = tokio::task::spawn_blocking(move || {
                list_source
                    .list(&account_id)
                    .into_iter()
                    .map(|workspace| {
                        let target = RemoteGitTarget {
                            relative_path: String::new(),
                            resolved_path: std::path::PathBuf::from(&workspace.path),
                            workspace: workspace.clone(),
                            workspace_ref: None,
                        };
                        let mut state = cognia_git::read::repo_state(&workspace.path);
                        if state.is_repo && authorize_discovered_repository(&target).is_err() {
                            state = cognia_git::types::GitRepoState {
                                is_repo: false,
                                root_dir: None,
                                detached_head: false,
                                operation_in_progress: None,
                            };
                        }
                        if let Some(root_dir) = state.root_dir.as_deref() {
                            state.root_dir = relative_to_workspace(root_dir, &target);
                        }
                        json!({
                            "workspaceId": workspace.workspace_id,
                            "displayName": workspace.display_name,
                            "repositoryState": state,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .await
            .map_err(|error| RpcError::internal(format!("list Git workspaces: {error}")))?;
            Ok(Value::Array(workspaces))
        }
        unknown => Err(RpcError::unknown_command(unknown)),
    };
    match (result, remote_target.as_ref()) {
        (Ok(value), Some(target)) => Ok(sanitize_remote_result(name, value, target)),
        (Err((status, Json(mut error))), Some(target)) => {
            error.message = sanitize_text(&error.message, target);
            error.details = error.details.map(|details| sanitize_value(details, target));
            Err((status, Json(error)))
        }
        (result, None) => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `fs_set_allowed_roots` REPLACES a process-global root list rather than
    /// adding to it, so two tests that register a workspace concurrently
    /// overwrite each other and the loser fails an authorization assertion that
    /// has nothing to do with what it was testing. That is how
    /// `upward_repository_discovery_is_rejected_but_nested_repository_is_allowed`
    /// came to pass alone and fail in the suite.
    ///
    /// Poison is absorbed: a panic in one of these tests should fail that test,
    /// not convert the other two into unrelated poison errors.
    static ALLOWED_ROOTS: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn lock_roots() -> std::sync::MutexGuard<'static, ()> {
        ALLOWED_ROOTS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// An installed in-memory security store that binds local accounts to
    /// tenants the way the Host does, so a request carries a **tenant** while
    /// the desktop registry is keyed by the **account**. Holds the
    /// store's test lock and leaves no store installed when dropped.
    struct Accounts {
        store: std::sync::Arc<cognia_companion::security_store::SecurityStore>,
        _guard: std::sync::MutexGuard<'static, ()>,
    }

    impl Accounts {
        fn new() -> Self {
            let guard = cognia_companion::security_store::test_guard();
            let store = cognia_companion::security_store::SecurityStore::in_memory().unwrap();
            cognia_companion::security_store::install_security_store(Some(store.clone()));
            Self {
                store,
                _guard: guard,
            }
        }

        /// The tenant this Host serves `account` under.
        fn tenant(&self, account: &str) -> String {
            self.store
                .bind_host_account(account, None, 1)
                .unwrap()
                .tenant_id
        }
    }

    impl Drop for Accounts {
        fn drop(&mut self) {
            cognia_companion::security_store::install_security_store(None);
        }
    }

    fn register_workspace(account_id: &str, workspace_id: &str, root: &std::path::Path) {
        cognia_files::files::fs_set_allowed_roots(
            vec![root.to_string_lossy().to_string()],
            Some(account_id.to_string()),
            Some(vec![cognia_files::files::GitWorkspaceRegistration {
                workspace_id: workspace_id.to_string(),
                display_name: "Authorized workspace".to_string(),
                path: root.to_string_lossy().to_string(),
            }]),
        );
    }

    #[test]
    fn workspace_file_commands_take_the_root_the_host_holds_for_a_workspace_id() {
        // ADR-0245 §3: a restricted device names a workspace, never a root,
        // and the Host answers with the root it registered for that id.
        let _roots = lock_roots();
        let accounts = Accounts::new();
        let tenant_a = accounts.tenant("acct-files-a");
        let tenant_b = accounts.tenant("acct-files-b");
        let root = tempfile::TempDir::new().unwrap();
        register_workspace("acct-files-a", "workspace-a", root.path());
        let source = GitWorkspaceSource::DesktopRegistry;
        let resolve = |tenant: Option<&str>, args: Value| {
            super::super::filesystem::workspace_root_for_id(&source, tenant, &args)
                .map_err(|(status, _)| status)
        };

        assert_eq!(
            resolve(Some(&tenant_a), json!({ "workspaceId": "workspace-a" })).unwrap(),
            Some(
                root.path()
                    .canonicalize()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            )
        );
        assert_eq!(
            resolve(Some(&tenant_a), json!({ "root": "/r" })).unwrap(),
            None
        );
        // Another tenant, an unknown id, no tenant, a root beside the id, or
        // the account id itself presented as a tenant never resolve.
        for (tenant, args) in [
            (
                Some(tenant_b.as_str()),
                json!({ "workspaceId": "workspace-a" }),
            ),
            (
                Some(tenant_a.as_str()),
                json!({ "workspaceId": "workspace-b" }),
            ),
            (None, json!({ "workspaceId": "workspace-a" })),
            (
                Some(tenant_a.as_str()),
                json!({ "workspaceId": "workspace-a", "root": "/elsewhere" }),
            ),
            (
                Some("acct-files-a"),
                json!({ "workspaceId": "workspace-a" }),
            ),
        ] {
            assert!(resolve(tenant, args).is_err());
        }
    }

    /// A06: the desktop registry is keyed by the local account, a request by
    /// the device tenant. The Host translates through its own binding, so a
    /// tenant whose account registered the root lists and resolves it — and
    /// before the fix, which looked the tenant up as an account, it listed
    /// nothing at all.
    #[test]
    fn a_tenant_reaches_the_roots_its_bound_account_registered() {
        let _roots = lock_roots();
        let accounts = Accounts::new();
        let tenant = accounts.tenant("acct-a06");
        assert_ne!(
            tenant, "acct-a06",
            "the two id spaces differ on a real Host"
        );
        let root = tempfile::TempDir::new().unwrap();
        register_workspace("acct-a06", "workspace-a06", root.path());
        let source = GitWorkspaceSource::DesktopRegistry;
        let listed: Vec<String> = source
            .list(&tenant)
            .into_iter()
            .map(|workspace| workspace.workspace_id)
            .collect();
        assert_eq!(listed, vec!["workspace-a06".to_string()]);
        assert!(source.resolve(&tenant, "workspace-a06", "").is_ok());
        // An unbound tenant has no account, so no workspaces.
        assert!(source.list("tenant-nobody-bound").is_empty());
        assert!(source
            .resolve("tenant-nobody-bound", "workspace-a06", "")
            .is_err());
    }

    #[test]
    fn a_restricted_device_sees_its_granted_workspaces_by_name_never_by_path() {
        let _roots = lock_roots();
        let accounts = Accounts::new();
        let tenant = accounts.tenant("acct-grants-a");
        let alpha = tempfile::TempDir::new().unwrap();
        let beta = tempfile::TempDir::new().unwrap();
        let registration = |id: &str, name: &str, root: &std::path::Path| {
            cognia_files::files::GitWorkspaceRegistration {
                workspace_id: id.to_string(),
                display_name: name.to_string(),
                path: root.to_string_lossy().to_string(),
            }
        };
        cognia_files::files::fs_set_allowed_roots(
            vec![
                alpha.path().to_string_lossy().to_string(),
                beta.path().to_string_lossy().to_string(),
            ],
            Some("acct-grants-a".to_string()),
            Some(vec![
                registration("workspace-a", "Alpha", alpha.path()),
                registration("workspace-b", "Beta", beta.path()),
            ]),
        );
        let identity = |root: &std::path::Path| {
            Some(cognia_files::files::workspace_root_identity(&root.to_string_lossy()).unwrap())
        };
        let grant =
            |workspace: &str, capability: &str, revoked: Option<i64>, key: Option<String>| {
                cognia_companion::security_store::WorkspaceGrantRecord {
                    id: format!("{workspace}-{capability}"),
                    device_id: "device-a".into(),
                    workspace_id: workspace.into(),
                    capability: capability.into(),
                    created_at: 1,
                    revoked_at: revoked,
                    resource_key: key,
                    expires_at: None,
                }
            };
        let workspaces = super::super::filesystem::granted_workspaces(
            &GitWorkspaceSource::DesktopRegistry,
            &tenant,
            &[
                grant("workspace-b", "files.write", None, identity(beta.path())),
                grant("workspace-b", "files.read", None, identity(beta.path())),
                // History alone opens this workspace without any file grant.
                grant("workspace-a", "sessions.read", None, identity(alpha.path())),
                grant("workspace-a", "files.read", Some(9), identity(alpha.path())),
                // Made on another directory under this id, or before
                // grants were bound to one: not in effect here.
                grant("workspace-a", "files.write", None, identity(beta.path())),
                grant("workspace-a", "files.read", None, None),
                // No longer registered on the Host.
                grant("workspace-gone", "files.read", None, identity(alpha.path())),
                // A temporary grant past its expiry, not yet swept.
                cognia_companion::security_store::WorkspaceGrantRecord {
                    expires_at: Some(1),
                    ..grant("workspace-a", "files.write", None, identity(alpha.path()))
                },
            ],
        );
        let value = serde_json::to_value(&workspaces).unwrap();
        assert_eq!(
            value,
            json!([{
                "workspaceId": "workspace-a",
                "displayName": "Alpha",
                "capabilities": ["sessions.read"],
            }, {
                "workspaceId": "workspace-b",
                "displayName": "Beta",
                "capabilities": ["files.read", "files.write"],
            }])
        );
        assert!(!value.to_string().contains(&*beta.path().to_string_lossy()));
    }

    fn register_restricted(
        store: &cognia_companion::security_store::SecurityStore,
        tenant: &str,
        device: &str,
    ) {
        use cognia_companion::device_grants::InvitationKind;
        let invitation = store
            .create_invitation_with_kind(tenant, "owner-ui", InvitationKind::Restricted, 100, 300)
            .unwrap();
        let challenge = store.issue_challenge(tenant, 100, 120).unwrap();
        store
            .register_owner_device(
                tenant,
                &invitation,
                &challenge.id,
                &challenge.nonce,
                device,
                "Guest",
                "pem",
                &format!("thumb-{device}"),
                101,
            )
            .unwrap();
    }

    /// A07: a workspace grant is made on, and covers, the directory the Host
    /// resolved the id to at that moment. Re-pointing the id at another
    /// directory leaves the grant stale — listed as such and refused at the
    /// file command — until the owner grants again.
    #[test]
    fn a_workspace_grant_follows_the_directory_not_the_id() {
        use cognia_companion::device_grants::WorkspaceCapability;
        let _roots = lock_roots();
        let accounts = Accounts::new();
        let tenant = accounts.tenant("acct-a07");
        register_restricted(&accounts.store, &tenant, "guest-a07");
        let first = tempfile::TempDir::new().unwrap();
        let second = tempfile::TempDir::new().unwrap();
        register_workspace("acct-a07", "ws-a07", first.path());
        let source = GitWorkspaceSource::DesktopRegistry;

        // A grant can only name a workspace the Host holds.
        assert!(super::super::host_admin::set_workspace_grant_in(
            &source,
            &tenant,
            "guest-a07",
            "ws-unknown",
            WorkspaceCapability::FilesRead,
            None,
            "owner",
        )
        .is_err());
        super::super::host_admin::set_workspace_grant_in(
            &source,
            &tenant,
            "guest-a07",
            "ws-a07",
            WorkspaceCapability::FilesRead,
            None,
            "owner",
        )
        .unwrap();
        let canonical = |dir: &tempfile::TempDir| {
            dir.path()
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .into_owned()
        };
        let confirm = |root: &str| {
            super::super::filesystem::confirm_grant_binds_root(
                "guest-a07",
                Some(&tenant),
                "fs_read_workspace_file",
                &json!({ "workspaceId": "ws-a07" }),
                root,
            )
            .map_err(|(status, _)| status)
        };
        assert!(confirm(&canonical(&first)).is_ok());
        let states = |store: &cognia_companion::security_store::SecurityStore| {
            super::super::host_admin::workspace_grant_listing_in(
                &source,
                &tenant,
                store
                    .list_workspace_grants(&tenant, Some("guest-a07"))
                    .unwrap(),
            )
            .into_iter()
            .map(|grant| grant["resourceState"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
        };
        assert_eq!(states(&accounts.store), vec!["current"]);

        // The same id now names another directory.
        register_workspace("acct-a07", "ws-a07", second.path());
        assert_eq!(
            confirm(&canonical(&second)).unwrap_err(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(states(&accounts.store), vec!["stale"]);
        // A command the grant does not cover is refused, whatever the root.
        assert!(super::super::filesystem::confirm_grant_binds_root(
            "guest-a07",
            Some(&tenant),
            "fs_write_workspace_file",
            &json!({ "workspaceId": "ws-a07" }),
            &canonical(&first),
        )
        .is_err());

        // Granting again binds it to the directory the id names now.
        super::super::host_admin::set_workspace_grant_in(
            &source,
            &tenant,
            "guest-a07",
            "ws-a07",
            WorkspaceCapability::FilesRead,
            None,
            "owner",
        )
        .unwrap();
        assert!(confirm(&canonical(&second)).is_ok());
        assert_eq!(states(&accounts.store), vec!["current"]);

        // A temporary grant past its expiry reads `expired` before the sweep
        // revokes it (and authorizes nothing meanwhile).
        let mut lapsed = accounts
            .store
            .list_workspace_grants(&tenant, Some("guest-a07"))
            .unwrap();
        lapsed[0].expires_at = Some(1);
        assert_eq!(
            super::super::host_admin::workspace_grant_listing_in(&source, &tenant, lapsed)[0]
                ["resourceState"],
            "expired"
        );

        // Gone from the Host altogether.
        register_workspace("acct-a07", "ws-other", second.path());
        assert_eq!(states(&accounts.store), vec!["missing"]);

        // A device reaching the root through its own Host-level grant is not
        // asked about workspace grants.
        let owner_invitation = accounts
            .store
            .create_owner_invitation(&tenant, "trust-root", 100, 300)
            .unwrap();
        let challenge = accounts.store.issue_challenge(&tenant, 100, 120).unwrap();
        accounts
            .store
            .register_owner_device(
                &tenant,
                &owner_invitation,
                &challenge.id,
                &challenge.nonce,
                "owner-a07",
                "Owner",
                "pem",
                "thumb-owner-a07",
                101,
            )
            .unwrap();
        assert!(super::super::filesystem::confirm_grant_binds_root(
            "owner-a07",
            Some(&tenant),
            "fs_read_workspace_file",
            &json!({ "workspaceId": "ws-a07" }),
            &canonical(&first),
        )
        .is_ok());
    }

    /// A04: the class change answers what changed, ends the device's
    /// workspace grants, and refuses a device that is not restricted with its
    /// own code.
    #[test]
    fn the_class_change_promotes_only_a_restricted_device() {
        let accounts = Accounts::new();
        let tenant = accounts.tenant("acct-promote");
        register_restricted(&accounts.store, &tenant, "guest-promote");
        let change =
            super::super::host_admin::device_promote(&tenant, "guest-promote", "owner-device")
                .unwrap();
        assert_eq!(change.role, "owner");
        assert!(!change.restricted);
        assert!(change
            .capabilities
            .iter()
            .any(|capability| capability == "host.admin"));
        let (status, Json(error)) =
            super::super::host_admin::device_promote(&tenant, "guest-promote", "owner-device")
                .unwrap_err();
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(error.code, "device_not_restricted");
        let (status, _) =
            super::super::host_admin::device_promote(&tenant, "nobody", "owner-device")
                .unwrap_err();
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert!(super::super::host_admin::device_promote(&tenant, " ", "owner-device").is_err());
    }

    #[test]
    fn command_family_is_non_empty_and_unique() {
        assert!(!COMMANDS.is_empty());
        let unique: std::collections::HashSet<_> = COMMANDS.iter().copied().collect();
        assert_eq!(unique.len(), COMMANDS.len());
    }

    #[test]
    fn remote_target_uses_account_scoped_workspace_and_rejects_traversal() {
        let _roots = lock_roots();
        let accounts = Accounts::new();
        let tenant_a = accounts.tenant("acct-source-a");
        let tenant_b = accounts.tenant("acct-source-b");
        let root = tempfile::TempDir::new().unwrap();
        register_workspace("acct-source-a", "workspace-a", root.path());
        let args = json!({ "workspaceId": "workspace-a", "relativePath": "nested" });

        let (prepared, target) = prepare_remote_args(
            &GitWorkspaceSource::DesktopRegistry,
            "git_repo_state",
            args,
            Some(&tenant_a),
            None,
        )
        .unwrap();

        assert_eq!(
            prepared["repoPath"],
            Value::String(root.path().join("nested").to_string_lossy().to_string())
        );
        assert_eq!(target.unwrap().workspace.workspace_id, "workspace-a");
        assert!(prepare_remote_args(
            &GitWorkspaceSource::DesktopRegistry,
            "git_repo_state",
            json!({ "workspaceId": "workspace-a", "relativePath": "../escape" }),
            Some(&tenant_a),
            None,
        )
        .is_err());
        assert!(prepare_remote_args(
            &GitWorkspaceSource::DesktopRegistry,
            "git_repo_state",
            json!({ "workspaceId": "workspace-a" }),
            Some(&tenant_b),
            None,
        )
        .is_err());
    }

    #[tokio::test]
    // Workspace roots are process-global test state and must remain isolated
    // through repository creation and authorization.
    #[allow(clippy::await_holding_lock)]
    async fn upward_repository_discovery_is_rejected_but_nested_repository_is_allowed() {
        let _roots = lock_roots();
        let accounts = Accounts::new();
        let tenant = accounts.tenant("acct-upward");
        let parent = tempfile::TempDir::new().unwrap();
        cognia_git::repo::init(&parent.path().to_string_lossy())
            .await
            .unwrap();
        let granted_child = parent.path().join("granted");
        std::fs::create_dir_all(&granted_child).unwrap();
        register_workspace("acct-upward", "workspace-upward", &granted_child);

        assert!(prepare_remote_args(
            &GitWorkspaceSource::DesktopRegistry,
            "git_status",
            json!({ "workspaceId": "workspace-upward" }),
            Some(&tenant),
            None,
        )
        .is_err());

        let nested = granted_child.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        cognia_git::repo::init(&nested.to_string_lossy())
            .await
            .unwrap();
        assert!(prepare_remote_args(
            &GitWorkspaceSource::DesktopRegistry,
            "git_status",
            json!({ "workspaceId": "workspace-upward", "relativePath": "nested" }),
            Some(&tenant),
            None,
        )
        .is_ok());
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn remote_worktree_requests_keep_the_authorized_repository_path() {
        let _roots = lock_roots();
        let accounts = Accounts::new();
        let tenant = accounts.tenant("acct-worktree");
        let root = tempfile::TempDir::new().unwrap();
        cognia_git::repo::init(&root.path().to_string_lossy())
            .await
            .unwrap();
        let nested = root.path().join("nested-worktree");
        std::fs::create_dir_all(&nested).unwrap();
        cognia_git::repo::init(&nested.to_string_lossy())
            .await
            .unwrap();
        register_workspace("acct-worktree", "workspace-worktree", root.path());

        let (add, _) = prepare_remote_args(
            &GitWorkspaceSource::DesktopRegistry,
            "git_worktree_add",
            json!({
                "workspaceId": "workspace-worktree",
                "relativePath": "",
                "destinationRelativePath": "new-worktree",
                "branch": "feature"
            }),
            Some(&tenant),
            None,
        )
        .unwrap();
        assert_eq!(add["repoPath"], root.path().to_string_lossy().as_ref());
        assert_eq!(
            add["path"],
            root.path().join("new-worktree").to_string_lossy().as_ref()
        );

        let (remove, _) = prepare_remote_args(
            &GitWorkspaceSource::DesktopRegistry,
            "git_worktree_remove",
            json!({
                "workspaceId": "workspace-worktree",
                "relativePath": "",
                "worktreeRelativePath": "nested-worktree",
                "force": false
            }),
            Some(&tenant),
            None,
        )
        .unwrap();
        assert_eq!(remove["repoPath"], root.path().to_string_lossy().as_ref());
        assert_eq!(remove["path"], nested.to_string_lossy().as_ref());
    }

    fn headless_source(root: &std::path::Path) -> GitWorkspaceSource {
        GitWorkspaceSource::HeadlessPolicy(cognia_external_agent::presets::SpawnPolicy::new(
            root.to_path_buf(),
            false,
        ))
    }

    #[test]
    fn headless_workspaces_are_the_directories_under_the_policy_root() {
        let root = tempfile::TempDir::new().unwrap();
        std::fs::create_dir_all(root.path().join("beta")).unwrap();
        std::fs::create_dir_all(root.path().join("alpha")).unwrap();
        std::fs::create_dir_all(root.path().join(".hidden")).unwrap();
        std::fs::write(root.path().join("not-a-dir"), b"x").unwrap();
        let source = headless_source(root.path());

        let listed = source.list("any-account");
        assert_eq!(
            listed
                .iter()
                .map(|workspace| workspace.workspace_id.as_str())
                .collect::<Vec<_>>(),
            vec!["alpha", "beta"]
        );
        let canonical_root = root.path().canonicalize().unwrap();
        assert_eq!(
            std::path::Path::new(&listed[0].path),
            canonical_root.join("alpha")
        );

        // The listing is per host, not per account: the policy root is the
        // single-tenant trust boundary, exactly like `authorize_workspace_root`.
        assert_eq!(source.list("another-account").len(), 2);
    }

    #[test]
    fn headless_workspace_ids_resolve_inside_the_policy_root_and_cannot_climb() {
        let root = tempfile::TempDir::new().unwrap();
        std::fs::create_dir_all(root.path().join("alpha").join("nested")).unwrap();
        let outside = tempfile::TempDir::new().unwrap();
        let source = headless_source(root.path());
        let canonical_root = root.path().canonicalize().unwrap();

        let (workspace, resolved) = source.resolve("acct", "alpha", "nested").unwrap();
        assert_eq!(workspace.workspace_id, "alpha");
        assert_eq!(resolved, canonical_root.join("alpha").join("nested"));

        let (_, resolved_root) = source.resolve("acct", "alpha", "").unwrap();
        assert_eq!(resolved_root, canonical_root.join("alpha"));

        for bad in [
            "",
            ".",
            "..",
            "../alpha",
            "alpha/nested",
            "alpha\\nested",
            ".hidden",
            "missing",
            outside.path().to_str().unwrap(),
        ] {
            assert!(
                source.resolve("acct", bad, "").is_err(),
                "workspace id {bad:?} must be refused"
            );
        }
        assert!(source.resolve("acct", "alpha", "../escape").is_err());
        assert!(source.resolve("acct", "alpha", "/etc").is_err());
    }

    #[test]
    fn headless_prepare_rewrites_the_opaque_target_onto_the_policy_root() {
        let root = tempfile::TempDir::new().unwrap();
        std::fs::create_dir_all(root.path().join("alpha")).unwrap();
        let source = headless_source(root.path());
        let canonical_root = root.path().canonicalize().unwrap();

        let (prepared, target) = prepare_remote_args(
            &source,
            "git_repo_state",
            json!({ "workspaceId": "alpha", "relativePath": "" }),
            Some("acct"),
            None,
        )
        .unwrap();
        assert_eq!(
            prepared["repoPath"],
            Value::String(canonical_root.join("alpha").to_string_lossy().to_string())
        );
        assert_eq!(target.unwrap().workspace.display_name, "alpha");

        // The desktop registry never sees headless ids, and vice versa.
        assert!(prepare_remote_args(
            &GitWorkspaceSource::DesktopRegistry,
            "git_repo_state",
            json!({ "workspaceId": "alpha", "relativePath": "" }),
            Some("acct"),
            None,
        )
        .is_err());
    }

    #[test]
    fn local_remote_url_detection_is_cross_platform() {
        for local in [
            "/srv/repository.git",
            "file:///srv/repository.git",
            r"C:\repository.git",
            "C:/repository.git",
            r"\\server\share\repository.git",
            "//server/share/repository.git",
        ] {
            assert!(is_local_remote_url(local), "expected local URL: {local}");
        }
        assert!(!is_local_remote_url("https://example.com/repository.git"));
        assert!(!is_local_remote_url("git@example.com:team/repository.git"));
    }

    #[test]
    fn remote_results_replace_host_paths_and_local_remote_urls() {
        let root = tempfile::TempDir::new().unwrap();
        let target = RemoteGitTarget {
            workspace: cognia_files::files::RemoteGitWorkspace {
                workspace_id: "workspace-redact".into(),
                display_name: "Redacted".into(),
                path: root.path().to_string_lossy().to_string(),
            },
            relative_path: String::new(),
            resolved_path: root.path().to_path_buf(),
            workspace_ref: None,
        };
        let result = sanitize_remote_result(
            "git_remotes",
            json!([{
                "name": "local",
                "fetchUrl": format!("file://{}", root.path().display()),
                "pushUrl": root.path().join("bare.git").to_string_lossy(),
            }]),
            &target,
        );
        let encoded = serde_json::to_string(&result).unwrap();
        assert!(!encoded.contains(&root.path().to_string_lossy().to_string()));
        assert!(encoded.contains("local://redacted"));

        // The same address wherever else a remote is described.
        let outside = "/srv/elsewhere.git";
        for (name, value) in [
            ("git_submodules", json!([{ "path": "lib", "url": outside }])),
            (
                "git_identity_report",
                json!({ "remotes": [{ "name": "origin", "url": outside }] }),
            ),
            (
                "git_push_check",
                json!({ "target": { "url": outside }, "upToDate": false }),
            ),
        ] {
            let encoded = sanitize_remote_result(name, value, &target).to_string();
            assert!(!encoded.contains(outside), "{name}: {encoded}");
            assert!(encoded.contains("local://redacted"), "{name}: {encoded}");
        }
        let kept = json!([{ "path": "lib", "url": null }]);
        assert_eq!(
            sanitize_remote_result("git_submodules", kept.clone(), &target),
            kept
        );
    }

    #[test]
    fn linked_worktree_with_external_commondir_is_rejected() {
        let external = tempfile::TempDir::new().unwrap();
        let granted = tempfile::TempDir::new().unwrap();
        std::process::Command::new("git")
            .args(["init", "-q", "-b", "main"])
            .current_dir(external.path())
            .status()
            .unwrap();

        let wt_dir = granted.path().join("wt");
        let wt_gitdir = granted.path().join("wt-gitdir");
        std::fs::create_dir_all(&wt_dir).unwrap();
        std::fs::create_dir_all(&wt_gitdir).unwrap();
        let external_git = external.path().join(".git").canonicalize().unwrap();
        std::fs::write(
            wt_dir.join(".git"),
            format!("gitdir: {}\n", wt_gitdir.to_string_lossy()),
        )
        .unwrap();
        std::fs::write(wt_gitdir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(
            wt_gitdir.join("commondir"),
            format!("{}\n", external_git.to_string_lossy()),
        )
        .unwrap();
        std::fs::write(
            wt_gitdir.join("gitdir"),
            format!("{}\n", wt_dir.join(".git").to_string_lossy()),
        )
        .unwrap();

        let target = RemoteGitTarget {
            workspace: cognia_files::files::RemoteGitWorkspace {
                workspace_id: "ws-wt".into(),
                display_name: "WT".into(),
                path: granted.path().to_string_lossy().to_string(),
            },
            relative_path: "wt".into(),
            resolved_path: wt_dir,
            workspace_ref: None,
        };
        let (status, _) = authorize_discovered_repository(&target)
            .expect_err("linked worktree with external common_dir must be forbidden");
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[test]
    fn remote_url_authorization_blocks_external_paths_and_ext_helpers() {
        let granted = tempfile::TempDir::new().unwrap();
        let outside = tempfile::TempDir::new().unwrap();
        let inside_bare = granted.path().join("inside.git");
        std::fs::create_dir_all(&inside_bare).unwrap();
        let target = RemoteGitTarget {
            workspace: cognia_files::files::RemoteGitWorkspace {
                workspace_id: "ws-remote".into(),
                display_name: "Remote".into(),
                path: granted.path().to_string_lossy().to_string(),
            },
            relative_path: String::new(),
            resolved_path: granted.path().to_path_buf(),
            workspace_ref: None,
        };

        assert!(authorize_remote_url_for_target(
            "https://github.com/org/repo.git",
            granted.path(),
            &target
        )
        .is_ok());
        assert!(authorize_remote_url_for_target(
            "git@github.com:org/repo.git",
            granted.path(),
            &target
        )
        .is_ok());
        assert!(authorize_remote_url_for_target(
            inside_bare.to_str().unwrap(),
            granted.path(),
            &target
        )
        .is_ok());

        for bad in [
            outside.path().to_str().unwrap().to_string(),
            format!("file://{}", outside.path().display()),
            "../outside.git".to_string(),
            "ext::sh -c touch /tmp/pwn".to_string(),
        ] {
            let (status, _) = authorize_remote_url_for_target(&bad, granted.path(), &target)
                .expect_err(&format!("expected remote URL {bad} to be forbidden"));
            assert_eq!(status, StatusCode::FORBIDDEN);
        }
    }

    #[test]
    fn git_error_to_rpc_preserves_structured_kind_and_detail() {
        let (status, Json(err)) = git_error_to_rpc(cognia_git::error::GitError::IdentityRequired(
            "who are you".into(),
        ));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err.code, "git:identityRequired");
        assert_eq!(err.message, "who are you");
        let details = err.details.expect("structured gitError details present");
        assert_eq!(details["gitError"]["kind"], "identityRequired");
        assert_eq!(details["gitError"]["detail"], "who are you");
    }
}
