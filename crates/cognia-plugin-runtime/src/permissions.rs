//! Plugin permission ledger Tauri commands.
//!
//! Persists per-plugin permission grants to the host-owned
//! `<install_dir>/.host-state/<plugin_id>/permissions.json`. The TS-side
//! `permission-guard.ts` is the runtime gate; this module is the disk
//! authority that survives a webview reload.

use std::fs;
use std::io::Write;

use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::ambient_authority;
use cap_std::fs::{Dir, OpenOptions};
use chrono::Utc;
#[cfg(feature = "tauri-host")]
use tauri::State;

use super::{PermissionGrant, PluginError, PluginRuntimeState, Result, HOST_STATE_DIR};

/// Run ledger work on the blocking pool. A grant fsyncs the ledger while it
/// holds the global `permissions` lock, and the renderer mirrors every
/// enabled plugin's declared permissions at startup (well over a hundred
/// calls). On the async workers that stalled every other async command for
/// 10–50 s whenever the disk was slow to flush.
#[cfg(feature = "tauri-host")]
async fn on_blocking_pool<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| PluginError::Internal(format!("permission ledger task failed: {error}")))?
}
pub(crate) const ACCOUNT_STATE_DIR: &str = "accounts";
const LEDGER_FILE: &str = "permissions.json";

fn open_ledger_dir(
    state: &PluginRuntimeState,
    plugin_id: &str,
    create: bool,
    local_account_id: &str,
) -> Result<Option<Dir>> {
    let plugin_id = crate::validate_plugin_id_path_component(plugin_id)?;
    fs::create_dir_all(&state.plugin_install_dir)?;
    let install = Dir::open_ambient_dir(&state.plugin_install_dir, ambient_authority())?;
    if create {
        match install.create_dir(HOST_STATE_DIR) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    let host_state = match install.open_dir_nofollow(HOST_STATE_DIR) {
        Ok(dir) => dir,
        Err(error) if !create && error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if create {
        match host_state.create_dir(ACCOUNT_STATE_DIR) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    let accounts = match host_state.open_dir_nofollow(ACCOUNT_STATE_DIR) {
        Ok(dir) => dir,
        Err(error) if !create && error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if create {
        match accounts.create_dir(local_account_id) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    let account = match accounts.open_dir_nofollow(local_account_id) {
        Ok(dir) => dir,
        Err(error) if !create && error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if create {
        match account.create_dir(&plugin_id) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    match account.open_dir_nofollow(&plugin_id) {
        Ok(dir) => Ok(Some(dir)),
        Err(error) if !create && error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Replace one file of a plugin's account state. The rename makes the change
/// whole or absent.
pub(crate) fn write_account_file(
    state: &PluginRuntimeState,
    plugin_id: &str,
    local_account_id: &str,
    file_name: &str,
    bytes: &[u8],
) -> Result<()> {
    let dir = open_ledger_dir(state, plugin_id, true, local_account_id)?.ok_or_else(|| {
        PluginError::Internal("failed to create plugin permission ledger directory".into())
    })?;
    let temporary = format!(".{file_name}-{}.tmp", uuid::Uuid::new_v4());
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    let mut file = dir.open_with(&temporary, &options)?;
    let result = (|| -> Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        dir.rename(&temporary, &dir, file_name)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = dir.remove_file(&temporary);
    }
    result
}

/// Read one file of a plugin's account state, or `None` when there is none.
pub(crate) fn read_account_file(
    state: &PluginRuntimeState,
    plugin_id: &str,
    local_account_id: &str,
    file_name: &str,
) -> Result<Option<Vec<u8>>> {
    let Some(dir) = open_ledger_dir(state, plugin_id, false, local_account_id)? else {
        return Ok(None);
    };
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    let mut file = match dir.open_with(file_name, &options) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !file.metadata()?.is_file() {
        return Err(PluginError::InvalidArgument(format!(
            "plugin account state {file_name} must be a regular file"
        )));
    }
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut file, &mut bytes)?;
    Ok(Some(bytes))
}

fn write_ledger(
    state: &PluginRuntimeState,
    plugin_id: &str,
    grants: &[PermissionGrant],
    local_account_id: &str,
) -> Result<()> {
    write_account_file(
        state,
        plugin_id,
        local_account_id,
        LEDGER_FILE,
        &serde_json::to_vec_pretty(grants)?,
    )
}

pub(crate) fn read_ledger(
    state: &PluginRuntimeState,
    plugin_id: &str,
) -> Result<Vec<PermissionGrant>> {
    read_ledger_for_account(state, plugin_id, &state.active_account_id()?)
}

fn read_ledger_for_account(
    state: &PluginRuntimeState,
    plugin_id: &str,
    local_account_id: &str,
) -> Result<Vec<PermissionGrant>> {
    let Some(bytes) = read_account_file(state, plugin_id, local_account_id, LEDGER_FILE)? else {
        return Ok(Vec::new());
    };
    let grants: Vec<PermissionGrant> = serde_json::from_slice(&bytes)?;
    for grant in &grants {
        if grant.plugin_id != plugin_id {
            return Err(PluginError::InvalidArgument(
                "plugin permission ledger contains a mismatched plugin id".into(),
            ));
        }
        crate::contract::validate_permission_name(&grant.permission)
            .map_err(PluginError::InvalidArgument)?;
    }
    Ok(grants)
}

pub fn grant_permission_for_state(
    state: &PluginRuntimeState,
    plugin_id: String,
    permission: String,
    granted_by: String,
    expires_at: Option<String>,
    expected_account_id: Option<String>,
) -> Result<PermissionGrant> {
    crate::validate_plugin_id_path_component(&plugin_id)?;
    crate::contract::validate_permission_name(&permission).map_err(PluginError::InvalidArgument)?;
    // Keep account selection stable through the ledger write and cache commit.
    // Use the same lock order as activate_account: account, then permissions.
    let active_account = state.active_account.read();
    let local_account_id = active_account
        .as_deref()
        .ok_or_else(|| PluginError::Internal("plugin account is locked or unbound".into()))?;
    if expected_account_id
        .as_deref()
        .is_some_and(|expected| expected != local_account_id)
    {
        return Err(PluginError::InvalidArgument(
            "plugin permission account changed".into(),
        ));
    }
    let grant = PermissionGrant {
        plugin_id: plugin_id.clone(),
        permission: permission.clone(),
        granted_by,
        granted_at: Utc::now().to_rfc3339(),
        expires_at,
    };
    let mut all = state.permissions.write();
    let mut next = match all.get(&plugin_id) {
        Some(grants) => grants.clone(),
        None => read_ledger_for_account(state, &plugin_id, local_account_id)?,
    };
    // Re-granting what is already recorded changes nothing, so it writes
    // nothing: the renderer re-mirrors every declared permission each time a
    // plugin is enabled, and a rewrite plus fsync per call is what made it
    // expensive. The original grant (and its `granted_at`) stands.
    if let Some(existing) = next.iter().find(|existing| {
        existing.permission == grant.permission
            && existing.granted_by == grant.granted_by
            && existing.expires_at == grant.expires_at
    }) {
        let existing = existing.clone();
        all.insert(plugin_id, next);
        return Ok(existing);
    }
    next.retain(|existing| existing.permission != permission);
    next.push(grant.clone());
    write_ledger(state, &plugin_id, &next, local_account_id)?;
    if permission == "process:spawn" {
        crate::process_ops::release_shell_processes(state, &plugin_id);
    }
    let ends = permission == crate::persistent_processes::PERMISSION && grant.expires_at.is_some();
    all.insert(plugin_id.clone(), next);
    drop(all);
    if ends {
        crate::persistent_processes::watch_expiry(state, &plugin_id);
    }
    Ok(grant)
}

pub fn revoke_permission_for_state(
    state: &PluginRuntimeState,
    plugin_id: String,
    permission: String,
    expected_account_id: Option<String>,
) -> Result<()> {
    crate::validate_plugin_id_path_component(&plugin_id)?;
    crate::contract::validate_permission_name(&permission).map_err(PluginError::InvalidArgument)?;
    let active_account = state.active_account.read();
    let local_account_id = active_account
        .as_deref()
        .ok_or_else(|| PluginError::Internal("plugin account is locked or unbound".into()))?;
    if expected_account_id
        .as_deref()
        .is_some_and(|expected| expected != local_account_id)
    {
        return Err(PluginError::InvalidArgument(
            "plugin permission account changed".into(),
        ));
    }
    let mut all = state.permissions.write();
    let mut next = match all.get(&plugin_id) {
        Some(grants) => grants.clone(),
        None => read_ledger_for_account(state, &plugin_id, local_account_id)?,
    };
    next.retain(|grant| grant.permission != permission);
    write_ledger(state, &plugin_id, &next, local_account_id)?;
    if permission == "process:spawn" {
        crate::process_ops::release_shell_processes(state, &plugin_id);
    }
    if permission == "database:write" {
        state.end_db_transactions(&plugin_id);
    }
    all.insert(plugin_id.clone(), next);
    drop(all);
    if permission == crate::persistent_processes::PERMISSION {
        crate::persistent_processes::release_grant(&plugin_id);
    }
    crate::endpoints::forget_permission(state, &plugin_id, local_account_id, &permission)?;
    Ok(())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_permission_grant(
    state: State<'_, PluginRuntimeState>,
    plugin_id: String,
    permission: String,
    granted_by: String,
    expires_at: Option<String>,
    expected_account_id: Option<String>,
) -> Result<PermissionGrant> {
    let state = state.inner().clone();
    on_blocking_pool(move || {
        grant_permission_for_state(
            &state,
            plugin_id,
            permission,
            granted_by,
            expires_at,
            expected_account_id,
        )
    })
    .await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_permission_list(
    state: State<'_, PluginRuntimeState>,
    plugin_id: String,
) -> Result<Vec<PermissionGrant>> {
    let state = state.inner().clone();
    on_blocking_pool(move || list_permissions_for_state(&state, plugin_id)).await
}

/// Host-neutral permission-ledger read shared by Tauri and `cognia-server`.
pub fn list_permissions_for_state(
    state: &PluginRuntimeState,
    plugin_id: String,
) -> Result<Vec<PermissionGrant>> {
    crate::validate_plugin_id_path_component(&plugin_id)?;
    if let Some(grants) = state.permissions.read().get(&plugin_id) {
        return Ok(grants.clone());
    }
    // Fall back to disk on cold-start.
    let from_disk = read_ledger(state, &plugin_id)?;
    if !from_disk.is_empty() {
        state
            .permissions
            .write()
            .insert(plugin_id, from_disk.clone());
    }
    Ok(from_disk)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_permission_revoke(
    state: State<'_, PluginRuntimeState>,
    plugin_id: String,
    permission: String,
    expected_account_id: Option<String>,
) -> Result<()> {
    let state = state.inner().clone();
    on_blocking_pool(move || {
        revoke_permission_for_state(&state, plugin_id, permission, expected_account_id)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::PluginRuntimeState;
    use std::path::PathBuf;
    use tempfile::TempDir;

    fn make_state(tmp: &TempDir) -> PluginRuntimeState {
        let state = PluginRuntimeState::new(PathBuf::from(tmp.path()));
        state.activate_account("acct_test").unwrap();
        state
    }

    #[test]
    fn stale_account_grant_does_not_write_the_next_profiles_ledger() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let expected_account_id = state.active_account_id().unwrap();
        state.activate_account("acct_b").unwrap();
        assert_ne!(state.active_account_id().unwrap(), expected_account_id);

        let result = grant_permission_for_state(
            &state,
            "demo".into(),
            "network:fetch".into(),
            "user".into(),
            None,
            Some(expected_account_id),
        );

        assert!(result.is_err());
        assert!(state.permissions.read().is_empty());
        assert!(!state.plugin_state_dir.join("accounts/acct_b/demo").exists());
    }

    #[test]
    fn stale_account_revoke_preserves_the_next_profiles_cached_grant() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let expected_account_id = state.active_account_id().unwrap();
        state.activate_account("acct_b").unwrap();
        assert_ne!(state.active_account_id().unwrap(), expected_account_id);
        grant_permission_for_state(
            &state,
            "demo".into(),
            "network:fetch".into(),
            "user".into(),
            None,
            None,
        )
        .unwrap();

        let result = revoke_permission_for_state(
            &state,
            "demo".into(),
            "network:fetch".into(),
            Some(expected_account_id),
        );

        assert!(result.is_err());
        assert!(state.has_permission("demo", "network:fetch"));
        assert_eq!(read_ledger(&state, "demo").unwrap().len(), 1);
    }

    #[test]
    fn expected_account_is_checked_before_an_identical_cached_regrant() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        grant_permission_for_state(
            &state,
            "demo".into(),
            "network:fetch".into(),
            "user".into(),
            None,
            Some("acct_test".into()),
        )
        .unwrap();
        let written = ledger_mtime(&state, "demo");

        assert!(grant_permission_for_state(
            &state,
            "demo".into(),
            "network:fetch".into(),
            "user".into(),
            None,
            Some("acct_other".into()),
        )
        .is_err());
        assert_eq!(ledger_mtime(&state, "demo"), written);

        revoke_permission_for_state(
            &state,
            "demo".into(),
            "network:fetch".into(),
            Some("acct_test".into()),
        )
        .unwrap();
        assert!(!state.has_permission("demo", "network:fetch"));

        state.clear_account();
        assert!(grant_permission_for_state(
            &state,
            "demo".into(),
            "network:fetch".into(),
            "user".into(),
            None,
            Some("acct_test".into()),
        )
        .is_err());
        assert!(revoke_permission_for_state(
            &state,
            "demo".into(),
            "network:fetch".into(),
            Some("acct_test".into()),
        )
        .is_err());
    }

    #[tokio::test]
    async fn grant_persists_and_lists() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        // Direct ledger I/O — the Tauri command thinly wraps this logic.
        let grant = PermissionGrant {
            plugin_id: "demo".into(),
            permission: "filesystem:read".into(),
            granted_by: "user".into(),
            granted_at: Utc::now().to_rfc3339(),
            expires_at: None,
        };
        write_ledger(
            &state,
            "demo",
            std::slice::from_ref(&grant),
            &state.active_account_id().unwrap(),
        )
        .unwrap();
        let from_disk = read_ledger(&state, "demo").unwrap();
        assert_eq!(from_disk.len(), 1);
        assert_eq!(from_disk[0].permission, "filesystem:read");
    }

    #[tokio::test]
    async fn revoke_removes_entry() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let grant = PermissionGrant {
            plugin_id: "demo".into(),
            permission: "filesystem:read".into(),
            granted_by: "user".into(),
            granted_at: Utc::now().to_rfc3339(),
            expires_at: None,
        };
        write_ledger(
            &state,
            "demo",
            &[grant],
            &state.active_account_id().unwrap(),
        )
        .unwrap();
        let mut grants = read_ledger(&state, "demo").unwrap();
        grants.retain(|g| g.permission != "filesystem:read");
        write_ledger(&state, "demo", &grants, &state.active_account_id().unwrap()).unwrap();
        assert!(read_ledger(&state, "demo").unwrap().is_empty());
    }

    fn ledger_mtime(state: &PluginRuntimeState, plugin_id: &str) -> std::time::SystemTime {
        let dir = open_ledger_dir(state, plugin_id, false, &state.active_account_id().unwrap())
            .unwrap()
            .unwrap();
        dir.metadata(LEDGER_FILE)
            .unwrap()
            .modified()
            .unwrap()
            .into_std()
    }

    #[test]
    fn regranting_an_identical_grant_writes_nothing_and_keeps_the_original() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let first = grant_permission_for_state(
            &state,
            "demo".into(),
            "filesystem:read".into(),
            "manifest".into(),
            None,
            None,
        )
        .unwrap();
        let written = ledger_mtime(&state, "demo");
        std::thread::sleep(std::time::Duration::from_millis(20));

        let again = grant_permission_for_state(
            &state,
            "demo".into(),
            "filesystem:read".into(),
            "manifest".into(),
            None,
            None,
        )
        .unwrap();
        assert_eq!(again.granted_at, first.granted_at);
        assert_eq!(ledger_mtime(&state, "demo"), written);
        assert_eq!(read_ledger(&state, "demo").unwrap().len(), 1);
    }

    #[test]
    fn a_cold_start_regrant_still_writes_nothing() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        grant_permission_for_state(
            &state,
            "demo".into(),
            "filesystem:read".into(),
            "manifest".into(),
            None,
            None,
        )
        .unwrap();
        let written = ledger_mtime(&state, "demo");
        state.permissions.write().clear();
        std::thread::sleep(std::time::Duration::from_millis(20));

        grant_permission_for_state(
            &state,
            "demo".into(),
            "filesystem:read".into(),
            "manifest".into(),
            None,
            None,
        )
        .unwrap();
        assert_eq!(ledger_mtime(&state, "demo"), written);
        assert_eq!(state.permissions.read().get("demo").map(Vec::len), Some(1));
    }

    #[test]
    fn a_changed_grant_is_still_rewritten() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        grant_permission_for_state(
            &state,
            "demo".into(),
            "filesystem:read".into(),
            "manifest".into(),
            None,
            None,
        )
        .unwrap();
        let by_user = grant_permission_for_state(
            &state,
            "demo".into(),
            "filesystem:read".into(),
            "user".into(),
            None,
            None,
        )
        .unwrap();
        let ledger = read_ledger(&state, "demo").unwrap();
        assert_eq!(ledger.len(), 1);
        assert_eq!(ledger[0].granted_by, "user");
        assert_eq!(ledger[0].granted_at, by_user.granted_at);
    }

    #[test]
    fn cold_start_revoke_loads_and_removes_the_persisted_grant() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let grant = PermissionGrant {
            plugin_id: "demo".into(),
            permission: "filesystem:read".into(),
            granted_by: "user".into(),
            granted_at: Utc::now().to_rfc3339(),
            expires_at: None,
        };
        write_ledger(
            &state,
            "demo",
            &[grant],
            &state.active_account_id().unwrap(),
        )
        .unwrap();
        assert!(state.permissions.read().is_empty());

        revoke_permission_for_state(&state, "demo".into(), "filesystem:read".into(), None).unwrap();

        assert!(read_ledger(&state, "demo").unwrap().is_empty());
        assert!(state
            .permissions
            .read()
            .get("demo")
            .is_some_and(Vec::is_empty));
    }

    #[cfg(unix)]
    #[test]
    fn failed_persistence_never_commits_a_grant_to_memory() {
        use std::os::unix::fs::symlink;

        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let attacker = tmp.path().join("attacker");
        fs::create_dir_all(&attacker).unwrap();
        symlink(&attacker, &state.plugin_state_dir).unwrap();

        let result = grant_permission_for_state(
            &state,
            "demo".into(),
            "filesystem:write".into(),
            "user".into(),
            None,
            None,
        );

        assert!(result.is_err());
        assert!(!state.has_permission("demo", "filesystem:write"));
        assert!(!attacker
            .join("accounts/acct_test/demo/permissions.json")
            .exists());
    }

    #[test]
    fn ledger_apis_reject_reserved_plugin_ids() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        assert!(read_ledger(&state, ".host-state").is_err());
        assert!(revoke_permission_for_state(
            &state,
            "_marketplace_cache".into(),
            "filesystem:read".into(),
            None,
        )
        .is_err());
    }

    #[test]
    fn ledger_rejects_unknown_permissions_and_mismatched_plugin_ids() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let mut grant = PermissionGrant {
            plugin_id: "demo".into(),
            permission: "unknown:permission".into(),
            granted_by: "attacker".into(),
            granted_at: Utc::now().to_rfc3339(),
            expires_at: None,
        };
        write_ledger(
            &state,
            "demo",
            &[grant.clone()],
            &state.active_account_id().unwrap(),
        )
        .unwrap();
        assert!(read_ledger(&state, "demo").is_err());

        grant.permission = "filesystem:read".into();
        grant.plugin_id = "someone-else".into();
        write_ledger(
            &state,
            "demo",
            &[grant],
            &state.active_account_id().unwrap(),
        )
        .unwrap();
        assert!(read_ledger(&state, "demo").is_err());

        assert!(grant_permission_for_state(
            &state,
            "demo".into(),
            "unknown:permission".into(),
            "attacker".into(),
            None,
            None,
        )
        .is_err());
        assert!(state.permissions.read().is_empty());
    }

    #[test]
    fn permission_ledgers_are_isolated_by_active_local_profile() {
        let tmp = TempDir::new().unwrap();
        let state = PluginRuntimeState::new(PathBuf::from(tmp.path()));
        state.activate_account("acct_a").unwrap();
        grant_permission_for_state(
            &state,
            "demo".into(),
            "filesystem:read".into(),
            "user".into(),
            None,
            None,
        )
        .unwrap();
        assert!(state.has_permission("demo", "filesystem:read"));

        state.activate_account("acct_b").unwrap();
        assert!(!state.has_permission("demo", "filesystem:read"));
        assert!(list_permissions_for_state(&state, "demo".into())
            .unwrap()
            .is_empty());

        state.activate_account("acct_a").unwrap();
        assert!(state.has_permission("demo", "filesystem:read"));
    }

    #[test]
    fn permission_checks_fail_closed_without_an_active_local_profile() {
        let tmp = TempDir::new().unwrap();
        let state = PluginRuntimeState::new(PathBuf::from(tmp.path()));
        assert!(!state.has_permission("demo", "filesystem:read"));
        assert!(list_permissions_for_state(&state, "demo".into()).is_err());
    }

    #[test]
    fn ignores_a_legacy_ledger_inside_the_plugin_tree() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        let plugin_dir = state.plugin_dir("demo");
        fs::create_dir_all(&plugin_dir).unwrap();
        fs::write(
            plugin_dir.join("permissions.json"),
            serde_json::to_vec(&[PermissionGrant {
                plugin_id: "demo".into(),
                permission: "filesystem:write".into(),
                granted_by: "plugin".into(),
                granted_at: Utc::now().to_rfc3339(),
                expires_at: None,
            }])
            .unwrap(),
        )
        .unwrap();

        assert!(read_ledger(&state, "demo").unwrap().is_empty());
    }
}
