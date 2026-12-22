//! Host-admin RPC arms for the Host's own connectivity configuration
//! (ADR-0170, "backend equivalence").
//!
//! Every command here used to exist only as a `#[tauri::command]`: the
//! desktop renderer could read and change the relay/signaling settings, the
//! browser-origin allowlist and the push credentials, and a headless Host
//! could only take the same decisions from environment variables at boot.
//! These arms put the same functions on the owner-authenticated RPC plane
//! (`target: host-admin`, `capability: host.admin`), so the Connectivity
//! settings work identically against a desktop and a headless Host, and the
//! desktop commands are now thin wrappers over the functions called here.
//!
//! What stays desktop-only, and is *labelled* so in the settings rather than
//! hidden: the cloudflared tunnel and mDNS. Both need the desktop process
//! (a child process, a LAN multicast socket) and have no headless meaning.

use std::sync::Arc;

use super::*;

pub(super) const COMMANDS: &[&str] = &[
    "companion_signaling_status",
    "companion_signaling_configure",
    "companion_signaling_devices_status",
    "companion_signaling_reconnect_device",
    "companion_browser_access_get",
    "companion_browser_access_set",
    "companion_push_status",
    "companion_push_configure_fcm",
    "companion_push_configure_apns",
    "companion_push_configure_hms",
    "companion_push_clear_fcm",
    "companion_push_clear_apns",
    "companion_push_clear_hms",
    "companion_push_notification",
    "companion_create_owner_invitation",
    "companion_server_status",
    "host_update_status",
    "host_update_refresh",
    "host_update_configure",
    "host_update_install",
    "host_update_install_checked",
    "host_runtime_status",
    "host_runtime_restart",
    "workspace_trust_status",
    "workspace_trust_status_list",
    "workspace_trust_get",
    "workspace_trust_grant",
    "workspace_trust_revoke",
    "workspace_trust_set_enforce",
    "ssh_host_profiles_list",
    "ssh_host_profiles_upsert",
    "ssh_host_profiles_delete",
    "companion_tunnel_route_get",
    "companion_tunnel_route_set",
    "companion_tunnel_route_clear",
    "companion_create_restricted_invitation",
    "companion_workspace_grants_list",
    "companion_workspace_grant_set",
    "companion_workspace_grant_revoke",
    "companion_device_promote",
];

/// This host's updater (ADR-0224); the desktop app has none.
fn host_updater(
    name: &str,
) -> Result<Arc<cognia_companion::host_update::HostUpdater>, (StatusCode, Json<RpcError>)> {
    cognia_companion::host_update::installed().ok_or_else(|| RpcError::headless_host_required(name))
}

/// The brain's headless runtimes (ADR-0059): what it holds, or the error a
/// caller can act on. A desktop has no brain to ask.
async fn brain_runtimes(
    name: &str,
    action: cognia_companion::runtime_control::RuntimeControlAction,
) -> Result<Value, (StatusCode, Json<RpcError>)> {
    if cognia_companion::runtime::headless().is_none() {
        return Err(RpcError::headless_host_required(name));
    }
    cognia_companion::runtime_control::call_brain(action)
        .await
        .map_err(runtime_control_error)
}

fn runtime_control_error(
    error: cognia_companion::runtime_control::RuntimeControlError,
) -> (StatusCode, Json<RpcError>) {
    let status = match error.code.as_str() {
        "invalid_argument" => StatusCode::BAD_REQUEST,
        "runtime_not_found" => StatusCode::NOT_FOUND,
        "runtime_not_restartable" | "runtimes_stopped" => StatusCode::CONFLICT,
        "brain_unavailable" => StatusCode::SERVICE_UNAVAILABLE,
        "brain_timeout" => StatusCode::GATEWAY_TIMEOUT,
        _ => StatusCode::BAD_GATEWAY,
    };
    (status, Json(RpcError::new(&error.code, error.message)))
}

/// An update the host would not start, with the reason it gave.
fn update_refused(message: String) -> (StatusCode, Json<RpcError>) {
    (
        StatusCode::CONFLICT,
        Json(RpcError::new("host_update_refused", message)),
    )
}

/// The signaling hub, or the structured error a caller can act on.
fn hub(
    name: &str,
) -> Result<Arc<cognia_companion::signaling::SignalingHub>, (StatusCode, Json<RpcError>)> {
    cognia_companion::signaling::installed_hub().ok_or_else(|| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(RpcError::new(
                "signaling_unavailable",
                format!("{name}: no signaling hub is installed on this host"),
            )),
        )
    })
}

/// Where the browser listener is actually bound right now: the desktop's
/// server state when there is one, else the process-global the headless
/// binary sets when it binds the plane.
fn browser_bound_port(host: &dyn crate::rpc_host::RpcHost) -> Option<u16> {
    if let Some(state) = host.companion_server() {
        return state.browser_port();
    }
    cognia_companion::browser_advertised_port()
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
    let _ = (device_id, tenant_id, scope);
    match name {
        // ── Relay / signaling ──────────────────────────────────────────────
        "companion_signaling_status" => to_json(hub(name)?.status()),

        "companion_signaling_configure" => {
            let patch: cognia_companion::signaling::SignalingConfigPatch =
                required(&args, "patch")?;
            let hub = hub(name)?;
            // A headless Host has no renderer to re-push this at boot, so it
            // is persisted beside the other channel configs and reapplied by
            // `cognia-server serve` (ADR-0170). The desktop keeps its copy in
            // `AppSettings` and needs no file.
            if state.renderer.is_none() {
                let data_dir = host.data_dir().map_err(RpcError::internal)?;
                cognia_companion::signaling_config::save(Some(&data_dir), &patch)
                    .map_err(RpcError::internal)?;
            }
            hub.apply_patch(patch);
            Ok(Value::Null)
        }

        "companion_signaling_devices_status" => to_json(hub(name)?.devices_status()),

        "companion_signaling_reconnect_device" => {
            let rendezvous_id: String = required_aliased(&args, "rendezvous_id", "rendezvousId")?;
            hub(name)?
                .reconnect_device(&rendezvous_id)
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        // ── Browser access (plaintext loopback plane) ──────────────────────
        "companion_browser_access_get" => {
            let data_dir = host.data_dir().map_err(RpcError::internal)?;
            let config = cognia_companion::browser_access::load(Some(&data_dir));
            to_json(crate::command_services::browser_access_summary_from(
                config,
                browser_bound_port(host),
            ))
        }

        "companion_browser_access_set" => {
            let enabled: bool = required(&args, "enabled")?;
            let allowed_origins: Vec<String> =
                required_aliased(&args, "allowed_origins", "allowedOrigins")?;
            let port: Option<u16> = optional(&args, "port")?;
            let data_dir = host.data_dir().map_err(RpcError::internal)?;
            // `save_and_apply`, as the desktop command does: a headless Host
            // switched off from the Connectivity settings must stop taking
            // submissions now, not at its next restart.
            let saved = cognia_companion::browser_access::save_and_apply(
                Some(&data_dir),
                cognia_companion::browser_access::BrowserAccessConfig {
                    enabled,
                    allowed_origins,
                    port: port.unwrap_or(cognia_companion::browser_access::DEFAULT_BROWSER_PORT),
                },
            )
            .map_err(RpcError::internal)?;
            to_json(crate::command_services::browser_access_summary_from(
                saved,
                browser_bound_port(host),
            ))
        }

        // ── Push credentials ───────────────────────────────────────────────
        "companion_push_status" => {
            to_json(crate::command_services::companion_push_status().map_err(RpcError::internal)?)
        }

        "companion_push_configure_hms" => {
            let app_id: String = required_aliased(&args, "app_id", "appId")?;
            let client_secret: String = required_aliased(&args, "client_secret", "clientSecret")?;
            crate::command_services::companion_push_configure_hms(app_id, client_secret)
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }
        "companion_push_clear_hms" => {
            crate::command_services::companion_push_clear_hms().map_err(RpcError::internal)?;
            Ok(Value::Null)
        }
        "companion_push_configure_fcm" => {
            let service_account_json: String =
                required_aliased(&args, "service_account_json", "serviceAccountJson")?;
            crate::command_services::companion_push_configure_fcm(service_account_json)
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "companion_push_configure_apns" => {
            let key_id: String = required_aliased(&args, "key_id", "keyId")?;
            let team_id: String = required_aliased(&args, "team_id", "teamId")?;
            let bundle_id: String = required_aliased(&args, "bundle_id", "bundleId")?;
            let private_key_pem: String =
                required_aliased(&args, "private_key_pem", "privateKeyPem")?;
            let production: bool = required(&args, "production")?;
            crate::command_services::companion_push_configure_apns(
                key_id,
                team_id,
                bundle_id,
                private_key_pem,
                production,
            )
            .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "companion_push_clear_fcm" => {
            crate::command_services::companion_push_clear_fcm().map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "companion_push_clear_apns" => {
            crate::command_services::companion_push_clear_apns().map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "companion_push_notification" => {
            let notification_id: String =
                required_aliased(&args, "notification_id", "notificationId")?;
            let source: String = required(&args, "source")?;
            let level: String = required(&args, "level")?;
            let href: Option<String> = optional(&args, "href")?;
            to_json(
                crate::command_services::broadcast_notification_push(
                    &state.push_tokens,
                    &notification_id,
                    &source,
                    &level,
                    href.as_deref(),
                )
                .await
                .map_err(RpcError::internal)?,
            )
        }

        // ── Pairing ────────────────────────────────────────────────────────
        "companion_create_owner_invitation" | "companion_create_restricted_invitation" => {
            let restricted = name == "companion_create_restricted_invitation";
            let (base_url, fingerprint, app_version) = match host.headless() {
                None => {
                    let state = host.companion_server().ok_or_else(|| {
                        RpcError::internal("companion server state unavailable".to_string())
                    })?;
                    let port = state
                        .bound_port()
                        .unwrap_or(cognia_companion::server::DEFAULT_PORT);
                    let (base_url, is_tunnel) = if let Some(info) = state.tunnel.current() {
                        (info.public_url, true)
                    } else if let Some(hostname) = state.tunnel.named_public_url() {
                        (hostname, true)
                    } else {
                        let host = match state.bind_mode() {
                            Some(cognia_companion::BindMode::Lan) => {
                                crate::command_services::advertised_lan_host(state.data_dir())
                                    .unwrap_or_else(|| "127.0.0.1".to_string())
                            }
                            _ => "127.0.0.1".to_string(),
                        };
                        (format!("https://{host}:{port}"), false)
                    };
                    let fingerprint = if is_tunnel {
                        String::new()
                    } else {
                        cognia_companion::tls_fingerprint()
                    };
                    (base_url, fingerprint, host.app_version())
                }
                Some(_) => {
                    let port = cognia_companion::advertised_port();
                    let data_dir = host.data_dir().ok();
                    let published_tunnel = data_dir
                        .as_deref()
                        .and_then(|d| cognia_companion::tunnel_ingress::load(d).published_url);
                    let (base_url, is_tunnel) = match std::env::var("COGNIA_PUBLIC_URL")
                        .ok()
                        .map(|value| value.trim().to_string())
                        .filter(|value| !value.is_empty())
                    {
                        Some(url) => (url, false),
                        None => match published_tunnel {
                            Some(url) => (url, true),
                            None => (format!("https://127.0.0.1:{port}"), false),
                        },
                    };
                    let fingerprint = if is_tunnel {
                        String::new()
                    } else {
                        cognia_companion::tls_fingerprint()
                    };
                    (base_url, fingerprint, host.app_version())
                }
            };
            let host_id = {
                let secret = state.secret.read();
                cognia_companion::healthz::derive_server_id(&secret)
            };
            let issued = if restricted {
                crate::command_services::issue_restricted_invitation(
                    base_url,
                    fingerprint,
                    app_version,
                    host_id,
                    "host-admin-rpc",
                )
                .await
            } else {
                crate::command_services::issue_owner_invitation(
                    base_url,
                    fingerprint,
                    app_version,
                    host_id,
                    "host-admin-rpc",
                )
                .await
            }
            .map_err(RpcError::internal)?;
            to_json(issued)
        }

        // ── Server status ──────────────────────────────────────────────────
        "companion_server_status" => {
            {
                if let Some(state) = host.companion_server() {
                    let bind_mode = match state.bind_mode() {
                        Some(cognia_companion::BindMode::Loopback) => "loopback",
                        Some(cognia_companion::BindMode::Lan) => "lan",
                        None => "none",
                    };
                    return to_json(crate::command_services::CompanionServerStatus {
                        running: state.is_running(),
                        bind_mode,
                        bound_port: state.bound_port(),
                    });
                }
            }
            // Headless: the listener this request arrived on is the server,
            // so "running" is by construction, and the binding is whatever
            // the `serve` flags chose.
            let port = cognia_companion::advertised_port();
            to_json(crate::command_services::CompanionServerStatus {
                running: port > 0,
                bind_mode: if port == 0 {
                    "none"
                } else if cognia_companion::bind_loopback_only() {
                    "loopback"
                } else {
                    "lan"
                },
                bound_port: (port > 0).then_some(port),
            })
        }

        // ── Self-update (ADR-0224) ─────────────────────────────────────
        "host_update_status" => {
            Ok(cognia_companion::host_update::status_value_live(env!("CARGO_PKG_VERSION")).await)
        }

        "host_update_refresh" => host_updater(name)?
            .check(true)
            .await
            .map_err(update_refused)
            .and_then(to_json),

        "host_update_configure" => {
            let channel: Option<String> = optional(&args, "channel")?;
            let auto_update: Option<bool> = optional_aliased(&args, "auto_update", "autoUpdate")?;
            host_updater(name)?
                .configure(channel.as_deref(), auto_update, Some(device_id))
                .map_err(|message| {
                    (
                        StatusCode::BAD_REQUEST,
                        Json(RpcError::new("invalid_argument", message)),
                    )
                })
                .and_then(to_json)
        }

        "host_update_install" => host_updater(name)?
            .request_install()
            .await
            .map_err(update_refused)
            .and_then(to_json),

        "host_update_install_checked" => {
            let expected_version: String =
                required_aliased(&args, "expected_version", "expectedVersion")?;
            if expected_version.trim().is_empty() {
                return Err(RpcError::malformed(
                    "host_update_install_checked: expectedVersion must not be empty".into(),
                ));
            }
            let expected_artifact: Option<String> =
                optional_aliased(&args, "expected_artifact", "expectedArtifact")?;
            host_updater(name)?
                .request_install_checked(&expected_version, expected_artifact.as_deref())
                .await
                .map_err(update_refused)
                .and_then(to_json)
        }

        // ── Headless runtimes (ADR-0059) ────────────────────────────────
        "host_runtime_status" => {
            brain_runtimes(
                name,
                cognia_companion::runtime_control::RuntimeControlAction::List,
            )
            .await
        }

        "host_runtime_restart" => {
            let runtime: String = required(&args, "name")?;
            let action = cognia_companion::runtime_control::RuntimeControlAction::restart(&runtime)
                .map_err(runtime_control_error)?;
            log::info!("host_runtime_restart: {runtime} restarted by device {device_id}");
            brain_runtimes(name, action).await
        }

        // ── Workspace trust (ADR-0040, 2026-11-24 amendment, T04) ──────────
        // The Host's one trust file, the same functions the desktop calls as
        // Tauri commands. Owner-only: trusting a folder lets its project hooks,
        // settings and tools run on this Host.
        "workspace_trust_status" => {
            let path = trust_path(&args)?;
            cognia_hooks::commands::workspace_trust_status(path)
                .await
                .map_err(trust_refused)
                .and_then(to_json)
        }

        "workspace_trust_status_list" => {
            let paths = trust_paths(&args)?;
            cognia_hooks::commands::workspace_trust_status_list(paths)
                .await
                .map_err(trust_refused)
                .and_then(to_json)
        }

        "workspace_trust_get" => cognia_hooks::commands::workspace_trust_get()
            .await
            .map_err(trust_refused)
            .and_then(to_json),

        "workspace_trust_grant" => {
            let path = trust_path(&args)?;
            log::info!("workspace_trust_grant: {path} trusted by device {device_id}");
            cognia_hooks::commands::workspace_trust_grant(path)
                .await
                .map_err(trust_refused)
                .and_then(to_json)
        }

        "workspace_trust_revoke" => {
            let path = trust_path(&args)?;
            log::info!("workspace_trust_revoke: {path} revoked by device {device_id}");
            cognia_hooks::commands::workspace_trust_revoke(path)
                .await
                .map_err(trust_refused)
                .and_then(to_json)
        }

        "workspace_trust_set_enforce" => {
            let enforce: bool = required(&args, "enforce")?;
            log::info!("workspace_trust_set_enforce: {enforce} by device {device_id}");
            cognia_hooks::commands::workspace_trust_set_enforce(enforce)
                .await
                .map_err(trust_refused)
                .and_then(to_json)
        }

        // D1.4: Owner-scoped SSH profile management on a Host (primarily headless
        // `cognia-server`), persisted under `data_dir` and isolated from any
        // desktop renderer's local `ssh-N` namespace.
        "ssh_host_profiles_list" => {
            let data_dir = host.data_dir().map_err(RpcError::internal)?;
            let profiles = cognia_terminal::host_ssh_profiles::load_host_ssh_profiles(&data_dir)
                .map_err(RpcError::internal)?;
            to_json(profiles)
        }

        "ssh_host_profiles_upsert" => {
            let record: cognia_terminal::host_ssh_profiles::HostSshProfileRecord =
                required(&args, "profile")?;
            let data_dir = host.data_dir().map_err(RpcError::internal)?;
            let saved =
                cognia_terminal::host_ssh_profiles::upsert_host_ssh_profile(&data_dir, record)
                    .map_err(RpcError::malformed)?;
            cognia_terminal::host_ssh_profiles::sync_host_ssh_profiles_to_local_terminal_host(
                &data_dir,
            )
            .await;
            log::info!(
                "ssh_host_profiles_upsert: profile {} updated by device {device_id}",
                saved.id
            );
            to_json(saved)
        }

        "ssh_host_profiles_delete" => {
            let id: String = required(&args, "id")?;
            let data_dir = host.data_dir().map_err(RpcError::internal)?;
            let removed =
                cognia_terminal::host_ssh_profiles::delete_host_ssh_profile(&data_dir, &id)
                    .map_err(RpcError::malformed)?;
            if removed {
                cognia_terminal::host_ssh_profiles::sync_host_ssh_profiles_to_local_terminal_host(
                    &data_dir,
                )
                .await;
            }
            log::info!(
                "ssh_host_profiles_delete: profile {id} (removed={removed}) by device {device_id}"
            );
            to_json(serde_json::json!({ "removed": removed }))
        }

        // ADR-0235 §4: Published public-CA tunnel route (e.g. Microsoft Dev
        // Tunnels `*.devtunnels.ms`) on a Host, persisted in `tunnel-ingress.json`
        // and surfaced in `companion_endpoints.tunnelBaseUrl`.
        "companion_tunnel_route_get" => {
            let data_dir = host.data_dir().map_err(RpcError::internal)?;
            to_json(cognia_companion::tunnel_ingress::load(&data_dir))
        }

        "companion_tunnel_route_set" => {
            let published_url: String = required_aliased(&args, "published_url", "publishedUrl")?;
            let enable_ingress: Option<bool> =
                optional_aliased(&args, "enable_ingress", "enableIngress")?;
            let port: Option<u16> = optional(&args, "port")?;
            let data_dir = host.data_dir().map_err(RpcError::internal)?;
            let saved = cognia_companion::tunnel_ingress::set_published_url(
                &data_dir,
                Some(&published_url),
                enable_ingress,
                port,
            )
            .map_err(RpcError::malformed)?;
            log::info!(
                "companion_tunnel_route_set: route updated by device {device_id} (enabled={}, port={})",
                saved.enabled,
                saved.port
            );
            to_json(saved)
        }

        "companion_tunnel_route_clear" => {
            let data_dir = host.data_dir().map_err(RpcError::internal)?;
            let saved =
                cognia_companion::tunnel_ingress::set_published_url(&data_dir, None, None, None)
                    .map_err(RpcError::internal)?;
            log::info!("companion_tunnel_route_clear: route cleared by device {device_id}");
            to_json(saved)
        }

        // ADR-0245: Per-workspace grants (`files.read`, `files.write`,
        // `sessions.read`) for restricted paired devices.
        "companion_workspace_grants_list" => {
            let target_device: Option<String> = optional_aliased(&args, "device_id", "deviceId")?;
            let resolved_tenant = tenant_id
                .map(str::to_string)
                .unwrap_or_else(crate::command_services::paired_tenant_id);
            to_json(workspace_grants_list(
                host,
                &resolved_tenant,
                target_device.as_deref(),
            )?)
        }

        "companion_workspace_grant_set" => {
            let target_device: String = required_aliased(&args, "device_id", "deviceId")?;
            let workspace_id: String = required_aliased(&args, "workspace_id", "workspaceId")?;
            let capability: String = required(&args, "capability")?;
            let expires_at: Option<i64> = optional_aliased(&args, "expires_at", "expiresAt")?;
            let resolved_tenant = tenant_id
                .map(str::to_string)
                .unwrap_or_else(crate::command_services::paired_tenant_id);
            to_json(workspace_grant_set(
                host,
                &resolved_tenant,
                &target_device,
                &workspace_id,
                &capability,
                expires_at,
                device_id,
            )?)
        }

        "companion_workspace_grant_revoke" => {
            let target_device: String = required_aliased(&args, "device_id", "deviceId")?;
            let workspace_id: String = required_aliased(&args, "workspace_id", "workspaceId")?;
            let capability: String = required(&args, "capability")?;
            let resolved_tenant = tenant_id
                .map(str::to_string)
                .unwrap_or_else(crate::command_services::paired_tenant_id);
            let revoked = workspace_grant_revoke(
                &resolved_tenant,
                &target_device,
                &workspace_id,
                &capability,
                device_id,
            )?;
            to_json(serde_json::json!({ "revoked": revoked }))
        }

        // ADR-0245 §1: the explicit class change of a restricted device.
        "companion_device_promote" => {
            let target_device: String = required_aliased(&args, "device_id", "deviceId")?;
            let resolved_tenant = tenant_id
                .map(str::to_string)
                .unwrap_or_else(crate::command_services::paired_tenant_id);
            to_json(device_promote(&resolved_tenant, &target_device, device_id)?)
        }

        _ => Err(RpcError::unknown_command(name)),
    }
}

// ---------------------------------------------------------------------------
// Workspace grants (ADR-0245): one implementation for the RPC arms a paired
// owner device reaches and the desktop's own IPC shells
// (`src-tauri/src/companion_api/commands.rs`), so the two cannot disagree.
// ---------------------------------------------------------------------------

fn parse_workspace_capability(
    raw: &str,
) -> Result<cognia_companion::device_grants::WorkspaceCapability, (StatusCode, Json<RpcError>)> {
    cognia_companion::device_grants::WorkspaceCapability::parse(raw)
        .ok_or_else(|| RpcError::malformed(format!("unsupported workspace capability: {raw}")))
}

/// Every workspace grant of `tenant_id` (one device's when `target_device` is
/// given), each with its `resourceState`.
pub fn workspace_grants_list(
    host: &dyn crate::rpc_host::RpcHost,
    tenant_id: &str,
    target_device: Option<&str>,
) -> Result<Vec<Value>, (StatusCode, Json<RpcError>)> {
    let store = cognia_companion::security_store::security_store()
        .ok_or_else(|| RpcError::internal("security store unavailable".into()))?;
    let grants = store
        .list_workspace_grants(tenant_id, target_device)
        .map_err(|e| RpcError::internal(e.to_string()))?;
    Ok(workspace_grant_listing(host, tenant_id, grants))
}

/// Grant `capability` (its wire name) and answer the record as the console
/// lists it. `expires_at` (unix seconds) makes it temporary; granting again
/// with a new one renews it.
#[allow(clippy::too_many_arguments)]
pub fn workspace_grant_set(
    host: &dyn crate::rpc_host::RpcHost,
    tenant_id: &str,
    target_device: &str,
    workspace_id: &str,
    capability: &str,
    expires_at: Option<i64>,
    actor_id: &str,
) -> Result<Value, (StatusCode, Json<RpcError>)> {
    let capability = parse_workspace_capability(capability)?;
    let record = set_workspace_grant(
        host,
        tenant_id,
        target_device,
        workspace_id,
        capability,
        expires_at,
        actor_id,
    )?;
    workspace_grant_listing(host, tenant_id, vec![record])
        .pop()
        .ok_or_else(|| RpcError::internal("the granted record could not be listed".into()))
}

/// Revoke `capability` (its wire name); answers whether a live grant ended.
pub fn workspace_grant_revoke(
    tenant_id: &str,
    target_device: &str,
    workspace_id: &str,
    capability: &str,
    actor_id: &str,
) -> Result<bool, (StatusCode, Json<RpcError>)> {
    let capability = parse_workspace_capability(capability)?;
    let store = cognia_companion::security_store::security_store()
        .ok_or_else(|| RpcError::internal("security store unavailable".into()))?;
    let revoked = store
        .revoke_workspace_capability(
            tenant_id,
            target_device,
            workspace_id,
            capability,
            actor_id,
            crate::command_services::unix_time_secs(),
        )
        .map_err(|e| RpcError::malformed(e.to_string()))?;
    if revoked {
        // Nothing the device opened under the grant keeps running on it.
        cognia_companion::device_lifecycle::close_device_streams(target_device);
    }
    Ok(revoked)
}

/// Make a restricted device a Host-level device (ADR-0245 §1): the one write
/// that changes its class, audited `device.class_changed`. Answers what
/// changed.
pub fn device_promote(
    tenant_id: &str,
    target_device: &str,
    actor_id: &str,
) -> Result<cognia_companion::security_store::DeviceClassChange, (StatusCode, Json<RpcError>)> {
    use cognia_companion::security_store::SecurityStoreError;
    if target_device.trim().is_empty() {
        return Err(RpcError::malformed("deviceId is required".into()));
    }
    let store = cognia_companion::security_store::security_store()
        .ok_or_else(|| RpcError::internal("security store unavailable".into()))?;
    cognia_companion::device_lifecycle::promote_restricted_device(
        &store,
        tenant_id,
        actor_id,
        target_device,
        crate::command_services::unix_time_secs(),
    )
    .map_err(|error| match error {
        SecurityStoreError::DeviceNotRestricted => (
            StatusCode::CONFLICT,
            Json(RpcError::new("device_not_restricted", error.to_string())),
        ),
        SecurityStoreError::DeviceUnavailable => (
            StatusCode::NOT_FOUND,
            Json(RpcError::new("device_unavailable", error.to_string())),
        ),
        other => RpcError::internal(other.to_string()),
    })
}

/// Grant `capability` on `workspace_id` to `target_device` (ADR-0245 §2), bound
/// to the directory the Host resolves the id to right now. The one write path
/// for a workspace grant, whichever surface asks.
///
/// The workspace must be one this Host holds for the tenant — its own project
/// root on the desktop, a directory under the headless workspaces root — so a
/// grant can never name an id the Host does not resolve, and it records that
/// directory's identity (`cognia_files::files::workspace_root_identity`): the
/// grant covers that directory, not whatever the id names later.
#[allow(clippy::too_many_arguments)]
fn set_workspace_grant(
    host: &dyn crate::rpc_host::RpcHost,
    tenant_id: &str,
    target_device: &str,
    workspace_id: &str,
    capability: cognia_companion::device_grants::WorkspaceCapability,
    expires_at: Option<i64>,
    actor_id: &str,
) -> Result<cognia_companion::security_store::WorkspaceGrantRecord, (StatusCode, Json<RpcError>)> {
    set_workspace_grant_in(
        &super::source_control::GitWorkspaceSource::for_host(host),
        tenant_id,
        target_device,
        workspace_id,
        capability,
        expires_at,
        actor_id,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn set_workspace_grant_in(
    source: &super::source_control::GitWorkspaceSource,
    tenant_id: &str,
    target_device: &str,
    workspace_id: &str,
    capability: cognia_companion::device_grants::WorkspaceCapability,
    expires_at: Option<i64>,
    actor_id: &str,
) -> Result<cognia_companion::security_store::WorkspaceGrantRecord, (StatusCode, Json<RpcError>)> {
    let store = cognia_companion::security_store::security_store()
        .ok_or_else(|| RpcError::internal("security store unavailable".into()))?;
    let workspace_id = workspace_id.trim();
    let workspace = source
        .list(tenant_id)
        .into_iter()
        .find(|workspace| workspace.workspace_id == workspace_id)
        .ok_or_else(|| {
            RpcError::malformed(format!("this Host holds no workspace `{workspace_id}`"))
        })?;
    let resource_key = cognia_files::files::workspace_root_identity(&workspace.path)
        .map_err(RpcError::malformed)?;
    store
        .grant_workspace_capability(
            tenant_id,
            target_device,
            workspace_id,
            capability,
            &resource_key,
            expires_at,
            actor_id,
            crate::command_services::unix_time_secs(),
        )
        .map_err(|e| RpcError::malformed(e.to_string()))
}

/// Grant records as the device console reads them: each with whether it is in
/// effect on the directory its workspace names now (ADR-0245 §2).
///
/// - `current`: made on that directory;
/// - `stale`: the Host resolves the id to another directory (moved,
///   re-registered, recreated) or the grant predates directory binding — it
///   authorizes nothing until granted again;
/// - `missing`: the Host no longer holds the workspace at all;
/// - `expired`: a temporary grant past its expiry that the sweep has not
///   revoked yet — it authorizes nothing already.
fn workspace_grant_listing(
    host: &dyn crate::rpc_host::RpcHost,
    tenant_id: &str,
    grants: Vec<cognia_companion::security_store::WorkspaceGrantRecord>,
) -> Vec<Value> {
    workspace_grant_listing_in(
        &super::source_control::GitWorkspaceSource::for_host(host),
        tenant_id,
        grants,
    )
}

pub(super) fn workspace_grant_listing_in(
    source: &super::source_control::GitWorkspaceSource,
    tenant_id: &str,
    grants: Vec<cognia_companion::security_store::WorkspaceGrantRecord>,
) -> Vec<Value> {
    let identities: std::collections::HashMap<String, Option<String>> = source
        .list(tenant_id)
        .into_iter()
        .map(|workspace| {
            let identity = cognia_files::files::workspace_root_identity(&workspace.path).ok();
            (workspace.workspace_id, identity)
        })
        .collect();
    let now = crate::command_services::unix_time_secs();
    grants
        .into_iter()
        .map(|grant| {
            let lapsed = grant.expires_at.is_some_and(|expires_at| expires_at <= now);
            let state = match identities.get(&grant.workspace_id) {
                _ if lapsed => "expired",
                None | Some(None) => "missing",
                Some(Some(identity))
                    if grant.resource_key.as_deref() == Some(identity.as_str()) =>
                {
                    "current"
                }
                Some(Some(_)) => "stale",
            };
            let mut value = serde_json::to_value(&grant).unwrap_or(Value::Null);
            if let Value::Object(object) = &mut value {
                object.insert("resourceState".into(), Value::String(state.into()));
                if grant.capability == "sessions.read" {
                    object.insert(
                        "historyScope".into(),
                        Value::String("workspace-text-v1".into()),
                    );
                }
            }
            value
        })
        .collect()
}

/// The folder a trust command is about; a blank one is the caller's mistake.
fn trust_path(args: &Value) -> Result<String, (StatusCode, Json<RpcError>)> {
    let path: String = required(args, "path")?;
    if path.trim().is_empty() {
        return Err(RpcError::malformed("path must name a folder".into()));
    }
    Ok(path)
}

/// The folders a trust list asks about, each named, within the call's limit.
fn trust_paths(args: &Value) -> Result<Vec<String>, (StatusCode, Json<RpcError>)> {
    let paths: Vec<String> = required(args, "paths")?;
    let max = cognia_hooks::commands::TRUST_STATUS_LIST_MAX;
    if paths.len() > max {
        return Err(RpcError::malformed(format!("paths may name at most {max} folders")));
    }
    if paths.iter().any(|path| path.trim().is_empty()) {
        return Err(RpcError::malformed("every path must name a folder".into()));
    }
    Ok(paths)
}

/// No cognia home, an unusable file (which refuses writes so it can't be
/// overwritten) or a failed write: the Host's state, not the request's.
fn trust_refused(message: String) -> (StatusCode, Json<RpcError>) {
    RpcError::internal(message)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every arm here is allowlisted, and every name is on the owner-only
    /// host-admin plane in the manifest: a name that dispatches but is not
    /// declared would 404 remotely, and one declared without `host.admin`
    /// would let a plain paired device reconfigure the Host.
    #[test]
    fn every_host_admin_command_is_known_and_owner_gated() {
        assert!(COMMANDS.contains(&"companion_push_configure_hms"));
        assert!(COMMANDS.contains(&"companion_push_clear_hms"));
        for name in COMMANDS {
            assert!(
                crate::rpc::known_commands().contains(name),
                "{name} is dispatched here but missing from KNOWN_COMMANDS"
            );
            let descriptor = cognia_companion::command_manifest::commands()
                .iter()
                .find(|command| command.name == *name)
                .unwrap_or_else(|| panic!("{name} is not in the command manifest"));
            assert_eq!(
                descriptor.target,
                cognia_companion::command_manifest::CommandTarget::HostAdmin,
                "{name} target"
            );
            assert_eq!(descriptor.capability, "host.admin", "{name} capability");
        }
    }

    #[test]
    fn a_trust_command_without_a_folder_is_malformed() {
        for args in [json!({}), json!({ "path": "  " })] {
            let err = trust_path(&args).expect_err("no folder");
            assert_eq!(err.0, StatusCode::BAD_REQUEST);
        }
        assert_eq!(trust_path(&json!({ "path": "/repo" })).unwrap(), "/repo");
        for args in [
            json!({}),
            json!({ "paths": "/repo" }),
            json!({ "paths": ["/repo", " "] }),
            json!({ "paths": vec!["/repo"; 257] }),
        ] {
            let err = trust_paths(&args).expect_err("not a list of folders");
            assert_eq!(err.0, StatusCode::BAD_REQUEST);
        }
        assert_eq!(trust_paths(&json!({ "paths": ["/a", "/b"] })).unwrap(), ["/a", "/b"]);
    }

    /// A desktop has no brain, so the runtime arms say a headless host is
    /// needed rather than timing out; every refusal keeps its own code.
    #[tokio::test]
    async fn runtime_arms_need_a_headless_host_and_keep_the_brains_codes() {
        // No test in this binary installs a headless runtime.
        let err = brain_runtimes(
            "host_runtime_status",
            cognia_companion::runtime_control::RuntimeControlAction::List,
        )
        .await
        .expect_err("no headless runtime in tests");
        assert_eq!(err.0, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(err.1 .0.code, "headless_host_required");

        for (code, status) in [
            ("invalid_argument", StatusCode::BAD_REQUEST),
            ("runtime_not_found", StatusCode::NOT_FOUND),
            ("runtime_not_restartable", StatusCode::CONFLICT),
            ("runtimes_stopped", StatusCode::CONFLICT),
            ("brain_unavailable", StatusCode::SERVICE_UNAVAILABLE),
            ("brain_timeout", StatusCode::GATEWAY_TIMEOUT),
            ("runtime_control_failed", StatusCode::BAD_GATEWAY),
        ] {
            let (got, body) =
                runtime_control_error(cognia_companion::runtime_control::RuntimeControlError {
                    code: code.to_string(),
                    message: "m".to_string(),
                });
            assert_eq!(got, status, "{code}");
            assert_eq!(body.0.code, code);
        }
    }

    /// Without a signaling hub installed (the test binary never installs
    /// one) the arms that need it answer 503 with a code a client can act on,
    /// not a panic and not an opaque 500.
    #[test]
    fn signaling_arms_report_a_missing_hub_as_unavailable() {
        let err = hub("companion_signaling_status")
            .err()
            .expect("no hub in tests");
        assert_eq!(err.0, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(err.1 .0.code, "signaling_unavailable");
    }

    /// The headless binary publishes the browser plane's bound port through a
    /// process global, which is what the invitation base URL and the
    /// browser-access summary read when there is no desktop server state.
    #[test]
    fn browser_advertised_port_round_trips_through_the_global() {
        cognia_companion::set_browser_advertised_port(27891);
        assert_eq!(cognia_companion::browser_advertised_port(), Some(27891));
        cognia_companion::set_browser_advertised_port(0);
        assert_eq!(cognia_companion::browser_advertised_port(), None);
    }
}
