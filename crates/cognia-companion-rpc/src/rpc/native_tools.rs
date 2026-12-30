//! Companion RPC command handlers for host-local native tools and services.
//!
//! Dispatches requests for native OCR backends, external agent runtime probing,
//! Pi session discovery, skill installation, external bridge management, and MCP control.

use super::*;

pub(super) const COMMANDS: &[&str] = &[
    "ocr_list_native_backends",
    "ocr_list_available_backends",
    "ocr_extract_native",
    "ocr_model_status",
    "ocr_download_model",
    "ocr_cancel_model_download",
    // Which agent runtimes this Host already has. A read of this machine, so it
    // answers here rather than riding the generic renderer bridge the
    // `external_agent_config_*` arms use: the browser asking has no PATH.
    "external_agent_detect_runtimes",
    // Is the bundled Cognia Pi extension the one Cognia shipped? The adapter
    // that asks runs in a renderer, and a browser paired to a Host has no
    // filesystem at all, so the question has to reach the machine the Pi
    // process runs on.
    "resolve_pi_extension",
    // Persisted Pi session headers on the Host's filesystem, needed by paired
    // clients for `listSessions()` and persisted `resumeSession()` checks.
    "list_pi_sessions",
    "skills_scan_native",
    "skills_load_registry",
    "skills_install_native",
    "skills_uninstall_native",
    "skills_catalog_get",
    "skills_bundle_upload_open",
    "skills_bundle_upload_write",
    "skills_bundle_upload_commit",
    "skills_bundle_upload_abort",
    "skills_install_atomic",
    "skills_uninstall",
    "external_bridge_config_get",
    "external_bridge_config_update",
    "external_bridge_client_create",
    "external_bridge_client_list",
    "external_bridge_client_rotate",
    "external_bridge_client_revoke",
    "external_bridge_start",
    "external_bridge_restart",
    "external_bridge_stop",
    "external_bridge_status",
    "external_bridge_relay_enable",
    "external_bridge_relay_disable",
    "host_admin_lease_issue",
    "host_admin_lease_revoke",
    "host_consent_pending",
    "host_consent_respond",
    "mcp_server_start",
    "mcp_server_restart",
    "mcp_server_stop",
    "mcp_server_status",
    "mcp_oauth_status",
    "mcp_oauth_load_entry",
    "mcp_oauth_authenticate",
    "mcp_oauth_refresh",
    "mcp_oauth_clear",
];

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
    let result = match name {
        // ── Native OCR service plane ────────────────────────────────────────
        //
        // Host-neutral through `DispatchHost::ocr_registry()`: both hosts own a
        // `NativeOcrRegistry` (the desktop `.manage()`s one at boot, the headless
        // container installs its compiled backends lazily), and the registry
        // itself already subtracts the OS-bound `apple-vision` /
        // `windows-media-ocr` backends where they cannot run. There is nothing
        // desktop-only about the arms, only about two of the backends.
        "external_agent_detect_runtimes" => {
            to_json(cognia_external_agent::version_probe::detect_runtimes().await)
        }

        // Pi ships no permission prompts of its own, so the extension that
        // applies Cognia's matrix to its native `edit`/`write`/`bash` tools is
        // a precondition for a session, not a diagnostic. Classified
        // `target: "client"` it never reached a Host from a browser: the
        // adapter's own `resolveExtension` swallowed the transport refusal, the
        // verdict stayed undefined, and every Pi session on a companion was
        // refused with "has not been verified on this host" while the Host that
        // would run it held a perfectly good extension.
        "resolve_pi_extension" => {
            let verdict = cognia_sidecar::pi_extension::verify_for_host(host.pi_sidecar_dir());
            if let cognia_sidecar::pi_extension::PiExtensionVerdict::Ok { path, .. } = &verdict {
                cognia_external_agent::sandbox::record_verified_pi_extension(path.as_ref());
            }
            to_json(verdict)
        }

        "list_pi_sessions" => {
            list_pi_sessions_authorized(&args, host, device_id, tenant_id, scope, None)
                .and_then(to_json)
        }

        "ocr_list_native_backends" => {
            let ids = host
                .ocr_registry()
                .await
                .list_ids()
                .await
                .into_iter()
                .map(str::to_string)
                .collect::<Vec<_>>();
            to_json(ids)
        }

        "ocr_list_available_backends" => {
            let ids = host
                .ocr_registry()
                .await
                .available_ids()
                .await
                .into_iter()
                .map(str::to_string)
                .collect::<Vec<_>>();
            to_json(ids)
        }

        "ocr_extract_native" => {
            let payload: cognia_ocr::NativeOcrInvokePayload = required(&args, "payload")?;
            let result = host
                .ocr_registry()
                .await
                .dispatch(&payload)
                .await
                .map_err(|error| RpcError::internal(error.to_string()))?;
            to_json(result)
        }

        "ocr_model_status" => {
            let backend: String = required(&args, "backend")?;
            let variant: Option<String> = optional(&args, "variant")?;
            cognia_ocr::native::ocr_model_status(backend, variant)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }

        "ocr_download_model" => {
            let backend: String = required(&args, "backend")?;
            let variant: Option<String> = optional(&args, "variant")?;
            let request_id: Option<String> = match optional(&args, "requestId")? {
                Some(value) => Some(value),
                None => optional(&args, "request_id")?,
            };
            // Progress delivery is the only host-specific part, and
            // `ocr_progress_emitter()` owns that split; the download itself is
            // the same code on both hosts.
            let result = cognia_ocr::native::ocr_download_model_with_emitter(
                backend,
                variant,
                request_id,
                host.ocr_progress_emitter(),
            )
            .await
            .map_err(RpcError::internal)?;
            to_json(result)
        }

        "ocr_cancel_model_download" => {
            let request_id: String = required_aliased(&args, "request_id", "requestId")?;
            to_json(cognia_ocr::native::ocr_cancel_model_download(request_id))
        }

        // ── Skills ────────────────────────────────────────────────────────────
        "skills_scan_native" => tokio::task::spawn_blocking(skills_native::skills_scan_native)
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(|r| serde_json::to_value(r).map_err(|e| RpcError::internal(e.to_string()))),

        "skills_load_registry" => tokio::task::spawn_blocking(registry::skills_load_registry)
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?
            .map_err(RpcError::internal)
            .and_then(|r| serde_json::to_value(r).map_err(|e| RpcError::internal(e.to_string()))),

        "skills_install_native" => {
            let request: cognia_skills::types::InstallSkillRequest = required(&args, "request")?;
            tokio::task::spawn_blocking(move || install::skills_install_native(request))
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(RpcError::internal)
                .and_then(|r| {
                    serde_json::to_value(r).map_err(|e| RpcError::internal(e.to_string()))
                })
        }

        "skills_uninstall_native" => {
            let dir_name: String = required(&args, "dir_name")?;
            tokio::task::spawn_blocking(move || skills_native::skills_uninstall_native(dir_name))
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(RpcError::internal)
                .and_then(|r| {
                    serde_json::to_value(r).map_err(|e| RpcError::internal(e.to_string()))
                })
        }

        "skills_catalog_get" => {
            let host = host.to_shared();
            tokio::task::spawn_blocking(move || {
                crate::skill_transactions::catalog_get(host.as_ref())
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(skill_transaction_rpc_error)
            .and_then(to_json)
        }

        "skills_bundle_upload_open" => {
            let request: cognia_skills::bundle::BundleUploadOpenRequest =
                required(&args, "request")?;
            let host = host.to_shared();
            let device_id = device_id.to_owned();
            tokio::task::spawn_blocking(move || {
                crate::skill_transactions::upload_open(host.as_ref(), &device_id, request)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(skill_transaction_rpc_error)
            .and_then(to_json)
        }

        "skills_bundle_upload_write" => {
            let handle_id: String = required_aliased(&args, "handle_id", "handleId")?;
            let offset: u64 = required(&args, "offset")?;
            let data_base64: String = required_aliased(&args, "data_base64", "dataBase64")?;
            let chunk_hash: String = required_aliased(&args, "chunk_hash", "chunkHash")?;
            let host = host.to_shared();
            let device_id = device_id.to_owned();
            tokio::task::spawn_blocking(move || {
                crate::skill_transactions::upload_write(
                    host.as_ref(),
                    &device_id,
                    &handle_id,
                    offset,
                    &data_base64,
                    &chunk_hash,
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(skill_transaction_rpc_error)
            .and_then(to_json)
        }

        "skills_bundle_upload_commit" => {
            let handle_id: String = required_aliased(&args, "handle_id", "handleId")?;
            let host = host.to_shared();
            let device_id = device_id.to_owned();
            tokio::task::spawn_blocking(move || {
                crate::skill_transactions::upload_commit(host.as_ref(), &device_id, &handle_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(skill_transaction_rpc_error)?;
            Ok(Value::Null)
        }

        "skills_bundle_upload_abort" => {
            let handle_id: String = required_aliased(&args, "handle_id", "handleId")?;
            let host = host.to_shared();
            let device_id = device_id.to_owned();
            tokio::task::spawn_blocking(move || {
                crate::skill_transactions::upload_abort(host.as_ref(), &device_id, &handle_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(skill_transaction_rpc_error)?;
            Ok(Value::Null)
        }

        "skills_install_atomic" => {
            let handle_id: String = required_aliased(&args, "handle_id", "handleId")?;
            let host = host.to_shared();
            let device_id = device_id.to_owned();
            tokio::task::spawn_blocking(move || {
                crate::skill_transactions::install_atomic(host.as_ref(), &device_id, &handle_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(skill_transaction_rpc_error)
            .and_then(to_json)
        }

        "skills_uninstall" => {
            let target: cognia_skills::install::SkillsTarget = required(&args, "target")?;
            let dir_name: String = required_aliased(&args, "dir_name", "dirName")?;
            let host = host.to_shared();
            tokio::task::spawn_blocking(move || {
                crate::skill_transactions::uninstall(host.as_ref(), target, &dir_name)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(skill_transaction_rpc_error)
            .and_then(to_json)
        }

        "external_bridge_config_get" => {
            let data_dir = host.data_dir().map_err(external_bridge_rpc_error)?;
            tokio::task::spawn_blocking(move || {
                cognia_companion::external_bridge::config_get(&data_dir)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(external_bridge_rpc_error)
            .and_then(to_json)
        }

        "external_bridge_config_update" => {
            let update: cognia_companion::external_bridge::ExternalBridgeConfigUpdate =
                required(&args, "update")?;
            let data_dir = host.data_dir().map_err(external_bridge_rpc_error)?;
            let running = host.mcp_server_status().running;
            let bridge_data_dir = data_dir.clone();
            let updated = tokio::task::spawn_blocking(move || {
                cognia_companion::external_bridge::config_update(&bridge_data_dir, update)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(external_bridge_rpc_error)?;
            if running {
                cognia_companion::external_bridge::set_runtime_state(
                    &data_dir,
                    "degraded",
                    Some("configuration changed; restart required".into()),
                );
            }
            to_json(updated)
        }

        "external_bridge_client_create" => {
            let name: String = required(&args, "name")?;
            let scopes: Vec<String> = required(&args, "scopes")?;
            let expires_at: Option<u64> = optional_aliased(&args, "expires_at", "expiresAt")?;
            let data_dir = host.data_dir().map_err(external_bridge_rpc_error)?;
            let bridge_data_dir = data_dir.clone();
            let created = tokio::task::spawn_blocking(move || {
                cognia_companion::external_bridge::client_create(
                    &bridge_data_dir,
                    name,
                    scopes,
                    expires_at,
                )
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(external_bridge_rpc_error)?;
            sync_external_bridge_verifiers(host, &data_dir).await?;
            to_json(created)
        }

        "external_bridge_client_list" => {
            let data_dir = host.data_dir().map_err(external_bridge_rpc_error)?;
            tokio::task::spawn_blocking(move || {
                cognia_companion::external_bridge::client_list(&data_dir)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(external_bridge_rpc_error)
            .and_then(to_json)
        }

        "external_bridge_client_rotate" => {
            let client_id: String = required_aliased(&args, "client_id", "clientId")?;
            let data_dir = host.data_dir().map_err(external_bridge_rpc_error)?;
            let bridge_data_dir = data_dir.clone();
            let rotated = tokio::task::spawn_blocking(move || {
                cognia_companion::external_bridge::client_rotate(&bridge_data_dir, &client_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(external_bridge_rpc_error)?;
            sync_external_bridge_verifiers(host, &data_dir).await?;
            to_json(rotated)
        }

        "external_bridge_client_revoke" => {
            let client_id: String = required_aliased(&args, "client_id", "clientId")?;
            let data_dir = host.data_dir().map_err(external_bridge_rpc_error)?;
            let bridge_data_dir = data_dir.clone();
            let revoked = tokio::task::spawn_blocking(move || {
                cognia_companion::external_bridge::client_revoke(&bridge_data_dir, &client_id)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(external_bridge_rpc_error)?;
            sync_external_bridge_verifiers(host, &data_dir).await?;
            to_json(revoked)
        }

        "external_bridge_start" => external_bridge_start_for_host(host, false).await,
        "external_bridge_restart" => external_bridge_start_for_host(host, true).await,
        "external_bridge_stop" => {
            let data_dir = host.data_dir().map_err(external_bridge_rpc_error)?;
            cognia_mcp_server::commands::mcp_server_stop_for_state(host.mcp_server())
                .map_err(mcp_server_rpc_error)?;
            cognia_companion::external_bridge::set_runtime_state(&data_dir, "stopped", None);
            Ok(Value::Null)
        }

        "external_bridge_status" => {
            let data_dir = host.data_dir().map_err(external_bridge_rpc_error)?;
            let server_status = host.mcp_server_status();
            tokio::task::spawn_blocking(move || {
                cognia_companion::external_bridge::status(&data_dir, &server_status)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(external_bridge_rpc_error)
            .and_then(to_json)
        }

        "external_bridge_relay_enable" | "external_bridge_relay_disable" => {
            Err(external_bridge_rpc_error(
                "REMOTE_FEATURE_UNSUPPORTED: managed relay is not advertised by this host".into(),
            ))
        }

        "host_admin_lease_issue" => {
            let operations: Vec<String> = required(&args, "operations")?;
            let ttl_seconds: Option<u64> = optional_aliased(&args, "ttl_seconds", "ttlSeconds")?;
            // Set, the lease is for one call of the one operation with these arguments.
            let change: Option<Value> =
                args.get("change").filter(|value| !value.is_null()).cloned();
            if change.is_some() && operations.len() != 1 {
                return Err(RpcError::malformed(
                    "a lease for one change names exactly one operation".into(),
                ));
            }
            let owner_authorized = host_admin_authorized(device_id, tenant_id, scope);

            // `confirmed` is deliberately NOT read from the arguments any more.
            // It was a bool the caller sent and the host checked, which is not
            // a check — the only client wrote `true` unconditionally, and
            // `authorize_approval` special-cased this command so its
            // `approval: interactive` never met a real gate. The confirmation
            // is now something the host obtains; see `host_consent`.
            let confirmed = match scope {
                // Outside the device plane entirely: the loopback service
                // principal IS the Brain plane's authority, and `owner` is the
                // Owner API's DPoP-proved principal. Neither has anyone to ask,
                // and neither can be impersonated by a paired device.
                Some("service") | Some("owner") => true,
                // The tenant's Owner DEVICE is the deployment's trust root, and
                // on `_rpc` it arrives with `scope: "device"` like everyone
                // else. Asking it for someone else's approval is a bootstrap
                // deadlock: a fresh headless deployment has exactly one paired
                // device, and requiring a second one to exist before the first
                // can configure anything means nothing can ever be configured.
                // Asking it to approve ITSELF is the self-attestation this
                // whole change removes. So it is trusted, and every non-Owner
                // device is not — which is also decision L23: configuring a
                // connector is administrator work.
                //
                // One change is different: it stores something that later runs
                // as the owner, and the owner sees it first, on a surface the
                // asking device does not control (ADR-0281).
                _ if change.is_none() && is_owner_device(device_id, tenant_id) => true,
                _ => match &change {
                    Some(change) => cognia_companion::host_consent::take_approved_change(
                        device_id,
                        &operations[0],
                        change,
                    ),
                    None => cognia_companion::host_consent::take_approved(device_id, &operations),
                },
            };

            if !confirmed {
                let ask = match change {
                    Some(change) => cognia_companion::host_consent::request_change(
                        device_id,
                        tenant_id,
                        operations[0].clone(),
                        change,
                    ),
                    None => {
                        cognia_companion::host_consent::request(device_id, tenant_id, operations)
                    }
                };
                host.publish_host_event(
                    cognia_companion::host_consent::CONSENT_CHANNEL,
                    ask.announcement(),
                );
                // 428, and the code travels in the message so a console
                // approver has something to type. The requester retries; the
                // ask is idempotent, so retrying does not queue a second one.
                Err(external_bridge_rpc_error(format!(
                    "REMOTE_CONSENT_REQUIRED: this device needs approval on the host (code {})",
                    ask.code
                )))
            } else {
                match change {
                    Some(change) => cognia_companion::admin_lease::issue_for_change(
                        device_id,
                        operations[0].clone(),
                        change,
                        ttl_seconds,
                        owner_authorized,
                    ),
                    None => cognia_companion::admin_lease::issue(
                        device_id,
                        operations,
                        ttl_seconds,
                        owner_authorized,
                    ),
                }
                .map_err(external_bridge_rpc_error)
                .and_then(to_json)
            }
        }

        "host_admin_lease_revoke" => {
            cognia_companion::admin_lease::revoke_device(device_id);
            // An open ask outlives nothing: a device that just gave up its
            // leases has no business collecting an approval granted for them.
            cognia_companion::host_consent::forget_device(device_id);
            Ok(Value::Null)
        }

        // ── Host escalation consent (ADR-0153) ───────────────────────────────
        //
        // The approver side of `host_admin_lease_issue`. Both arms are host
        // admin work, so both need `host.admin`; NEITHER requires an admin
        // lease, because a lease is the thing being approved and requiring one
        // to grant one is a loop with no entry.
        "host_consent_pending" => {
            if !host_admin_authorized(device_id, tenant_id, scope) {
                return Err(external_bridge_rpc_error(
                    "REMOTE_SCOPE_DENIED: listing escalation requests requires host.admin".into(),
                ));
            }
            let open = cognia_companion::host_consent::pending();
            // A device is shown only what it may answer. The self-approval rule
            // lives in `host_consent::resolve`, but a list that included the
            // caller's own ask would offer an action the host is about to
            // refuse — and on the requesting device that row is the one the
            // operator is most likely to tap.
            let visible: Vec<_> = match scope {
                Some("service") | Some("owner") => open,
                _ => open
                    .into_iter()
                    .filter(|entry| entry.device_id != device_id)
                    .collect(),
            };
            to_json(visible)
        }

        "host_consent_respond" => {
            if !host_admin_authorized(device_id, tenant_id, scope) {
                return Err(external_bridge_rpc_error(
                    "REMOTE_SCOPE_DENIED: answering an escalation request requires host.admin"
                        .into(),
                ));
            }
            let request_id: String = required_aliased(&args, "request_id", "requestId")?;
            let approve: bool = required(&args, "approve")?;
            // A device answers as itself so it cannot answer for itself; the
            // desktop operator and the host console answer as the host.
            let approver = match scope {
                Some("service") | Some("owner") => cognia_companion::host_consent::Approver::Host,
                _ => cognia_companion::host_consent::Approver::Device(device_id),
            };
            let answered = cognia_companion::host_consent::resolve(&request_id, approve, approver)
                .map_err(external_bridge_rpc_error)?;
            // Same channel as the ask: an approver surface elsewhere needs to
            // drop the row it is still showing.
            host.publish_host_event(
                cognia_companion::host_consent::CONSENT_CHANNEL,
                answered.announcement(),
            );
            to_json(answered)
        }

        // ── MCP server ────────────────────────────────────────────────────────
        "mcp_server_start" | "mcp_server_restart" => {
            let port: u16 = required(&args, "port")?;
            let token: String = required(&args, "token")?;
            let settings_json: String = required_aliased(&args, "settings_json", "settingsJson")?;
            if name == "mcp_server_restart" {
                cognia_mcp_server::commands::mcp_server_stop_for_state(host.mcp_server())
                    .map_err(mcp_server_rpc_error)?;
            }
            // Same resolver the settings snippet reads, so the path we spawn
            // and the path we tell the user to paste cannot diverge — they
            // did, and neither existed.
            let sidecar_path = host.mcp_sidecar_path().ok_or_else(|| {
                RpcError::internal(
                    "External Bridge MCP sidecar is not installed (expected \
                     sidecar/cognia-mcp.mjs in the app resources)"
                        .to_string(),
                )
            })?;
            cognia_mcp_server::commands::mcp_server_start_for_state(
                host.mcp_server(),
                port,
                token,
                settings_json,
                sidecar_path.to_string_lossy().into_owned(),
                host.mcp_automation_binding(),
                Some(host.mcp_orchestration_sink()),
            )
            .await
            .map(|bound| json!(bound))
            .map_err(mcp_server_rpc_error)
        }
        "mcp_server_stop" => {
            cognia_mcp_server::commands::mcp_server_stop_for_state(host.mcp_server())
                .map(|_| Value::Null)
                .map_err(mcp_server_rpc_error)
        }
        "mcp_server_status" => {
            let status = host.mcp_server_status();
            serde_json::to_value(status).map_err(|e| RpcError::internal(e.to_string()))
        }
        "mcp_oauth_status" => {
            let tenant_id = tenant_id.ok_or_else(|| {
                RpcError::forbidden("MCP OAuth requires an account-bound service principal")
            })?;
            let server_name: String = required_aliased(&args, "server_name", "serverName")?;
            crate::mcp_oauth::headless_status(tenant_id, &server_name)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "mcp_oauth_load_entry" => {
            let tenant_id = tenant_id.ok_or_else(|| {
                RpcError::forbidden("MCP OAuth requires an account-bound service principal")
            })?;
            let server_name: String = required_aliased(&args, "server_name", "serverName")?;
            crate::mcp_oauth::headless_load_entry(tenant_id, &server_name)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "mcp_oauth_authenticate" => {
            let tenant_id = tenant_id.ok_or_else(|| {
                RpcError::forbidden("MCP OAuth requires an account-bound service principal")
            })?;
            let server_name: String = required_aliased(&args, "server_name", "serverName")?;
            let server: Value = required(&args, "server")?;
            crate::mcp_oauth::headless_authenticate(tenant_id, &server_name, server)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "mcp_oauth_refresh" => {
            let tenant_id = tenant_id.ok_or_else(|| {
                RpcError::forbidden("MCP OAuth requires an account-bound service principal")
            })?;
            let server_name: String = required_aliased(&args, "server_name", "serverName")?;
            let server: Value = required(&args, "server")?;
            crate::mcp_oauth::headless_refresh(tenant_id, &server_name, server)
                .await
                .map_err(RpcError::internal)
                .and_then(to_json)
        }
        "mcp_oauth_clear" => {
            let tenant_id = tenant_id.ok_or_else(|| {
                RpcError::forbidden("MCP OAuth requires an account-bound service principal")
            })?;
            let server_name: String = required_aliased(&args, "server_name", "serverName")?;
            crate::mcp_oauth::headless_clear(tenant_id, &server_name)
                .await
                .map(|_| Value::Null)
                .map_err(RpcError::internal)
        }
        unknown => Err(RpcError::unknown_command(unknown)),
    };
    result
}

/// Whether this caller may act as a host administrator.
///
/// `owner` and `service` are off the device plane — the desktop operator and
/// the loopback console — so they pass without a capability lookup. Everyone
/// else is a paired device and needs `host.admin` granted to it explicitly,
/// which is what keeps a multi-tenant member device out of the escalation path
/// entirely (decision L23).
fn host_admin_authorized(device_id: &str, tenant_id: Option<&str>, scope: Option<&str>) -> bool {
    if scope == Some("owner") || cognia_companion::jwt::is_service_scope(scope) {
        return true;
    }
    tenant_id
        .zip(cognia_companion::security_store::security_store())
        .is_some_and(|(tenant_id, security)| {
            security
                .has_capability(tenant_id, device_id, "host.admin")
                .unwrap_or(false)
        })
}

/// Whether this caller is the tenant's Owner device.
///
/// Separate from [`host_admin_authorized`] on purpose: `host.admin` is a
/// capability an Owner may grant to a member, and a member holding it still
/// needs someone to approve its escalations. Only the Owner is the root.
fn is_owner_device(device_id: &str, tenant_id: Option<&str>) -> bool {
    tenant_id
        .zip(cognia_companion::security_store::security_store())
        .is_some_and(|(tenant_id, security)| {
            security
                .is_owner_device(tenant_id, device_id)
                .unwrap_or(false)
        })
}

fn canonical_or_clean_path(raw: &str) -> Option<std::path::PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = std::path::PathBuf::from(trimmed);
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return None;
    }
    Some(std::fs::canonicalize(&path).unwrap_or(path))
}

fn path_within_any(path: &std::path::Path, roots: &[std::path::PathBuf]) -> bool {
    roots
        .iter()
        .any(|root| path == root || path.starts_with(root))
}

/// Resolve the workspace roots this caller is authorized to inspect Pi sessions
/// for, plus whether the caller is a restricted device (ADR-0245) whose raw
/// Host paths must stay redacted.
fn authorized_pi_workspace_roots(
    host: &dyn crate::rpc_host::RpcHost,
    device_id: &str,
    tenant_id: Option<&str>,
    scope: Option<&str>,
) -> Result<(Vec<std::path::PathBuf>, bool), (StatusCode, Json<RpcError>)> {
    let is_service = cognia_companion::jwt::is_service_scope(scope);
    if !is_service && tenant_id.is_none() {
        return Err(RpcError::forbidden(
            "remote Pi session listing requires an account-bound device token",
        ));
    }

    let source = super::source_control::GitWorkspaceSource::for_host(host);
    if !is_service {
        if let (Some(account_id), Some(store)) = (
            tenant_id,
            cognia_companion::security_store::security_store(),
        ) {
            if store
                .is_restricted_device(account_id, device_id)
                .map_err(|error| RpcError::internal(error.to_string()))?
            {
                let grants = store
                    .list_workspace_grants(account_id, Some(device_id))
                    .map_err(|error| RpcError::internal(error.to_string()))?;
                let granted_ids: std::collections::HashSet<String> =
                    super::filesystem::granted_workspaces(&source, account_id, &grants)
                        .into_iter()
                        .map(|ws| ws.workspace_id)
                        .collect();
                let roots = source
                    .list(account_id)
                    .into_iter()
                    .filter(|ws| granted_ids.contains(&ws.workspace_id))
                    .filter_map(|ws| canonical_or_clean_path(&ws.path))
                    .collect();
                return Ok((roots, true));
            }
        }
    }

    if let Some(services) = host.headless() {
        let roots = services
            .spawn_policy
            .validate_workspace_root(".")
            .ok()
            .and_then(|root| canonical_or_clean_path(&root))
            .into_iter()
            .collect();
        return Ok((roots, false));
    }

    let Some(account_id) = tenant_id else {
        return Ok((Vec::new(), false));
    };
    let roots = source
        .list(account_id)
        .into_iter()
        .filter_map(|ws| canonical_or_clean_path(&ws.path))
        .collect();
    Ok((roots, false))
}

fn filter_pi_sessions_for_roots(
    records: Vec<cognia_agents::pi_sessions::PiSessionRecord>,
    authorized_roots: &[std::path::PathBuf],
    redact_cwd: bool,
) -> Vec<cognia_agents::pi_sessions::PiSessionRecord> {
    records
        .into_iter()
        .filter_map(|mut record| {
            let cwd = record.cwd.as_deref()?;
            let resolved = canonical_or_clean_path(cwd)?;
            if !path_within_any(&resolved, authorized_roots) {
                return None;
            }
            if redact_cwd {
                record.cwd = None;
            }
            Some(record)
        })
        .collect()
}

fn list_pi_sessions_authorized(
    args: &Value,
    host: &dyn crate::rpc_host::RpcHost,
    device_id: &str,
    tenant_id: Option<&str>,
    scope: Option<&str>,
    sessions_root_override: Option<&std::path::Path>,
) -> Result<Vec<cognia_agents::pi_sessions::PiSessionRecord>, (StatusCode, Json<RpcError>)> {
    // Remote callers must never point the Host at arbitrary filesystem directories.
    // The Host always resolves Pi's session store from its own managed config.
    for key in ["agentDir", "agent_dir", "sessionDir", "session_dir"] {
        if optional::<String>(args, key)?.is_some_and(|value| !value.trim().is_empty()) {
            return Err(RpcError::forbidden(
                "remote Pi session listing cannot override host session directories",
            ));
        }
    }

    let (authorized_roots, redact_cwd) =
        authorized_pi_workspace_roots(host, device_id, tenant_id, scope)?;

    let workspace_id: Option<String> =
        optional::<String>(args, "workspaceId")?.filter(|value| !value.trim().is_empty());
    let requested_cwd: Option<String> =
        optional::<String>(args, "cwd")?.filter(|value| !value.trim().is_empty());
    if workspace_id.is_some() && requested_cwd.is_some() {
        return Err(RpcError::malformed(
            "name either `workspaceId` or `cwd`, not both".into(),
        ));
    }

    let effective_cwd: Option<String> = if workspace_id.is_some() {
        let source = super::source_control::GitWorkspaceSource::for_host(host);
        let resolved_str = super::filesystem::workspace_root_for_id(&source, tenant_id, args)?
            .ok_or_else(|| RpcError::forbidden("Pi session workspace is not authorized"))?;
        let Some(resolved_path) = canonical_or_clean_path(&resolved_str) else {
            return Err(RpcError::forbidden("Pi session workspace is not authorized"));
        };
        if !path_within_any(&resolved_path, &authorized_roots) {
            return Err(RpcError::forbidden(
                "Pi session workspace is not authorized for this account or device",
            ));
        }
        Some(resolved_str)
    } else if let Some(cwd) = requested_cwd {
        let Some(resolved_path) = canonical_or_clean_path(&cwd) else {
            return Err(RpcError::forbidden(
                "requested Pi session workspace is not authorized for this account or device",
            ));
        };
        if !path_within_any(&resolved_path, &authorized_roots) {
            return Err(RpcError::forbidden(
                "requested Pi session workspace is not authorized for this account or device",
            ));
        }
        Some(resolved_path.to_string_lossy().into_owned())
    } else {
        if authorized_roots.is_empty() {
            return Ok(Vec::new());
        }
        None
    };

    let records = match sessions_root_override {
        Some(root) => cognia_agents::pi_sessions::list_in_sessions_root_checked(
            root,
            effective_cwd.as_deref(),
        ),
        None => cognia_agents::pi_sessions::list_pi_sessions_for_host(
            effective_cwd.as_deref(),
            None,
            None,
        ),
    }
    .map_err(RpcError::malformed)?;

    Ok(filter_pi_sessions_for_roots(
        records,
        &authorized_roots,
        redact_cwd,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::headless::HeadlessServices;
    use cognia_external_agent::presets::SpawnPolicy;
    use serde_json::json;

    fn write_pi_session(root: &std::path::Path, cwd: &str, id: &str, name: &str) {
        let dir = root.join(cognia_agents::pi_sessions::pi_session_dir_name(cwd));
        std::fs::create_dir_all(&dir).expect("mkdir session dir");
        std::fs::write(
            dir.join(format!("{id}.jsonl")),
            format!(
                "{{\"type\":\"session\",\"version\":3,\"id\":\"{id}\",\"timestamp\":\"2026-01-01T00:00:00.000Z\",\"cwd\":{}}}\n{{\"type\":\"session_info\",\"id\":\"info\",\"parentId\":null,\"name\":{}}}\n",
                serde_json::to_string(cwd).expect("cwd json"),
                serde_json::to_string(name).expect("name json"),
            ),
        )
        .expect("write session");
    }

    fn test_headless_host(workspaces_root: &std::path::Path) -> std::sync::Arc<HeadlessServices> {
        use crate::sidecar_runtime::HeadlessSidecarHost;
        let plugins_dir = workspaces_root.join(".plugins");
        std::fs::create_dir_all(&plugins_dir).expect("mkdir plugins");
        let event_bus = cognia_companion::event_bus::EventBus::new();
        let api_keys = cognia_secrets::api_key::ApiKeyState::new();
        let sidecar_host = std::sync::Arc::new(HeadlessSidecarHost::new(
            std::path::PathBuf::from("missing.mjs"),
            std::sync::Arc::clone(&event_bus),
            api_keys.clone(),
        ));
        HeadlessServices::new(
            sidecar_host,
            api_keys,
            event_bus,
            SpawnPolicy::new(workspaces_root.to_path_buf(), true),
            plugins_dir,
        )
        .expect("headless services")
    }

    #[test]
    fn command_family_is_non_empty_and_unique() {
        assert!(!COMMANDS.is_empty());
        assert!(COMMANDS.contains(&"resolve_pi_extension"));
        assert!(COMMANDS.contains(&"list_pi_sessions"));
        let unique: std::collections::HashSet<_> = COMMANDS.iter().copied().collect();
        assert_eq!(unique.len(), COMMANDS.len());
    }

    #[test]
    fn list_pi_sessions_rejects_caller_supplied_session_directories() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let ws = tmp.path().join("workspaces");
        std::fs::create_dir_all(&ws).expect("mkdir ws");
        let host = test_headless_host(&ws);
        for key in ["agentDir", "agent_dir", "sessionDir", "session_dir"] {
            let err = list_pi_sessions_authorized(
                &json!({ key: "/tmp/attacker-pi" }),
                &host,
                "dev-1",
                Some("acct-a"),
                Some("owner"),
                Some(tmp.path()),
            )
            .expect_err("caller directory override must be rejected");
            assert_eq!(err.0, StatusCode::FORBIDDEN, "{key}");
        }
    }

    #[test]
    fn list_pi_sessions_requires_account_bound_token_for_remote_devices() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let ws = tmp.path().join("workspaces");
        std::fs::create_dir_all(&ws).expect("mkdir ws");
        let host = test_headless_host(&ws);
        let err = list_pi_sessions_authorized(
            &json!({}),
            &host,
            "dev-1",
            None,
            Some("device"),
            Some(tmp.path()),
        )
        .expect_err("unbound device must be rejected");
        assert_eq!(err.0, StatusCode::FORBIDDEN);
    }

    #[test]
    fn list_pi_sessions_filters_to_authorized_workspaces_and_rejects_foreign_cwd() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let sessions_root = tmp.path().join("pi-sessions");
        let ws_root = tmp.path().join("workspaces");
        let allowed_proj = ws_root.join("alpha");
        let foreign_proj = tmp.path().join("other-account-proj");
        std::fs::create_dir_all(&allowed_proj).expect("mkdir allowed");
        std::fs::create_dir_all(&foreign_proj).expect("mkdir foreign");
        let allowed_canon = std::fs::canonicalize(&allowed_proj).expect("canon allowed");
        let foreign_canon = std::fs::canonicalize(&foreign_proj).expect("canon foreign");

        write_pi_session(
            &sessions_root,
            &allowed_canon.to_string_lossy(),
            "sess-allowed",
            "Allowed",
        );
        write_pi_session(
            &sessions_root,
            &foreign_canon.to_string_lossy(),
            "sess-foreign",
            "Foreign",
        );
        // Session with no cwd must never leak.
        let orphan_dir = sessions_root.join("--orphan--");
        std::fs::create_dir_all(&orphan_dir).expect("mkdir orphan");
        std::fs::write(
            orphan_dir.join("orphan.jsonl"),
            "{\"type\":\"session\",\"version\":3,\"id\":\"sess-orphan\"}\n",
        )
        .expect("write orphan");

        let host = test_headless_host(&ws_root);

        // Unfiltered request only returns sessions inside authorized workspace roots.
        let listed = list_pi_sessions_authorized(
            &json!({}),
            &host,
            "dev-1",
            Some("acct-a"),
            Some("owner"),
            Some(&sessions_root),
        )
        .expect("authorized list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "sess-allowed");

        // Requesting a foreign cwd is rejected with 403.
        let err = list_pi_sessions_authorized(
            &json!({ "cwd": foreign_canon.to_string_lossy() }),
            &host,
            "dev-1",
            Some("acct-a"),
            Some("owner"),
            Some(&sessions_root),
        )
        .expect_err("foreign cwd must be rejected");
        assert_eq!(err.0, StatusCode::FORBIDDEN);

        // Requesting an authorized cwd succeeds and returns only matching sessions.
        let scoped = list_pi_sessions_authorized(
            &json!({ "cwd": allowed_canon.to_string_lossy() }),
            &host,
            "dev-1",
            Some("acct-a"),
            Some("owner"),
            Some(&sessions_root),
        )
        .expect("scoped list");
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].id, "sess-allowed");
    }

    #[test]
    fn filter_pi_sessions_for_roots_redacts_cwd_when_requested_and_rejects_prefix_spoof() {
        let roots = vec![std::path::PathBuf::from("/workspaces/alpha")];
        let records = vec![
            cognia_agents::pi_sessions::PiSessionRecord {
                id: "inside".into(),
                cwd: Some("/workspaces/alpha/sub".into()),
                name: Some("Inside".into()),
                created_at: None,
                updated_at: None,
            },
            cognia_agents::pi_sessions::PiSessionRecord {
                id: "spoof".into(),
                cwd: Some("/workspaces/alpha-secret".into()),
                name: Some("Spoof".into()),
                created_at: None,
                updated_at: None,
            },
            cognia_agents::pi_sessions::PiSessionRecord {
                id: "none".into(),
                cwd: None,
                name: None,
                created_at: None,
                updated_at: None,
            },
        ];

        let filtered = filter_pi_sessions_for_roots(records, &roots, true);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "inside");
        assert_eq!(filtered[0].cwd, None);
    }
}
