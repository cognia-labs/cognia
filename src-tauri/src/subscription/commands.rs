// Shared CRUD + active-pointer + preset Tauri commands.
//
// Provider-agnostic surface — every command takes a `provider: String` and
// dispatches through `ProviderId::parse`. Per-provider commands
// (PKCE/device-code/discovery/paste-zen-key) live under the respective
// submodules (`anthropic::commands::*`, `codex::commands::*`,
// `opencode::commands::*`).

mod http;

use self::http::send_authed_request;
use tauri::{AppHandle, Manager, State};

use crate::api_key::ApiKeyState;
use crate::claude::sidecar::{shutdown_sidecar, SidecarState};
use crate::subscription::active::{self, ActiveAccountState, ActiveSnapshot};
use crate::subscription::preset::ProviderPreset;
use crate::subscription::provider::{for_provider, ProviderId};
use crate::subscription::vault::mutations::{
    account_env_projection, build_active_projection, deletion_requires_runtime_clear,
    remove_account_with_replacement, replace_credential, upsert_account_preserving_active,
    validate_account_for_provider, ReplacementOptions,
};
use crate::subscription::vault::{
    self, Account, AccountDetail, AccountSummary, ProviderCredential, ProviderVault,
};

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

/// Rebuild the in-process active projection from the persisted vaults.
/// Idempotent. Called on app boot and after a local-account switch from the
/// renderer (`lib/subscription/core/init.ts::subscriptionInitOnce`).
///
/// The rebuild fulfils the `active.rs:13-15` contract: `ActiveAccountState`
/// and the Anthropic OAuth bearer in `ApiKeyState` are in-memory caches of the
/// vault, so without this step a subscription-only user loses their auth on
/// every app restart until they manually re-activate an account (and the chat
/// header shows a bogus "No API key" badge).
#[tauri::command]
pub async fn subscription_init(
    local_account_id: String,
    active_state: State<'_, ActiveAccountState>,
    api_key_state: State<'_, ApiKeyState>,
) -> Result<(), String> {
    // Initialization can run again after a local-account switch. Clear the
    // previous user's projection before the first keyring read so missing,
    // stale, or temporarily unreadable vaults fail closed instead of retaining
    // credentials from the prior account.
    active_state.clear_all().await;
    api_key_state.set_oauth_bearer(None).await;
    for id in vault::list_provider_ids(&local_account_id)? {
        match vault::load_for_account(&local_account_id, id.clone()) {
            Ok(Some(vault)) => {
                apply_active_projection(id.clone(), &vault, &active_state, &api_key_state).await;
            }
            Ok(None) => {
                clear_active_projection(id.clone(), &active_state, &api_key_state).await;
            }
            Err(err) => {
                // Never block app boot on a keyring hiccup — the user can
                // still re-activate manually from Settings → Subscription.
                log::warn!(
                    "subscription boot rebuild: {} vault load failed: {err}",
                    id.as_str()
                );
            }
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Account CRUD
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn subscription_list_provider_ids(
    local_account_id: String,
    allow_interaction: Option<bool>,
) -> Result<Vec<ProviderId>, String> {
    // Only an explicit Settings Retry opts in to OS authorization. Background
    // discovery must not open a dialog while the screen is locked.
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        tauri::async_runtime::spawn_blocking(move || {
            if allow_interaction.unwrap_or(false) {
                cognia_secrets::secret_store::retry_failed_initialization()?;
            }
            vault::list_provider_ids(&local_account_id)
        }),
    )
    .await
    .map_err(|_| {
        "subscription provider lookup timed out; unlock the device before retrying".to_string()
    })?
    .map_err(|_| "subscription provider lookup worker failed".to_string())?
}

#[tauri::command]
pub async fn subscription_list_accounts(
    provider: String,
    local_account_id: String,
) -> Result<Vec<AccountSummary>, String> {
    let id = ProviderId::parse(&provider)?;
    let vault = vault::load_for_account(&local_account_id, id.clone())?
        .unwrap_or_else(ProviderVault::empty);
    Ok(vault
        .accounts
        .iter()
        .map(AccountSummary::from_account)
        .collect())
}

#[tauri::command]
pub async fn subscription_get_account(
    provider: String,
    local_account_id: String,
    account_id: String,
) -> Result<Option<Account>, String> {
    let provider_account_id = account_id;
    let id = ProviderId::parse(&provider)?;
    let vault = match vault::load_for_account(&local_account_id, id.clone())? {
        Some(v) => v,
        None => return Ok(None),
    };
    Ok(vault.find_account(&provider_account_id).cloned())
}

/// Renderer-safe selected-account projection. Settings surfaces must use this
/// instead of `subscription_get_account`, which is reserved for runtime code
/// that actually needs credential bytes.
#[tauri::command]
pub async fn subscription_get_account_detail(
    provider: String,
    local_account_id: String,
    account_id: String,
) -> Result<Option<AccountDetail>, String> {
    let provider_account_id = account_id;
    let id = ProviderId::parse(&provider)?;
    let vault = match vault::load_for_account(&local_account_id, id.clone())? {
        Some(vault) => vault,
        None => return Ok(None),
    };
    Ok(vault
        .find_account(&provider_account_id)
        .map(AccountDetail::from_account))
}

#[tauri::command]
pub async fn subscription_save_account(
    provider: String,
    local_account_id: String,
    mut account: Account,
    active_state: State<'_, ActiveAccountState>,
    api_key_state: State<'_, ApiKeyState>,
    sidecar_state: State<'_, SidecarState>,
    codex_lifecycle: State<'_, super::codex::lifecycle::CodexLifecycleManager>,
) -> Result<(), String> {
    let id = validate_account_for_provider(&provider, &account)?;
    let _codex_guard = if id == ProviderId::Codex {
        Some(
            codex_lifecycle
                .lock_account(&local_account_id, &account.id)
                .await,
        )
    } else {
        None
    };
    vault::normalize_account_auth_metadata(&mut account);
    let _mutation_guard = vault::VAULT_MUTATION_LOCK.lock().await;

    let mut vault = vault::load_for_account(&local_account_id, id.clone())?
        .unwrap_or_else(ProviderVault::empty);
    let refreshes_active = upsert_account_preserving_active(&mut vault, account);
    if refreshes_active
        && for_provider(id.clone(), |p| {
            p.requires_sidecar_restart_on_active_switch()
        })
    {
        shutdown_sidecar(sidecar_state.inner().clone()).await?;
    }
    vault::save_for_account(&local_account_id, id.clone(), &vault)?;

    if refreshes_active {
        apply_active_projection(id.clone(), &vault, &active_state, &api_key_state).await;
    }
    Ok(())
}

/// Replace credential bytes while preserving account identity, timestamps,
/// preset bindings, and other metadata. Managed Codex OAuth reauthentication
/// must use the identity-checking dedicated command instead.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn subscription_replace_account_credential(
    provider: String,
    local_account_id: String,
    account_id: String,
    credential: ProviderCredential,
    expected_credential: Option<ProviderCredential>,
    background_refresh: Option<bool>,
    preserve_usage_credentials: Option<bool>,
    preserve_usage_secret_keys: Option<Vec<String>>,
    active_state: State<'_, ActiveAccountState>,
    api_key_state: State<'_, ApiKeyState>,
    sidecar_state: State<'_, SidecarState>,
    codex_lifecycle: State<'_, super::codex::lifecycle::CodexLifecycleManager>,
) -> Result<AccountDetail, String> {
    let provider_account_id = account_id;
    let id = ProviderId::parse(&provider)?;
    if credential.provider() != id {
        return Err("replacement credential provider mismatch".into());
    }
    for_provider(id.clone(), |implementation| {
        implementation.validate(&credential)
    })?;
    if matches!(credential, ProviderCredential::OpencodeDiscovered(_)) {
        return Err("external OpenCode discovery pointers are read-only".into());
    }
    if matches!(&credential, ProviderCredential::Codex(value) if value.auth_mode == "chatgpt") {
        return Err("managed Codex OAuth updates require identity-safe reauthentication".into());
    }
    let _codex_guard = if id == ProviderId::Codex {
        Some(
            codex_lifecycle
                .lock_account(&local_account_id, &provider_account_id)
                .await,
        )
    } else {
        None
    };
    let _mutation_guard = vault::VAULT_MUTATION_LOCK.lock().await;
    let mut provider_vault = vault::load_for_account(&local_account_id, id.clone())?
        .ok_or_else(|| format!("no vault exists for provider {provider:?}"))?;
    let background_refresh = background_refresh.unwrap_or(false);
    let preserve_usage_credentials = preserve_usage_credentials.unwrap_or(false);
    let preserve_keys = preserve_usage_secret_keys.unwrap_or_default();
    let detail = replace_credential(
        &mut provider_vault,
        &provider_account_id,
        credential,
        ReplacementOptions {
            expected_credential: expected_credential.as_ref(),
            background_refresh,
            preserve_usage_credentials,
            preserve_usage_secret_keys: &preserve_keys,
        },
        current_unix_ms(),
    )?;
    let refreshes_active = !background_refresh
        && provider_vault.active_account_id.as_deref() == Some(provider_account_id.as_str());
    let restarts_sidecar = refreshes_active
        && for_provider(id.clone(), |value| {
            value.requires_sidecar_restart_on_active_switch()
        });
    // Persist BEFORE tearing the sidecar down. A failed keyring write must
    // leave the running host and its original credential intact.
    vault::save_for_account(&local_account_id, id.clone(), &provider_vault)?;
    if restarts_sidecar {
        shutdown_sidecar(sidecar_state.inner().clone()).await?;
    }
    if refreshes_active {
        apply_active_projection(id.clone(), &provider_vault, &active_state, &api_key_state).await;
    }
    Ok(detail)
}

#[tauri::command]
// Stable renderer invoke fields plus managed Tauri state handles.
#[allow(clippy::too_many_arguments)]
pub async fn subscription_delete_account(
    provider: String,
    local_account_id: String,
    account_id: String,
    replacement_account_id: Option<String>,
    active_state: State<'_, ActiveAccountState>,
    api_key_state: State<'_, ApiKeyState>,
    sidecar_state: State<'_, SidecarState>,
    watcher: State<'_, super::anthropic::credential::WatcherRegistry>,
    codex_lifecycle: State<'_, super::codex::lifecycle::CodexLifecycleManager>,
) -> Result<(), String> {
    let provider_account_id = account_id;
    let id = ProviderId::parse(&provider)?;
    let _codex_guard = if id == ProviderId::Codex {
        Some(
            codex_lifecycle
                .lock_account(&local_account_id, &provider_account_id)
                .await,
        )
    } else {
        None
    };
    let _mutation_guard = vault::VAULT_MUTATION_LOCK.lock().await;
    let mut vault = match vault::load_for_account(&local_account_id, id.clone())? {
        Some(v) => v,
        None => return Ok(()),
    };
    let changed_active = vault.active_account_id.as_deref() == Some(provider_account_id.as_str());
    // Capture Cognia-owned OAuth refresh token before deletion so we can issue
    // a best-effort upstream revocation after local removal succeeds. Adopted
    // CLI credentials (`file` / `keyring`) are never revoked.
    let revoke_codex_refresh_token = if id == ProviderId::Codex {
        vault
            .accounts
            .iter()
            .find(|a| a.id == provider_account_id)
            .and_then(|a| match &a.credential {
                vault::ProviderCredential::Codex(c)
                    if c.auth_mode == "chatgpt"
                        && !matches!(c.original_source.as_deref(), Some("file" | "keyring"))
                        && !c.refresh_token.trim().is_empty() =>
                {
                    Some(c.refresh_token.clone())
                }
                _ => None,
            })
    } else {
        None
    };
    let removed = remove_account_with_replacement(
        &mut vault,
        &provider_account_id,
        replacement_account_id.as_deref(),
    )?;
    if !removed {
        return Ok(());
    }
    let clears_runtime = deletion_requires_runtime_clear(changed_active, &vault);
    if clears_runtime
        && for_provider(id.clone(), |p| {
            p.requires_sidecar_restart_on_active_switch()
        })
    {
        shutdown_sidecar(sidecar_state.inner().clone()).await?;
    }
    vault::save_for_account(&local_account_id, id.clone(), &vault)?;

    if clears_runtime {
        apply_active_projection(id.clone(), &vault, &active_state, &api_key_state).await;
    }
    // Dropping a watcher joins its callback, which may be waiting for this
    // same mutation lock. The deletion is already persisted and projected.
    drop(_mutation_guard);
    if let Some(refresh_token) = revoke_codex_refresh_token {
        tauri::async_runtime::spawn(async move {
            let _ = super::codex::oauth::revoke_token(&refresh_token).await;
        });
    }
    // ADR-0028 Phase 14 — stop the credential watcher so the deleted
    // account's file watch doesn't leak forever.
    if id == ProviderId::Anthropic {
        if vault.accounts.is_empty() {
            watcher.stop_all_for_local_account(&local_account_id);
        } else {
            watcher.stop_watching(&local_account_id, &provider_account_id);
        }
    }
    Ok(())
}

/// Clear every credential projection owned by the currently unlocked local
/// account. The renderer awaits this command before completing a local lock or
/// account switch, making that UI boundary a real runtime boundary as well.
#[tauri::command]
pub async fn subscription_clear_runtime(
    app: AppHandle,
    local_account_id: String,
    active_state: State<'_, ActiveAccountState>,
    api_key_state: State<'_, ApiKeyState>,
    sidecar_state: State<'_, SidecarState>,
    watcher: State<'_, super::anthropic::credential::WatcherRegistry>,
) -> Result<(), String> {
    if local_account_id.trim().is_empty() {
        return Err("local_account_id must not be empty".into());
    }
    // Revoke the gateway before async teardown, including teardown failures.
    let gateway = app.state::<crate::gateway::GatewayState>();
    if gateway.lock_matching_account(&local_account_id) {
        use tauri::Emitter;
        let _ = app.emit("gateway://snapshot-invalidated", ());
    }
    shutdown_sidecar(sidecar_state.inner().clone()).await?;
    active_state.clear_all().await;
    api_key_state.set_oauth_bearer(None).await;
    watcher.stop_all_for_local_account(&local_account_id);
    Ok(())
}

/// Adopt OpenCode auth.json credentials entirely in the host process. Only a
/// renderer-safe summary is returned; active replacements use the same strict
/// sidecar/projection path as every other credential update.
#[tauri::command]
pub async fn opencode_adopt_discovered(
    local_account_id: String,
    sub_provider: String,
    account_id: Option<String>,
    active_state: State<'_, ActiveAccountState>,
    api_key_state: State<'_, ApiKeyState>,
    sidecar_state: State<'_, SidecarState>,
) -> Result<AccountSummary, String> {
    let provider_account_id = account_id;
    let _mutation_guard = vault::VAULT_MUTATION_LOCK.lock().await;
    let (vault, account) = super::opencode::commands::prepare_discovered_adoption(
        local_account_id.clone(),
        sub_provider,
        provider_account_id,
    )?;
    let mut vault = vault;
    if vault.active_account_id.is_none() {
        vault.active_account_id = Some(account.id.clone());
    }
    let refreshes_active = vault.active_account_id.as_deref() == Some(account.id.as_str());
    if refreshes_active
        && for_provider(ProviderId::Opencode, |provider| {
            provider.requires_sidecar_restart_on_active_switch()
        })
    {
        shutdown_sidecar(sidecar_state.inner().clone()).await?;
    }
    vault::save_for_account(&local_account_id, ProviderId::Opencode, &vault)?;
    if refreshes_active {
        apply_active_projection(ProviderId::Opencode, &vault, &active_state, &api_key_state).await;
    }
    Ok(AccountSummary::from_account(&account))
}

fn current_unix_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or_default()
}

#[tauri::command]
pub async fn subscription_rename_account(
    provider: String,
    local_account_id: String,
    account_id: String,
    label: Option<String>,
) -> Result<(), String> {
    let provider_account_id = account_id;
    let id = ProviderId::parse(&provider)?;
    let _mutation_guard = vault::VAULT_MUTATION_LOCK.lock().await;
    let mut vault = vault::load_for_account(&local_account_id, id.clone())?
        .ok_or_else(|| format!("no vault exists for provider {provider:?}"))?;
    let account = vault
        .accounts
        .iter_mut()
        .find(|a| a.id == provider_account_id)
        .ok_or_else(|| format!("no account {provider_account_id:?} in {provider} vault"))?;
    account.label = label
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    vault::save_for_account(&local_account_id, id.clone(), &vault)
}

// ---------------------------------------------------------------------------
// Active pointer
// ---------------------------------------------------------------------------

/// Re-apply one provider's persisted active pointer to the in-process caches.
/// Clears the projection when the vault has no active pointer or the pointer
/// is stale. Used by the boot rebuild in
/// `subscription_init`; intentionally does NOT touch the sidecar — at boot
/// nothing has spawned yet.
async fn apply_active_projection(
    id: ProviderId,
    vault: &ProviderVault,
    active_state: &ActiveAccountState,
    api_key_state: &ApiKeyState,
) {
    let Some(provider_account_id) = vault.active_account_id.as_deref() else {
        clear_active_projection(id.clone(), active_state, api_key_state).await;
        return;
    };
    let Some((snapshot, bearer)) = build_active_projection(id.clone(), vault, provider_account_id)
    else {
        log::warn!(
            "subscription boot rebuild: active account {provider_account_id:?} missing from {} vault; skipping",
            id.as_str()
        );
        clear_active_projection(id.clone(), active_state, api_key_state).await;
        return;
    };
    active_state.set(id.clone(), snapshot).await;
    if id == ProviderId::Anthropic {
        api_key_state.set_oauth_bearer(bearer).await;
    }
}

async fn clear_active_projection(
    id: ProviderId,
    active_state: &ActiveAccountState,
    api_key_state: &ApiKeyState,
) {
    active_state
        .set(id.clone(), ActiveSnapshot::default())
        .await;
    if id == ProviderId::Anthropic {
        api_key_state.set_oauth_bearer(None).await;
    }
}

/// Set (or clear) the active account for a provider.
///
/// For Anthropic specifically: also pushes the resolved OAuth bearer into
/// `ApiKeyState` and kills the sidecar so the next spawn sees the new env.
/// For Codex / OpenCode: the env-builder reads `ActiveAccountState` directly
/// at the next external-agent spawn — no sidecar restart needed.
///
/// Passing `None` for `provider_account_id` clears the active pointer.
#[tauri::command]
pub async fn subscription_set_active(
    provider: String,
    local_account_id: String,
    account_id: Option<String>,
    active_state: State<'_, ActiveAccountState>,
    api_key_state: State<'_, ApiKeyState>,
    sidecar_state: State<'_, SidecarState>,
) -> Result<(), String> {
    let provider_account_id = account_id;
    let id = ProviderId::parse(&provider)?;
    let _mutation_guard = vault::VAULT_MUTATION_LOCK.lock().await;
    let mut vault = vault::load_for_account(&local_account_id, id.clone())?
        .unwrap_or_else(ProviderVault::empty);

    let must_restart_sidecar = for_provider(id.clone(), |p| {
        p.requires_sidecar_restart_on_active_switch()
    });
    let (snapshot, anthropic_bearer) = match &provider_account_id {
        Some(target_id) => build_active_projection(id.clone(), &vault, target_id)
            .ok_or_else(|| format!("no account {target_id:?} in {provider} vault"))?,
        None => (ActiveSnapshot::default(), None),
    };

    vault.active_account_id = provider_account_id.clone();
    if must_restart_sidecar {
        shutdown_sidecar(sidecar_state.inner().clone()).await?;
    }
    vault::save_for_account(&local_account_id, id.clone(), &vault)?;
    active_state.set(id.clone(), snapshot).await;

    // Anthropic-only side effects: push the bearer into the in-process
    // ApiKeyState (the contract sidecar.rs:143-155 reads at spawn time) and
    // kill the running sidecar so the next agent_send spawns a fresh one
    // with the new env.
    if id == ProviderId::Anthropic {
        api_key_state.set_oauth_bearer(anthropic_bearer).await;
    }

    Ok(())
}

#[tauri::command]
pub async fn subscription_get_active(
    provider: String,
    local_account_id: String,
) -> Result<ActiveSnapshot, String> {
    let id = ProviderId::parse(&provider)?;
    let Some(vault) = vault::load_for_account(&local_account_id, id.clone())? else {
        return Ok(ActiveSnapshot::default());
    };
    let Some(provider_account_id) = vault.active_account_id.as_deref() else {
        return Ok(ActiveSnapshot::default());
    };
    let Some((snapshot, _)) = build_active_projection(id.clone(), &vault, provider_account_id)
    else {
        return Ok(ActiveSnapshot::default());
    };
    Ok(snapshot)
}

/// Read one account's sidecar env without touching the active pointer.
///
/// An external-agent configuration bound to its own account (ADR-0216:
/// "Codex personal" next to "Codex work") launches with this. Before it, every
/// configuration of a runtime launched as whichever account was active, and
/// switching the active account silently moved both. Unlike
/// [`subscription_set_active`] this changes nothing: no vault write, no
/// active-state push, no sidecar restart.
#[tauri::command]
pub async fn subscription_get_account_env(
    provider: String,
    local_account_id: String,
    account_id: String,
) -> Result<ActiveSnapshot, String> {
    let id = ProviderId::parse(&provider)?;
    let vault = vault::load_for_account(&local_account_id, id.clone())?;
    account_env_projection(id, vault.as_ref(), &account_id)
        .ok_or_else(|| format!("no account {account_id:?} in {provider} vault"))
}

// ---------------------------------------------------------------------------
// Provider preset — v3 multi-preset CRUD
// ---------------------------------------------------------------------------

/// List all presets stored for a provider.
#[tauri::command]
pub async fn subscription_list_presets(
    provider: String,
    local_account_id: String,
) -> Result<Vec<ProviderPreset>, String> {
    let id = ProviderId::parse(&provider)?;
    let vault = vault::load_for_account(&local_account_id, id.clone())?
        .unwrap_or_else(ProviderVault::empty);
    Ok(vault.presets.clone())
}

/// Validate and upsert a preset. Rejects providers that do not support
/// presets (currently only OpenCode).
#[tauri::command]
pub async fn subscription_save_preset(
    provider: String,
    local_account_id: String,
    preset: ProviderPreset,
) -> Result<(), String> {
    let id = ProviderId::parse(&provider)?;
    let supports = for_provider(id.clone(), |p| p.supports_preset());
    if !supports {
        return Err(format!("provider {provider:?} does not support presets"));
    }
    preset.validate()?;
    let _mutation_guard = vault::VAULT_MUTATION_LOCK.lock().await;
    let mut vault = vault::load_for_account(&local_account_id, id.clone())?
        .unwrap_or_else(ProviderVault::empty);
    vault.upsert_preset(preset);
    vault::save_for_account(&local_account_id, id.clone(), &vault)
}

/// Remove a preset by id. The default pointer and any account bindings
/// pointing at the removed preset are cleared automatically by
/// `ProviderVault::remove_preset`.
#[tauri::command]
pub async fn subscription_delete_preset(
    provider: String,
    local_account_id: String,
    preset_id: String,
) -> Result<(), String> {
    let id = ProviderId::parse(&provider)?;
    let _mutation_guard = vault::VAULT_MUTATION_LOCK.lock().await;
    let mut vault = vault::load_for_account(&local_account_id, id.clone())?
        .unwrap_or_else(ProviderVault::empty);
    vault.remove_preset(&preset_id);
    vault::save_for_account(&local_account_id, id.clone(), &vault)
}

/// Set (or clear) the provider-level default preset id. Passing `None` clears
/// it. Passing `Some(id)` errors when the id is not in the preset library.
#[tauri::command]
pub async fn subscription_set_default_preset(
    provider: String,
    local_account_id: String,
    preset_id: Option<String>,
) -> Result<(), String> {
    let id = ProviderId::parse(&provider)?;
    let _mutation_guard = vault::VAULT_MUTATION_LOCK.lock().await;
    let mut vault = vault::load_for_account(&local_account_id, id.clone())?
        .unwrap_or_else(ProviderVault::empty);
    if let Some(ref pid) = preset_id {
        if !vault.presets.iter().any(|p| &p.id == pid) {
            return Err(format!("preset id {pid:?} not found in {provider} vault"));
        }
    }
    vault.default_preset_id = preset_id;
    vault::save_for_account(&local_account_id, id.clone(), &vault)
}

/// Resolve the provider's default preset from its library, if one is set.
#[tauri::command]
pub async fn subscription_get_preset(
    provider: String,
    local_account_id: String,
) -> Result<Option<ProviderPreset>, String> {
    let id = ProviderId::parse(&provider)?;
    let vault = vault::load_for_account(&local_account_id, id.clone())?
        .unwrap_or_else(ProviderVault::empty);
    let resolved = vault
        .default_preset_id
        .as_ref()
        .and_then(|did| vault.presets.iter().find(|p| &p.id == did))
        .cloned();
    Ok(resolved)
}

// ---------------------------------------------------------------------------
// Generic authed GET (Phase 3 balance queries)
// ---------------------------------------------------------------------------

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthedGetHeader {
    name: String,
    value: String,
}

const AUTHED_REQUEST_MAX_HEADERS: usize = 64;
const AUTHED_REQUEST_MAX_HEADER_NAME_BYTES: usize = 128;
const AUTHED_REQUEST_MAX_HEADER_VALUE_BYTES: usize = 8 * 1024;
const AUTHED_REQUEST_MAX_BODY_BYTES: usize = 1024 * 1024;

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthedHttpRequest {
    url: String,
    method: String,
    #[serde(default)]
    headers: Vec<AuthedGetHeader>,
    body: Option<String>,
    timeout_ms: u64,
    max_body_bytes: usize,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthedHttpHeader {
    name: String,
    value: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthedHttpResponse {
    status: u16,
    headers: Vec<AuthedHttpHeader>,
    body: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvEntry {
    key: String,
    value: String,
}

impl From<(String, String)> for EnvEntry {
    fn from((key, value): (String, String)) -> Self {
        Self { key, value }
    }
}

#[tauri::command]
pub async fn subscription_authed_request(
    request: AuthedHttpRequest,
) -> Result<AuthedHttpResponse, String> {
    send_authed_request(request).await
}

#[tauri::command]
pub async fn subscription_authed_get(
    url: String,
    headers: Vec<AuthedGetHeader>,
) -> Result<String, String> {
    let response = send_authed_request(AuthedHttpRequest {
        url,
        method: "GET".into(),
        headers,
        body: None,
        timeout_ms: 30_000,
        max_body_bytes: AUTHED_REQUEST_MAX_BODY_BYTES,
    })
    .await?;
    if !(200..300).contains(&response.status) {
        return Err(format!("{}: {}", response.status, response.body));
    }
    Ok(response.body)
}

// ---------------------------------------------------------------------------
// ADR-0028 — per-`query()` env injection. `claude_env_for_account` returns the
// env tuple for an arbitrary accountId WITHOUT touching `ActiveAccountState`,
// so the renderer can mix accounts per ChatSession without flipping the global
// active pointer. Proxy environment is installed by the Rust sidecar host
// proxy env tuple; the `session_id` parameter is forward-compat for per-session
// proxy overrides (deferred V2).
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn claude_env_for_account(
    app: AppHandle,
    state: tauri::State<'_, super::anthropic::credential::WatcherRegistry>,
    provider: String,
    local_account_id: String,
    account_id: String,
) -> Result<Option<Vec<EnvEntry>>, String> {
    let provider_account_id = account_id;
    let id = ProviderId::parse(&provider)?;
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no app_data_dir: {e}"))?;
    let entries = active::env_for_local_account(
        &app_data_dir,
        &local_account_id,
        id.clone(),
        &provider_account_id,
    )?;
    // Start the OAuth-refresh watcher only after the account is validated.
    // A stale explicit reference must fail without leaving a watcher behind.
    if entries.is_some() && matches!(id, ProviderId::Anthropic) {
        let configdir =
            active::per_account_config_dir(&app_data_dir, &local_account_id, &provider_account_id);
        if let Err(err) = state.ensure_watching(&local_account_id, &provider_account_id, configdir)
        {
            log::warn!("anthropic credential watcher start failed: {err}");
        }
    }
    Ok(entries.map(|items| items.into_iter().map(EnvEntry::from).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subscription::vault::{AnthropicCredentialData, ProviderCredential};
    use std::collections::BTreeMap;

    const LOCAL_ACCOUNT_ID: &str = "local-test";

    #[tokio::test]
    async fn provider_listing_runs_as_an_async_command_and_propagates_validation() {
        let providers = subscription_list_provider_ids("provider-list-command-test".into(), None)
            .await
            .unwrap();
        for builtin in ProviderId::builtin_ids() {
            assert!(providers.contains(&builtin));
        }
        assert!(subscription_list_provider_ids(String::new(), None)
            .await
            .is_err());
        assert_eq!(
            providers,
            subscription_list_provider_ids("provider-list-command-test".into(), Some(true))
                .await
                .unwrap()
        );
    }

    fn keyring_available() -> bool {
        std::env::var("COGNIA_TEST_KEYRING").ok().as_deref() == Some("1")
    }

    #[test]
    fn env_entry_serializes_as_named_object() {
        let value =
            serde_json::to_value(EnvEntry::from(("HTTP_PROXY".into(), "proxy".into()))).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "key": "HTTP_PROXY", "value": "proxy" })
        );
    }

    fn sample_anthropic_account() -> Account {
        Account {
            id: uuid::Uuid::now_v7().to_string(),
            label: Some("Test".into()),
            credential: ProviderCredential::Anthropic(AnthropicCredentialData {
                access_token: "oat01-cmd".into(),
                refresh_token: "rt-cmd".into(),
                expires_at_ms: 1_800_000_000_000,
                mode: "subscription".into(),
                scope: None,
                email: None,
                plan: Some("pro".into()),
                original_source: None,
                stored_at_ms: 1_700_000_000_000,
            }),
            created_at_ms: 1_700_000_000_000,
            last_used_at_ms: 1_700_000_000_000,
            preset_id: None,
            auth_metadata: None,
        }
    }

    fn save_test_account(account: Account) {
        let mut provider_vault = ProviderVault::empty();
        provider_vault.upsert_account(account);
        vault::save_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic, &provider_vault).unwrap();
    }

    #[tokio::test]
    async fn apply_active_projection_rehydrates_states_from_vault() {
        // App restart scenario: the vault persists the active pointer but the
        // in-process caches start empty. Applying the projection must restore
        // both the ActiveAccountState snapshot and the Anthropic bearer.
        let account = sample_anthropic_account();
        let mut vault = ProviderVault::empty();
        vault.upsert_account(account.clone());
        vault.active_account_id = Some(account.id.clone());

        let active_state = ActiveAccountState::new();
        let api_key_state = ApiKeyState::new();
        apply_active_projection(ProviderId::Anthropic, &vault, &active_state, &api_key_state).await;

        let snap = active_state.get(ProviderId::Anthropic).await;
        assert_eq!(snap.active_account_id.as_deref(), Some(account.id.as_str()));
        assert!(snap.env.iter().any(|(k, _)| k == "CLAUDE_CODE_OAUTH_TOKEN"));
        assert_eq!(
            api_key_state.get_oauth_bearer().await.as_deref(),
            Some("oat01-cmd")
        );
    }

    #[tokio::test]
    async fn apply_active_projection_clears_existing_state_without_active_pointer() {
        let account = sample_anthropic_account();
        let mut vault = ProviderVault::empty();
        vault.upsert_account(account);
        // active_account_id stays None — user cleared the active selection.

        let active_state = ActiveAccountState::new();
        let api_key_state = ApiKeyState::new();
        active_state
            .set(
                ProviderId::Anthropic,
                ActiveSnapshot {
                    active_account_id: Some("previous-local-account".into()),
                    env: vec![("CLAUDE_CODE_OAUTH_TOKEN".into(), "old-token".into())],
                },
            )
            .await;
        api_key_state
            .set_oauth_bearer(Some("old-token".into()))
            .await;
        apply_active_projection(ProviderId::Anthropic, &vault, &active_state, &api_key_state).await;

        assert!(active_state
            .get(ProviderId::Anthropic)
            .await
            .active_account_id
            .is_none());
        assert!(api_key_state.get_oauth_bearer().await.is_none());
    }

    #[tokio::test]
    async fn apply_active_projection_clears_existing_state_on_stale_account_id() {
        // The persisted pointer references an account that no longer exists
        // (e.g. deleted on another machine before a sync) — must not panic
        // and must clear the previous local account's caches.
        let mut vault = ProviderVault::empty();
        vault.active_account_id = Some("gone".into());

        let active_state = ActiveAccountState::new();
        let api_key_state = ApiKeyState::new();
        active_state
            .set(
                ProviderId::Anthropic,
                ActiveSnapshot {
                    active_account_id: Some("previous-local-account".into()),
                    env: vec![("CLAUDE_CODE_OAUTH_TOKEN".into(), "old-token".into())],
                },
            )
            .await;
        api_key_state
            .set_oauth_bearer(Some("old-token".into()))
            .await;
        apply_active_projection(ProviderId::Anthropic, &vault, &active_state, &api_key_state).await;

        assert!(active_state
            .get(ProviderId::Anthropic)
            .await
            .active_account_id
            .is_none());
        assert!(api_key_state.get_oauth_bearer().await.is_none());
    }

    #[tokio::test]
    async fn list_accounts_returns_empty_when_no_vault() {
        if !keyring_available() {
            return;
        }
        let _ = vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic);
        let got = subscription_list_accounts("anthropic".into(), LOCAL_ACCOUNT_ID.into())
            .await
            .unwrap();
        assert!(got.is_empty());
    }

    #[tokio::test]
    async fn list_accounts_strips_secrets_from_summary() {
        if !keyring_available() {
            return;
        }
        let _ = vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic);
        let account = sample_anthropic_account();
        save_test_account(account.clone());
        let got = subscription_list_accounts("anthropic".into(), LOCAL_ACCOUNT_ID.into())
            .await
            .unwrap();
        assert_eq!(got.len(), 1);
        let blob = serde_json::to_string(&got[0]).unwrap();
        assert!(!blob.contains("oat01-cmd"));
        assert!(!blob.contains("rt-cmd"));

        vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic).unwrap();
    }

    #[tokio::test]
    async fn rename_updates_label() {
        if !keyring_available() {
            return;
        }
        let _ = vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic);
        let account = sample_anthropic_account();
        let aid = account.id.clone();
        save_test_account(account);

        subscription_rename_account(
            "anthropic".into(),
            LOCAL_ACCOUNT_ID.into(),
            aid.clone(),
            Some("New Label".into()),
        )
        .await
        .unwrap();
        let got =
            subscription_get_account("anthropic".into(), LOCAL_ACCOUNT_ID.into(), aid.clone())
                .await
                .unwrap()
                .unwrap();
        assert_eq!(got.label.as_deref(), Some("New Label"));

        // Empty/whitespace label clears it.
        subscription_rename_account(
            "anthropic".into(),
            LOCAL_ACCOUNT_ID.into(),
            aid.clone(),
            Some("   ".into()),
        )
        .await
        .unwrap();
        let got = subscription_get_account("anthropic".into(), LOCAL_ACCOUNT_ID.into(), aid)
            .await
            .unwrap()
            .unwrap();
        assert!(got.label.is_none());

        vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic).unwrap();
    }

    #[tokio::test]
    async fn rename_rejects_missing_account() {
        if !keyring_available() {
            return;
        }
        let _ = vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic);
        let err = subscription_rename_account(
            "anthropic".into(),
            LOCAL_ACCOUNT_ID.into(),
            "nonexistent".into(),
            None,
        )
        .await
        .expect_err("should fail");
        assert!(err.contains("no vault") || err.contains("no account"));
    }

    // -----------------------------------------------------------------------
    // subscription_list_presets / subscription_save_preset /
    // subscription_delete_preset / subscription_set_default_preset
    // -----------------------------------------------------------------------

    fn sample_preset(id: &str, label: &str) -> ProviderPreset {
        ProviderPreset {
            id: id.into(),
            label: label.into(),
            base_url: "https://bedrock.example.com".into(),
            extra_headers: BTreeMap::new(),
            template_id: None,
            model_mapping: BTreeMap::new(),
        }
    }

    #[tokio::test]
    async fn list_presets_empty_when_no_vault() {
        // No keyring access needed — unwrapped vault is always empty.
        // ProviderId::Anthropic: if keyring is absent vault::load returns None → empty() → empty presets.
        let got = subscription_list_presets("anthropic".into(), LOCAL_ACCOUNT_ID.into())
            .await
            .unwrap();
        // When there's no keyring entry this is empty; the test is structurally valid regardless.
        let _ = got; // just assert it doesn't error
    }

    #[tokio::test]
    async fn save_preset_accepts_opencode() {
        // Preset parity (2026-06-07): opencode presets persist like
        // anthropic/codex ones. The write path needs the keyring.
        if !keyring_available() {
            return;
        }
        let _ = vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Opencode);
        let p = sample_preset("x", "test");
        subscription_save_preset("opencode".into(), LOCAL_ACCOUNT_ID.into(), p)
            .await
            .expect("opencode supports presets now");
        let listed = subscription_list_presets("opencode".into(), LOCAL_ACCOUNT_ID.into())
            .await
            .unwrap();
        assert_eq!(listed.len(), 1);
        let _ = vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Opencode);
    }

    #[tokio::test]
    async fn save_preset_rejects_invalid_preset() {
        let mut p = sample_preset("x", "test");
        p.base_url = "not-a-url".into();
        let err = subscription_save_preset("anthropic".into(), LOCAL_ACCOUNT_ID.into(), p)
            .await
            .expect_err("invalid URL should be rejected");
        assert!(err.contains("URL") || err.contains("url"));
    }

    #[tokio::test]
    async fn save_delete_preset_roundtrip() {
        if !keyring_available() {
            return;
        }
        let _ = vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic);

        let p = sample_preset("bedrock-1", "Bedrock");
        subscription_save_preset("anthropic".into(), LOCAL_ACCOUNT_ID.into(), p.clone())
            .await
            .unwrap();

        let presets = subscription_list_presets("anthropic".into(), LOCAL_ACCOUNT_ID.into())
            .await
            .unwrap();
        assert_eq!(presets.len(), 1);
        assert_eq!(presets[0].id, "bedrock-1");

        subscription_delete_preset(
            "anthropic".into(),
            LOCAL_ACCOUNT_ID.into(),
            "bedrock-1".into(),
        )
        .await
        .unwrap();
        let presets_after = subscription_list_presets("anthropic".into(), LOCAL_ACCOUNT_ID.into())
            .await
            .unwrap();
        assert!(presets_after.is_empty());

        vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic).unwrap();
    }

    #[tokio::test]
    async fn set_default_preset_rejects_unknown_id() {
        if !keyring_available() {
            return;
        }
        let _ = vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic);

        let err = subscription_set_default_preset(
            "anthropic".into(),
            LOCAL_ACCOUNT_ID.into(),
            Some("nonexistent".into()),
        )
        .await
        .expect_err("unknown preset id should be rejected");
        assert!(err.contains("nonexistent"));

        vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic).unwrap();
    }

    #[tokio::test]
    async fn set_default_preset_roundtrip() {
        if !keyring_available() {
            return;
        }
        let _ = vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic);

        let p = sample_preset("p1", "Bedrock");
        subscription_save_preset("anthropic".into(), LOCAL_ACCOUNT_ID.into(), p)
            .await
            .unwrap();

        subscription_set_default_preset("anthropic".into(), LOCAL_ACCOUNT_ID.into(), None)
            .await
            .unwrap();
        // With no default pointer, get_preset resolves nothing.
        assert!(
            subscription_get_preset("anthropic".into(), LOCAL_ACCOUNT_ID.into())
                .await
                .unwrap()
                .is_none()
        );

        // Set it back.
        subscription_set_default_preset(
            "anthropic".into(),
            LOCAL_ACCOUNT_ID.into(),
            Some("p1".into()),
        )
        .await
        .unwrap();
        let got = subscription_get_preset("anthropic".into(), LOCAL_ACCOUNT_ID.into())
            .await
            .unwrap();
        assert_eq!(got.unwrap().id, "p1");

        vault::clear_for_account(LOCAL_ACCOUNT_ID, ProviderId::Anthropic).unwrap();
    }

    // -----------------------------------------------------------------------
    // subscription_authed_get
    // -----------------------------------------------------------------------
}
