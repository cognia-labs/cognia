// Without `tauri-host` the commands that take `State`/`AppHandle` compile out
// (ADR-0196), leaving imports and helpers only they use; the feature build
// still lints all of them.
#![cfg_attr(not(feature = "tauri-host"), allow(dead_code, unused_imports))]

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;

#[cfg(feature = "tauri-host")]
use tauri::{AppHandle, State};
use tokio::sync::Mutex as AsyncMutex;

#[cfg(feature = "tauri-host")]
use super::axum_app::AppHandleEmitter;
use super::axum_app::EventEmitter;
use super::server_lifecycle::{start_server, ServerHandle};
use super::state::ConnectorsState;
use super::types::{AdapterRegistration, ConnectorsHealth, TauriHttpRequest, TauriHttpResponse};

// ---------------------------------------------------------------------------
// Task 19 — basic adapter registry commands
// ---------------------------------------------------------------------------

/// Register an adapter with the inbound server.
///
/// A declared verification spec is checked HERE rather than on the first
/// inbound request. A malformed spec found at request time is one discovered
/// after the endpoint has been publicly reachable for however long it took
/// someone to send something to it, and the operator would see it as a
/// mysterious 401 rather than as a refused install.
///
/// A registration with no spec is still accepted. Every non-native kind fails
/// closed in `verify_webhook` without one, so it is a connector that receives
/// nothing rather than one that accepts anything, and reverse-WebSocket
/// adapters register through this same command while never passing through
/// webhook verification at all.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_register_adapter(
    state: State<'_, ConnectorsState>,
    reg: AdapterRegistration,
) -> Result<(), String> {
    if let Some(spec) = reg.verification.as_ref() {
        spec.validate().map_err(|reason| {
            format!(
                "adapter {} declares an unusable webhook verification: {reason}",
                reg.adapter_id
            )
        })?;
    }
    let mut inner = state.inner.lock();
    inner
        .registered_adapters
        .insert(reg.adapter_id.clone(), reg);
    Ok(())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_unregister_adapter(
    state: State<'_, ConnectorsState>,
    adapter_id: String,
) -> Result<(), String> {
    let mut inner = state.inner.lock();
    inner.registered_adapters.remove(&adapter_id);
    Ok(())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_health(
    state: State<'_, ConnectorsState>,
) -> Result<ConnectorsHealth, String> {
    let inner = state.inner.lock();
    Ok(ConnectorsHealth {
        server_running: inner.server_running,
        bound_addr: inner.bound_addr.clone(),
        registered_adapter_count: inner.registered_adapters.len(),
        staging_token: inner.staging_token.clone(),
    })
}

// ---------------------------------------------------------------------------
// Single-owner runtime lease
// ---------------------------------------------------------------------------
//
// The same three operations the companion dispatcher exposes over RPC, bound
// to the SAME `ConnectorsState` this app manages. The desktop webview cannot
// reach the RPC surface (it speaks Tauri IPC, not its own companion HTTP), so
// without these it could not contend at all — and a brain process attached to
// this desktop's companion would happily boot a second copy of every bot.
//
// Owner ids carry their class as a prefix (`desktop:` / `brain:`); an
// always-on brain reserves an acknowledged handoff from a desktop holder. See
// `state::runtime_owner_class`.

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_runtime_lease_acquire(
    state: State<'_, ConnectorsState>,
    owner_id: String,
    ttl_ms: u64,
    handoff_aware: Option<bool>,
) -> Result<serde_json::Value, String> {
    if handoff_aware.unwrap_or(false) {
        let outcome = state.acquire_runtime_lease_outcome(&owner_id, ttl_ms)?;
        Ok(serde_json::Value::String(outcome.as_str().to_string()))
    } else {
        // Legacy callers cannot acknowledge a handoff, so their boolean claim
        // is intentionally non-preemptive and has no effect on a live holder.
        state
            .acquire_runtime_lease(&owner_id, ttl_ms)
            .map(serde_json::Value::Bool)
    }
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_runtime_lease_renew(
    state: State<'_, ConnectorsState>,
    owner_id: String,
    ttl_ms: u64,
) -> Result<bool, String> {
    state.renew_runtime_lease(&owner_id, ttl_ms)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_runtime_lease_release(
    state: State<'_, ConnectorsState>,
    owner_id: String,
) -> Result<bool, String> {
    state.release_runtime_lease(&owner_id)
}

// ---------------------------------------------------------------------------
// Task 20 — server lifecycle commands
// ---------------------------------------------------------------------------

/// Tauri-managed wrapper around the live server handle (async mutex because
/// the handle is held across async commands).
pub struct ConnectorsServer(pub Arc<AsyncMutex<Option<ServerHandle>>>);

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_start_server(
    app: AppHandle,
    state: State<'_, ConnectorsState>,
    server: State<'_, ConnectorsServer>,
    port: u16,
    bind_loopback_only: bool,
) -> Result<String, String> {
    let mut handle_lock = server.0.lock().await;
    if handle_lock.is_some() {
        return Err("connectors server already running".into());
    }
    let ip = if bind_loopback_only {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    } else {
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    };
    let emitter: Arc<dyn EventEmitter> = Arc::new(AppHandleEmitter(app));
    let handle = start_server(state.inner_state(), SocketAddr::new(ip, port), emitter).await?;
    let bound = handle.bound_addr.to_string();
    *handle_lock = Some(handle);
    Ok(bound)
}

/// Start the loopback server if it is not already up, and return the bound
/// address either way.
///
/// `connectors_start_server` deliberately errors when a server is already
/// running — it is the boot path, and a second boot means a lifecycle bug. But
/// the remote-document OAuth flow (ADR-0134) needs a *guarantee* that the
/// loopback listener exists for the duration of a Google consent round-trip,
/// and it has no way to know whether a webhook adapter already started one. So
/// it asks for the address instead of the transition, and never learns which
/// of the two happened.
///
/// Always binds loopback-only: an OAuth redirect target has no business being
/// reachable off-box.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_ensure_server(
    app: AppHandle,
    state: State<'_, ConnectorsState>,
    server: State<'_, ConnectorsServer>,
    port: u16,
) -> Result<String, String> {
    let mut handle_lock = server.0.lock().await;
    if let Some(handle) = handle_lock.as_ref() {
        return Ok(handle.bound_addr.to_string());
    }
    let emitter: Arc<dyn EventEmitter> = Arc::new(AppHandleEmitter(app));
    let handle = start_server(
        state.inner_state(),
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
        emitter,
    )
    .await?;
    let bound = handle.bound_addr.to_string();
    *handle_lock = Some(handle);
    Ok(bound)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_stop_server(
    state: State<'_, ConnectorsState>,
    server: State<'_, ConnectorsServer>,
) -> Result<(), String> {
    let mut handle_lock = server.0.lock().await;
    if let Some(h) = handle_lock.take() {
        h.shutdown().await;
    }
    {
        let mut inner = state.inner.lock();
        inner.server_running = false;
        inner.bound_addr = None;
    }
    Ok(())
}

/// Reap every live connector WS / Lark long-connection socket. Returns the
/// total number closed.
///
/// A webview hard reload (Ctrl+R / Fast-Refresh full reload / crash) discards
/// the renderer without running its JS cleanup, so the `adapter.stop()` that
/// would call `connectors_ws_close` / `connectors_lark_ws_close` never fires.
/// The Rust core process survives the reload, so those sockets — and Lark's
/// self-reconnect loop — leak and keep delivering duplicate inbound events.
/// The connector bootstrap calls this ONCE before opening any adapter so the
/// previous load's leaked sockets are reaped first.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_reset_all_ws() -> Result<u32, String> {
    let generic = super::ws_client::close_all().await;
    let lark = super::lark_ws::close_all();
    Ok((generic + lark) as u32)
}

// ---------------------------------------------------------------------------
// Task 21 — keyring commands
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_keyring_set(
    adapter_id: String,
    credential: String,
    value: String,
) -> Result<(), String> {
    super::keyring::set(&adapter_id, &credential, &value)
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_keyring_get(
    adapter_id: String,
    credential: String,
) -> Result<Option<String>, String> {
    super::keyring::get(&adapter_id, &credential)
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_keyring_get_snapshot(
    adapter_id: String,
    credential: String,
) -> Result<Option<cognia_secrets::host_secrets::HostSecretSnapshot>, String> {
    tokio::task::spawn_blocking(move || super::keyring::get_snapshot(&adapter_id, &credential))
        .await
        .map_err(|_| "Credential snapshot task failed".to_string())?
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_keyring_delete(
    adapter_id: String,
    credential: String,
) -> Result<(), String> {
    super::keyring::delete(&adapter_id, &credential)
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_keyring_list(
    adapter_id: String,
    accounts: Vec<String>,
) -> Result<Vec<String>, String> {
    super::keyring::list(&adapter_id, &accounts)
}

// ---------------------------------------------------------------------------
// Task 22 — outbound HTTP client command
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_wechat_oa_inbound_list(
    adapter_id: String,
) -> Result<Vec<super::wechat_oa_ingress::PendingWechatOaInbound>, String> {
    tokio::task::spawn_blocking(move || super::wechat_oa_ingress::list(&adapter_id))
        .await
        .map_err(|_| "OA ingress task failed".to_string())?
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_wechat_oa_inbound_claim(
    adapter_id: String,
    id: String,
) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || super::wechat_oa_ingress::claim(&adapter_id, &id))
        .await
        .map_err(|_| "OA ingress task failed".to_string())?
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_wechat_oa_inbound_ack(
    adapter_id: String,
    id: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || super::wechat_oa_ingress::acknowledge(&adapter_id, &id))
        .await
        .map_err(|_| "OA ingress task failed".to_string())?
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_webhook_inbound_list(
    adapter_id: String,
) -> Result<Vec<super::webhook_ingress::PendingWebhookInbound>, String> {
    tokio::task::spawn_blocking(move || super::webhook_ingress::list(&adapter_id))
        .await
        .map_err(|_| "webhook ingress task failed".to_string())?
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_webhook_inbound_claim(
    adapter_id: String,
    id: String,
) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || super::webhook_ingress::claim(&adapter_id, &id))
        .await
        .map_err(|_| "webhook ingress task failed".to_string())?
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_webhook_inbound_ack(adapter_id: String, id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || super::webhook_ingress::acknowledge(&adapter_id, &id))
        .await
        .map_err(|_| "webhook ingress task failed".to_string())?
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_http_request(req: TauriHttpRequest) -> Result<TauriHttpResponse, String> {
    if req.headers.as_ref().is_some_and(|headers| {
        headers
            .iter()
            .any(|(key, value)| key.eq_ignore_ascii_case("x-cognia-avatar-policy") && value == "1")
    }) {
        return super::attachments::avatar_http_request(req).await;
    }
    super::http_client::http_request(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_bounded_http_request(
    req: TauriHttpRequest,
    max_response_bytes: usize,
) -> Result<TauriHttpResponse, String> {
    super::http_client::http_request_with_limit(req, Some(max_response_bytes)).await
}

// ---------------------------------------------------------------------------
// Task 23 — WebSocket client commands
// ---------------------------------------------------------------------------

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_ws_open(
    app: tauri::AppHandle,
    url: String,
    headers: Option<std::collections::HashMap<String, String>>,
    handle_id: Option<String>,
) -> Result<String, String> {
    let emitter = std::sync::Arc::new(super::axum_app::AppHandleEmitter(app));
    match handle_id {
        Some(handle_id) => {
            super::ws_client::open_ws_with_handle(emitter, url, headers, handle_id).await
        }
        None => super::ws_client::open_ws(emitter, url, headers).await,
    }
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_ws_send(
    handle_id: String,
    data: Option<String>,
    binary: Option<Vec<u8>>,
) -> Result<(), String> {
    let _perf = cognia_instrument::guard("connector.ws_send");
    match (data, binary) {
        (Some(data), None) => super::ws_client::ws_send(&handle_id, data).await,
        (None, Some(binary)) => super::ws_client::ws_send_binary(&handle_id, binary).await,
        _ => Err("exactly one of data or binary must be provided".to_string()),
    }
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_ws_close(handle_id: String) -> Result<(), String> {
    super::ws_client::ws_close(&handle_id).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_onebot_send(adapter_id: String, call_json: String) -> Result<(), String> {
    super::ws_server::send(&adapter_id, call_json).await
}

// ---------------------------------------------------------------------------
// Lark long-connection (protobuf-framed WS) — dedicated client because the
// generic `connectors_ws_*` passthrough can't decode Feishu's binary frames.
// Credentials are read from the keyring inside Rust (mirrors the webhook path)
// so App Secret never crosses the IPC boundary.
// ---------------------------------------------------------------------------

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_lark_ws_open(
    app: tauri::AppHandle,
    adapter_id: String,
    handle_id: Option<String>,
) -> Result<String, String> {
    let emitter = std::sync::Arc::new(super::axum_app::AppHandleEmitter(app));
    match handle_id {
        Some(handle_id) => super::lark_ws::open_with_handle(emitter, adapter_id, handle_id).await,
        None => super::lark_ws::open(emitter, adapter_id).await,
    }
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_lark_ws_close(handle_id: String) -> Result<(), String> {
    super::lark_ws::close(&handle_id).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_lark_callback_respond(
    callback_id: String,
    response: serde_json::Value,
) -> bool {
    super::lark_callback_reply::respond(&callback_id, response)
}

// ---------------------------------------------------------------------------
// OneBot reverse-WS live-client probe (ADR-0036 follow-up)
//
// Reverse-WS adapters give no inbound signal that the QQ client is up other
// than the live socket itself. This probe surfaces the in-memory registry the
// WS server maintains so the OneBot settings UI can show which adapters have a
// client dialed in (and since when).
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_onebot_probe() -> Result<Vec<super::types::OneBotLiveClient>, String> {
    Ok(super::ws_server::live_clients())
}

// ---------------------------------------------------------------------------
// Task 24 — attachment cache command
// ---------------------------------------------------------------------------

#[cfg(feature = "tauri-host")]
fn attachment_cache(
    app: &AppHandle,
    scope: String,
) -> Result<super::attachments::AttachmentCache, String> {
    use tauri::Manager;
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("resolve host app data directory: {error}"))?;
    super::attachments::AttachmentCache::new(&data_dir.join("cognia"), scope)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_attachment_fetch(
    app: AppHandle,
    adapter_id: String,
    remote_ref: String,
    source_url: String,
    headers: Option<std::collections::HashMap<String, String>>,
    ttl_ms: Option<u64>,
    cache_scope: String,
) -> Result<super::attachments::AttachmentRef, String> {
    attachment_cache(&app, cache_scope)?
        .fetch_attachment(adapter_id, remote_ref, source_url, headers, ttl_ms)
        .await
}

/// List every readable cache envelope. The renderer diffs this against its
/// `connectorAttachments` rows to find orphaned blobs (files whose row was
/// dropped) without trusting a client-side size or age.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_attachment_list(
    app: AppHandle,
    cache_scope: String,
) -> Result<Vec<super::attachments::AttachmentEntry>, String> {
    attachment_cache(&app, cache_scope)?
        .list_attachments()
        .await
}

/// Batch-delete cache entries by key. Callers only drop their Dexie row once
/// the key comes back in `deleted`; anything in `failed` goes to the cleanup
/// ledger for retry.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_attachment_delete(
    app: AppHandle,
    cache_keys: Vec<String>,
    cache_scope: String,
) -> Result<super::attachments::AttachmentCleanupReport, String> {
    attachment_cache(&app, cache_scope)?
        .delete_attachments(cache_keys)
        .await
}

/// Drop every cached attachment belonging to one adapter instance — used when
/// an instance is removed so its media does not outlive it.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_attachment_evict_adapter(
    app: AppHandle,
    adapter_id: String,
    cache_scope: String,
) -> Result<super::attachments::AttachmentCleanupReport, String> {
    attachment_cache(&app, cache_scope)?
        .evict_adapter_attachments(adapter_id)
        .await
}

/// Reap expired entries and enforce the total-bytes ceiling, evicting the
/// least recently used entries first. Sizes come from the envelopes, so the
/// budget holds regardless of what the caller believed a file weighed.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_attachment_enforce_budget(
    app: AppHandle,
    max_total_bytes: u64,
    cache_scope: String,
) -> Result<super::attachments::AttachmentCleanupReport, String> {
    attachment_cache(&app, cache_scope)?
        .enforce_cache_budget(max_total_bytes)
        .await
}

/// Read a cached attachment's plaintext as base64 (None when uncached or
/// larger than `max_bytes`). Renderer-side inlining (e.g. Matrix small-image
/// vision path) uses this instead of raw filesystem access — the webview's fs
/// scope does not cover the connector cache dir.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_attachment_read(
    app: AppHandle,
    adapter_id: String,
    remote_ref: String,
    max_bytes: u64,
    cache_scope: String,
) -> Result<Option<String>, String> {
    attachment_cache(&app, cache_scope)?
        .read_attachment_base64(adapter_id, remote_ref, max_bytes)
        .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_media_upload(
    req: super::types::ConnectorMediaUploadRequest,
) -> Result<String, String> {
    super::media_upload::upload_media(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_encrypted_media_upload(
    req: super::types::MatrixEncryptedMediaUploadRequest,
) -> Result<super::types::MatrixEncryptedMediaUploadResponse, String> {
    super::media_upload::upload_matrix_encrypted_media(req).await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_matrix_encrypted_media_fetch(
    app: AppHandle,
    req: super::types::MatrixEncryptedMediaFetchRequest,
    cache_scope: String,
) -> Result<super::attachments::AttachmentRef, String> {
    attachment_cache(&app, cache_scope)?
        .fetch_matrix_encrypted_attachment(req)
        .await
}

/// Discord multipart media upload — fetch each source URL and POST the bytes as
/// `multipart/form-data` to `/channels/{id}/messages`, returning the created
/// message id. Handles voice messages via the IS_VOICE_MESSAGE flag.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_discord_upload(
    req: super::discord_upload::ConnectorDiscordUploadRequest,
) -> Result<String, String> {
    super::discord_upload::upload(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_verification(
    req: super::matrix_crypto::MatrixCryptoVerificationRequest,
) -> Result<serde_json::Value, String> {
    super::matrix_crypto::matrix_crypto_verification(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_cross_signing(
    req: super::matrix_crypto::MatrixCryptoCrossSigningRequest,
) -> Result<serde_json::Value, String> {
    super::matrix_crypto::matrix_crypto_cross_signing(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_backup(
    req: super::matrix_crypto::MatrixCryptoBackupRequest,
) -> Result<serde_json::Value, String> {
    super::matrix_crypto::matrix_crypto_backup(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_init(
    req: super::matrix_crypto::MatrixCryptoInitRequest,
) -> Result<(), String> {
    super::matrix_crypto::matrix_crypto_init(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_close(adapter_id: String) -> Result<(), String> {
    super::matrix_crypto::matrix_crypto_close(&adapter_id).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_outgoing_requests(
    adapter_id: String,
) -> Result<Vec<super::matrix_crypto::MatrixCryptoOutgoingRequest>, String> {
    super::matrix_crypto::matrix_crypto_outgoing_requests(adapter_id).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_mark_request_sent(
    req: super::matrix_crypto::MatrixCryptoMarkSentRequest,
) -> Result<(), String> {
    super::matrix_crypto::matrix_crypto_mark_request_sent(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_receive_sync_changes(
    req: super::matrix_crypto::MatrixCryptoReceiveSyncRequest,
) -> Result<(), String> {
    super::matrix_crypto::matrix_crypto_receive_sync_changes(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_decrypt_event(
    req: super::matrix_crypto::MatrixCryptoDecryptRequest,
) -> Result<super::matrix_crypto::MatrixCryptoDecryptResponse, String> {
    super::matrix_crypto::matrix_crypto_decrypt_event(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_encrypt_event(
    req: super::matrix_crypto::MatrixCryptoEncryptRequest,
) -> Result<super::matrix_crypto::MatrixCryptoEncryptResponse, String> {
    super::matrix_crypto::matrix_crypto_encrypt_event(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_share_room_key(
    req: super::matrix_crypto::MatrixCryptoShareRoomKeyRequest,
) -> Result<Vec<super::matrix_crypto::MatrixCryptoOutgoingRequest>, String> {
    super::matrix_crypto::matrix_crypto_share_room_key(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_update_tracked_users(
    req: super::matrix_crypto::MatrixCryptoTrackUsersRequest,
) -> Result<(), String> {
    super::matrix_crypto::matrix_crypto_update_tracked_users(req).await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_matrix_crypto_get_missing_sessions(
    req: super::matrix_crypto::MatrixCryptoMissingSessionsRequest,
) -> Result<Vec<super::matrix_crypto::MatrixCryptoOutgoingRequest>, String> {
    super::matrix_crypto::matrix_crypto_get_missing_sessions(req).await
}

// ---------------------------------------------------------------------------
// Lark media upload — voice / video / file / image
//
// The TS adapter caches the tenant access token (`lark/auth.ts`) and passes
// it here; this command does the URL fetch + multipart POST to Lark in one
// round-trip and returns the opaque `file_key` / `image_key`.
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_lark_upload_file(
    access_token: String,
    source_url: String,
    file_type: String,
    file_name: String,
    duration_ms: Option<u64>,
) -> Result<String, String> {
    super::lark_upload::upload_file(
        &access_token,
        &source_url,
        &file_type,
        &file_name,
        duration_ms,
    )
    .await
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn connectors_lark_upload_image(
    access_token: String,
    source_url: String,
    image_type: Option<String>,
) -> Result<String, String> {
    super::lark_upload::upload_image(&access_token, &source_url, image_type.as_deref()).await
}

/// Lark user credentials are owned by this host, shared by every WebView.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_lark_user_auth(
    app: tauri::AppHandle,
    input: super::keyring::LarkUserAuthInput,
) -> Result<super::keyring::LarkUserAuthState, String> {
    use tauri::Emitter;
    let notify = matches!(&input, super::keyring::LarkUserAuthInput::Authorize { .. });
    let state = tokio::task::spawn_blocking(move || super::keyring::lark_user_auth(input))
        .await
        .map_err(|_| "Lark credential task failed".to_string())??;
    if notify {
        let _ = app.emit("lark-user-authorization-changed", ());
    }
    Ok(state)
}

/// Google document credentials are owned by this host, shared by every WebView.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn connectors_google_docs_auth(
    app: tauri::AppHandle,
    input: super::google_docs_auth::Input,
) -> Result<super::google_docs_auth::Reply, String> {
    use tauri::Emitter;
    let notify = std::sync::Arc::new(move || {
        // Reload signal only; never put credentials or account metadata on events.
        let _ = app.emit(super::google_docs_auth::CHANGED_EVENT, ());
    });
    super::google_docs_auth::execute_with_notify(input, notify).await
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn bounded_http_rejects_invalid_budgets_before_network_dispatch() {
        let req = super::TauriHttpRequest {
            url: "not-a-url".into(),
            method: "GET".into(),
            headers: None,
            body: None,
            timeout_ms: None,
            allow_invalid_certificates: None,
        };
        assert_eq!(
            super::connectors_bounded_http_request(req, 0)
                .await
                .unwrap_err(),
            "invalid_response_byte_limit"
        );
    }
    #[tokio::test]
    async fn avatar_metadata_requests_use_the_avatar_network_boundary() {
        let req = serde_json::from_value(serde_json::json!({
            "url": "http://127.0.0.1/profile",
            "method": "GET",
            "headers": {"X-Cognia-Avatar-Policy": "1"}
        }))
        .unwrap();
        assert_eq!(
            super::connectors_http_request(req).await.unwrap_err(),
            "avatar_destination_denied"
        );
    }
    use super::*;
    use std::collections::HashMap;
    use wiremock::matchers::{body_bytes, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn credential_snapshot_shell_tracks_same_value_replacement_and_deletion() {
        let adapter = "credential-snapshot-command".to_string();
        let credential = "botToken".to_string();
        super::super::keyring::set(&adapter, &credential, "test-token").unwrap();
        let first = connectors_keyring_get_snapshot(adapter.clone(), credential.clone())
            .await
            .unwrap()
            .unwrap();
        super::super::keyring::set(&adapter, &credential, "test-token").unwrap();
        let second = connectors_keyring_get_snapshot(adapter.clone(), credential.clone())
            .await
            .unwrap()
            .unwrap();
        assert!(first.value == second.value);
        assert_ne!(first.revision, second.revision);
        super::super::keyring::delete(&adapter, &credential).unwrap();
        assert!(connectors_keyring_get_snapshot(adapter, credential)
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn wechat_oa_command_shells_replay_and_release_exactly_one_row() {
        let adapter = "oa-command-shell";
        let first = super::super::wechat_oa_ingress::enqueue(adapter, "<xml>first</xml>").unwrap();
        let next = super::super::wechat_oa_ingress::enqueue(adapter, "<xml>next</xml>").unwrap();
        let rows = connectors_wechat_oa_inbound_list(adapter.to_string())
            .await
            .unwrap();
        assert_eq!(rows, vec![first.clone(), next.clone()]);
        assert!(
            connectors_wechat_oa_inbound_claim(adapter.to_string(), first.id.clone())
                .await
                .unwrap()
        );
        connectors_wechat_oa_inbound_ack(adapter.to_string(), first.id)
            .await
            .unwrap();
        assert_eq!(
            connectors_wechat_oa_inbound_list(adapter.to_string())
                .await
                .unwrap(),
            vec![next]
        );
    }

    #[tokio::test]
    async fn webhook_ingress_command_shells_replay_and_release_exactly_one_row() {
        let adapter = "webhook-command-shell";
        super::super::keyring::set(adapter, "clientSecret", "secret-shell-1").unwrap();
        let proof = super::super::webhook_ingress::capture_secret(adapter, "clientSecret")
            .unwrap()
            .unwrap();
        let first = super::super::webhook_ingress::enqueue_verified(
            adapter,
            r#"{"op":0,"t":"C2C_MESSAGE_CREATE","d":{"id":"1"}}"#,
            &proof,
        )
        .unwrap();
        let next = super::super::webhook_ingress::enqueue_verified(
            adapter,
            r#"{"op":0,"t":"C2C_MESSAGE_CREATE","d":{"id":"2"}}"#,
            &proof,
        )
        .unwrap();
        let rows = connectors_webhook_inbound_list(adapter.to_string())
            .await
            .unwrap();
        assert_eq!(rows, vec![first.clone(), next.clone()]);
        assert!(
            connectors_webhook_inbound_claim(adapter.to_string(), first.id.clone())
                .await
                .unwrap()
        );
        connectors_webhook_inbound_ack(adapter.to_string(), first.id)
            .await
            .unwrap();
        assert_eq!(
            connectors_webhook_inbound_list(adapter.to_string())
                .await
                .unwrap(),
            vec![next]
        );
        super::super::keyring::delete(adapter, "clientSecret").unwrap();
    }

    #[tokio::test]
    async fn connectors_lark_callback_respond_resolves_pending_reply_once() {
        let (id, receiver) = super::super::lark_callback_reply::register();
        let response = serde_json::json!({"toast": {"type": "success", "content": "Approved"}});
        assert!(connectors_lark_callback_respond(id.clone(), response.clone()).await);
        assert_eq!(receiver.receive().await, response);
        assert!(!connectors_lark_callback_respond(id, serde_json::json!({})).await);
    }

    #[tokio::test]
    async fn connectors_reset_all_ws_command_runs_without_live_handles() {
        super::super::ws_client::close_all().await;
        super::super::lark_ws::close_all();

        let _closed = connectors_reset_all_ws().await.unwrap();
    }

    #[tokio::test]
    async fn connectors_media_upload_posts_local_bytes_and_returns_content_uri() {
        let mock_server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/_matrix/media/v3/upload"))
            .and(header("authorization", "Bearer tok"))
            .and(header("content-type", "image/png"))
            .and(body_bytes(vec![1u8, 2, 3]))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({ "content_uri": "mxc://matrix.org/up" })),
            )
            .expect(1)
            .mount(&mock_server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pic.png");
        std::fs::write(&path, [1u8, 2, 3]).unwrap();
        let mut headers = HashMap::new();
        headers.insert("Authorization".to_string(), "Bearer tok".to_string());

        let content_uri =
            connectors_media_upload(super::super::types::ConnectorMediaUploadRequest {
                qq: None,
                upload_url: format!("{}/_matrix/media/v3/upload", mock_server.uri()),
                headers: Some(headers),
                source_url: None,
                local_path: Some(path.to_string_lossy().into_owned()),
                content_type: Some("image/png".to_string()),
                multipart: None,
                response_mode: None,
                expected_sha256: None,
            })
            .await
            .unwrap();

        assert_eq!(content_uri, "mxc://matrix.org/up");
        mock_server.verify().await;
    }
}
