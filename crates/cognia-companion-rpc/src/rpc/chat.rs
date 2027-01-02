//! Companion RPC command handlers for chat sessions, agent control, and host config.
//!
//! Dispatches paired-device requests for agent turns, session control, sidecar
//! credentials, agent configuration files, and secret-store operations.

use super::*;

pub(super) const COMMANDS: &[&str] = &[
    "person_model_ticket_mint",
    "person_model_title_complete",
    "person_agent_policy_get",
    "person_agent_usage_get",
    "person_agent_lease_prepare",
    // ADR-0090 canonical names.
    "agent_send",
    "agent_interrupt",
    "agent_compact",
    "agent_close_session",
    "agent_resolve_permission",
    "claude_restore",
    "claude_set_mode",
    // Sidecar round-trips a paired device drives on the host's own agent
    // runtime: live `Query` control (setModel, context usage, MCP status) and
    // the session-level SDK functions (transcripts on disk). Both reply on
    // `claude://message`, to the asking device alone.
    "claude_session_control",
    "agent_session_api",
    "agent_tool_host_control",
    "agent_host_feature_call",
    "agent_host_feature_abort",
    "claude_plugin_tool_response",
    "claude_tool_result_decision",
    "claude_protocol_adapter_message",
    "claude_sidecar_status",
    "claude_set_oauth_bearer",
    "claude_set_api_key",
    "claude_set_provider_env",
    "claude_has_api_key",
    "claude_has_oauth_bearer",
    "claude_restart_sidecar",
    "read_agent_config",
    "agent_vendor_roots",
    "read_project_mcp_config",
    "write_agent_config",
    "secret_store_get",
    "secret_store_set",
    "secret_store_delete",
];

pub(super) const PERSON_ONLY_COMMANDS: &[&str] = &[
    "person_model_ticket_mint",
    "person_model_title_complete",
    "person_agent_lease_prepare",
    "person_agent_policy_get",
    "person_agent_usage_get",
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
    if scope != Some("person-brain") && !PERSON_ONLY_COMMANDS.contains(&name) {
        cognia_companion::person_chat::person_claim_operator_control_args(&args)
            .map_err(crate::person_model::person_partition_refusal)?;
    }
    let result = match name {
        "person_agent_policy_get" => {
            crate::person_execution::person_agent_policy_get(args, scope, tenant_id, host).await
        }
        "person_agent_usage_get" => {
            crate::person_execution::person_agent_usage_get(args, scope, tenant_id, host).await
        }
        "person_agent_lease_prepare" => {
            crate::person_execution::person_agent_lease_prepare(args, scope, tenant_id, state, host)
                .await
        }
        "person_model_ticket_mint" => {
            crate::person_model::person_model_ticket_mint(args, scope, tenant_id, state, host).await
        }
        "person_model_title_complete" => {
            crate::person_model::person_model_title_complete(args, scope, tenant_id, state, host)
                .await
        }
        // ── Chat session ─────────────────────────────────────────────────────

        // The chat-session arms are host-generic (ADR-0059 R7): the sidecar
        // state + host resolve from either the Tauri app or the headless
        // services registry, so a cloud cognia-server executes chat turns.
        // The send carries the frozen execution-spec skew guard the desktop
        // `agent_send` command applies, and the caller's idempotency key.
        "agent_send" => {
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            let prompt: Value = required(&args, "prompt")?;
            let options: Option<claude_commands::SendOptions> = optional(&args, "options")?;
            let command_id: Option<String> = optional_aliased(&args, "command_id", "commandId")?;
            // The client's id for the user message this turn sends, so the
            // Host's copy of the transcript keeps the row the client shows.
            let message_id: Option<String> = optional_aliased(&args, "message_id", "messageId")?;
            if let Some(execution) = options
                .as_ref()
                .filter(|_| scope != Some("person-brain"))
                .and_then(|o| o.extra.get("execution"))
            {
                if !claude_commands::execution_spec_is_acceptable(execution) {
                    return Err(RpcError::malformed(
                        "agent_send: malformed execution spec (specVersion/runtimeAdapter)".into(),
                    ));
                }
            }
            let caller = SendCaller {
                device_id,
                tenant_id,
                scope,
            };
            send_arm(
                state, host, caller, session_id, prompt, options, command_id, message_id,
            )
            .await
        }

        "agent_interrupt" => {
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            let person = if scope == Some("person-brain") {
                Some(
                    cognia_companion::person_partition::current()
                        .filter(|person| Some(person.local_account_id.as_str()) == tenant_id)
                        .ok_or_else(crate::person_model::person_forbidden)?,
                )
            } else {
                None
            };
            cognia_companion::person_chat::PERSON_SESSIONS
                .check(&session_id, person.as_ref())
                .map_err(crate::person_model::person_partition_refusal)?;
            let command_id: Option<String> = optional_aliased(&args, "command_id", "commandId")?;
            // A turn still being admitted is not in the sidecar yet, which may
            // not even run: the interrupt cannot stop it there and may fail.
            let stopped = cognia_companion::paired_turn::stop_admissions(&session_id);
            match claude_commands::claude_interrupt_impl_with_id(
                &host.sidecar_state(),
                session_id,
                command_id,
            )
            .await
            {
                Err(error) if !stopped => Err(RpcError::internal(error)),
                _ => Ok(Value::Null),
            }
        }

        // Live SDK `Query` control on a running session. Until now the manifest
        // declared this `target: client`, so a phone's model picker was refused
        // by its own transport before any request left the device, while the
        // host's sidecar could have answered it exactly as it answers the
        // desktop webview: the frame goes down stdin, and the correlated
        // `control_response` comes back on `claude://message`, which both hosts
        // publish to the companion event bus for the device named here. The
        // method allowlist is checked here so an unknown method is a 400 and
        // never reaches stdin (the shared body checks it again).
        "claude_session_control" => {
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            let request_id: String = required_aliased(&args, "request_id", "requestId")?;
            let method: String = required(&args, "method")?;
            let params: Option<Value> = optional(&args, "params")?;
            let command_id: Option<String> = optional_aliased(&args, "command_id", "commandId")?;
            if !claude_commands::is_allowed_control_method(&method) {
                return Err(RpcError::malformed(format!(
                    "claude_session_control: unsupported control method: {method}"
                )));
            }
            let asker = asking_device(state, device_id, &session_id);
            claude_commands::claude_session_control_impl(
                &host.sidecar_state(),
                session_id,
                request_id,
                method,
                params,
                command_id,
                Some(asker),
            )
            .await
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }

        // Session-level SDK functions (list / fork / rename / delete transcripts
        // in the SessionStore). Same round-trip as the control arm, answered by
        // a `session_api_response`. This one spawns the sidecar if it is cold,
        // through the host's own supervisor, which is why the arm hands the
        // shared body `host.sidecar_host()` and not just the state.
        "agent_session_api" => {
            let request_id: String = required_aliased(&args, "request_id", "requestId")?;
            let method: String = required(&args, "method")?;
            let params: Option<Value> = optional(&args, "params")?;
            let send_options: Option<Value> =
                optional_aliased(&args, "send_options", "sendOptions")?;
            if !claude_commands::is_allowed_session_api_method(&method) {
                return Err(RpcError::malformed(format!(
                    "agent_session_api: unsupported session api method: {method}"
                )));
            }
            claude_commands::agent_session_api_impl(
                host.sidecar_host(),
                host.sidecar_state(),
                request_id,
                method,
                params,
                send_options,
                Some(asking_device(state, device_id, "")),
            )
            .await
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }

        "agent_tool_host_control" => {
            let request: Value = required(&args, "request")?;
            let owner = request
                .pointer("/toolHost/ownerSessionId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let context = asking_device(state, device_id, owner);
            claude_commands::remote_tool_host_control_impl(
                host.sidecar_host(),
                host.sidecar_state(),
                request,
                device_id,
                context,
            )
            .await
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }

        // The Host's own runtime (service scope alone gets here), which asks for
        // what a desktop asks its own sidecar for: any operation, its settings
        // hooks on a tool host. Its frames go to it and to no paired device.
        "agent_host_feature_call" => {
            let request: Value = required(&args, "request")?;
            let owner = request
                .pointer("/toolHost/ownerSessionId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let context = asking_device(state, device_id, owner);
            claude_commands::host_feature_call_impl(
                host.sidecar_host(),
                host.sidecar_state(),
                request,
                context,
            )
            .await
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }

        "agent_host_feature_abort" => {
            let request_id: String = required_aliased(&args, "request_id", "requestId")?;
            claude_commands::feature_abort_impl(host.sidecar_state(), request_id)
                .await
                .map(|_| Value::Null)
                .map_err(RpcError::internal)
        }

        "agent_compact" => {
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            let focus: Option<String> = optional(&args, "focus")?;
            let command_id: Option<String> = optional_aliased(&args, "command_id", "commandId")?;
            claude_commands::claude_compact_impl_with_id(
                &host.sidecar_state(),
                session_id,
                focus,
                command_id,
            )
            .await
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }

        "claude_restore" => {
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            let messages: Value = required(&args, "messages")?;
            claude_commands::claude_restore_impl(&host.sidecar_state(), session_id, messages)
                .await
                .map(|_| Value::Null)
                .map_err(RpcError::internal)
        }

        "claude_set_mode" => {
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            let mode: String = required(&args, "mode")?;
            // Forward the correlation id just like the desktop command so the
            // caller can match the sidecar acknowledgement to this request.
            let command_id: Option<String> = optional_aliased(&args, "command_id", "commandId")?;
            claude_commands::claude_set_mode_impl_with_id(
                &host.sidecar_state(),
                session_id,
                mode,
                command_id,
            )
            .await
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }

        "agent_resolve_permission" => {
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            let request_id: String = required_aliased(&args, "request_id", "requestId")?;
            let decision: String = required(&args, "decision")?;
            let message: Option<String> = optional(&args, "message")?;
            let updated_input: Option<Value> =
                optional_aliased(&args, "updated_input", "updatedInput")?;
            let command_id: Option<String> = optional_aliased(&args, "command_id", "commandId")?;
            let interrupt: Option<bool> = optional(&args, "interrupt")?;
            let context: Option<cognia_companion::remote_execution::RemoteExecutionContext> =
                optional_aliased(&args, "remote_execution_context", "remoteExecutionContext")?;
            authorize_approval(context.as_ref(), device_id, scope, &session_id, &request_id)?;
            claude_commands::claude_approve_impl_with_id(
                &host.sidecar_state(),
                session_id,
                request_id,
                decision,
                message,
                updated_input,
                command_id,
                interrupt,
            )
            .await
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }

        "agent_close_session" => {
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            if scope == Some("person-brain") {
                // A first turn closes a session nothing has bound yet; only
                // another owner's session is refused (check_existing semantics).
                let person = cognia_companion::person_partition::current()
                    .filter(|person| Some(person.local_account_id.as_str()) == tenant_id)
                    .ok_or_else(crate::person_model::person_forbidden)?;
                cognia_companion::person_chat::person_check_session_args(&args, Some(&person))
                    .map_err(crate::person_model::person_partition_refusal)?;
            }
            let command_id: Option<String> = optional_aliased(&args, "command_id", "commandId")?;
            let closed = claude_commands::claude_close_session_impl_with_id(
                &host.sidecar_state(),
                session_id.clone(),
                command_id,
            )
            .await;
            cognia_jobs::host::conversation_closed(&session_id);
            closed.map(|_| Value::Null).map_err(RpcError::internal)
        }

        "claude_plugin_tool_response" => {
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            let tool_use_id: String = required_aliased(&args, "tool_use_id", "toolUseId")?;
            let context: cognia_companion::remote_execution::RemoteExecutionContext =
                required_aliased(&args, "remote_execution_context", "remoteExecutionContext")?;
            consume_tool_answer(&context, device_id, scope, &session_id, &tool_use_id)
                .map_err(remote_context_error)?;
            let result: Option<Value> = optional(&args, "result")?;
            let error: Option<String> = optional(&args, "error")?;
            claude_commands::claude_plugin_tool_response_impl(
                &host.sidecar_state(),
                session_id,
                tool_use_id,
                result,
                error,
            )
            .await
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }

        "claude_tool_result_decision" => {
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            let review_id: String = required_aliased(&args, "review_id", "reviewId")?;
            let context: cognia_companion::remote_execution::RemoteExecutionContext =
                required_aliased(&args, "remote_execution_context", "remoteExecutionContext")?;
            cognia_companion::remote_execution::global()
                .validate_and_consume(&context, device_id, &session_id, &review_id, unix_time_ms())
                .map_err(remote_context_error)?;
            let updated_tool_output: Option<Value> = args
                .get("updated_tool_output")
                .or_else(|| args.get("updatedToolOutput"))
                .cloned();
            claude_commands::claude_tool_result_decision_impl(
                &host.sidecar_state(),
                session_id,
                review_id,
                updated_tool_output,
            )
            .await
            .map(|_| Value::Null)
            .map_err(RpcError::internal)
        }

        "claude_protocol_adapter_message" => {
            let message: Value = required(&args, "message")?;
            let context: cognia_companion::remote_execution::RemoteExecutionContext =
                required_aliased(&args, "remote_execution_context", "remoteExecutionContext")?;
            let session_id: String = required_aliased(&args, "session_id", "sessionId")?;
            let exec_id = message
                .get("execId")
                .or_else(|| message.get("exec_id"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    RpcError::malformed(
                        "claude_protocol_adapter_message.message.execId is required".into(),
                    )
                })?;
            let message_id = message
                .get("messageId")
                .or_else(|| message.get("message_id"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    RpcError::malformed(
                        "claude_protocol_adapter_message.message.messageId is required".into(),
                    )
                })?;
            let terminal = matches!(
                message.get("type").and_then(Value::as_str),
                Some("protocol_adapter_done" | "protocol_adapter_error")
            );
            cognia_companion::remote_execution::global()
                .validate_pending_message(
                    &context,
                    device_id,
                    &session_id,
                    exec_id,
                    message_id,
                    terminal,
                    unix_time_ms(),
                )
                .map_err(remote_context_error)?;
            claude_commands::claude_protocol_adapter_message_impl(&host.sidecar_state(), message)
                .await
                .map(|_| Value::Null)
                .map_err(RpcError::internal)
        }

        "claude_sidecar_status" => {
            claude_commands::claude_sidecar_status_impl(&host.sidecar_state())
                .await
                .map_err(RpcError::internal)
                .and_then(|s| {
                    serde_json::to_value(s).map_err(|e| RpcError::internal(e.to_string()))
                })
        }

        // ── Subscription / OAuth (ADR-0025) ──────────────────────────────────
        // Subscription account management (`subscription_*`) is deliberately
        // **desktop-only**: it reads and writes the provider credential vault,
        // so it is not exposed to remote/mobile clients. The desktop UI reaches
        // those operations through `transport-tauri` → the real `#[tauri::command]`
        // functions directly, never through this companion dispatch table. The
        // legacy `claude_sub_*` token RPCs are likewise gone.
        "claude_set_oauth_bearer" => {
            let token: Option<String> = optional(&args, "token")?;
            host.api_keys().set_oauth_bearer(token).await;
            Ok(Value::Null)
        }

        // ── Provider env ─────────────────────────────────────────────────────
        "claude_set_api_key" => {
            let key: Option<String> = optional(&args, "key")?;
            host.api_keys().set(key).await;
            Ok(Value::Null)
        }

        "claude_set_provider_env" => {
            let api_key: Option<String> = optional(&args, "api_key")?;
            let base_url: Option<String> = optional(&args, "base_url")?;
            // Ordered `[name, value]` pairs forwarded as
            // `ANTHROPIC_CUSTOM_HEADER_*` at spawn. The arm used to stop at
            // `base_url`, so a remote caller could set a provider but never the
            // headers that gate 1M context behind `anthropic-beta` — the
            // desktop command's third parameter had no wire path at all.
            // `None` leaves the existing set untouched; `Some([])` clears it.
            let custom_headers: Option<Vec<(String, String)>> =
                optional_aliased(&args, "custom_headers", "customHeaders")?;
            let keys = host.api_keys();
            keys.set_provider(api_key, base_url).await;
            if let Some(headers) = custom_headers {
                keys.set_custom_headers(headers).await;
            }
            Ok(Value::Null)
        }

        "claude_has_api_key" => {
            let has = host.api_keys().get().await.is_some();
            Ok(Value::Bool(has))
        }

        "claude_has_oauth_bearer" => {
            let has = host.api_keys().get_oauth_bearer().await.is_some();
            Ok(Value::Bool(has))
        }

        "claude_restart_sidecar" => {
            shutdown_sidecar(host.sidecar_state())
                .await
                .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        // ── Multi-agent config ────────────────────────────────────────────────
        "read_agent_config" => {
            let agent: String = required(&args, "agent")?;
            tokio::task::spawn_blocking(move || agent_commands::read_agent_config(agent))
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(RpcError::internal)
                .and_then(|r| {
                    serde_json::to_value(r).map_err(|e| RpcError::internal(e.to_string()))
                })
        }

        "agent_vendor_roots" => to_json(agent_commands::agent_vendor_roots()),

        "read_project_mcp_config" => {
            let cwd = authorize_workspace_root(host, required(&args, "cwd")?)?;
            tokio::task::spawn_blocking(move || agent_commands::read_project_mcp_config(cwd))
                .await
                .map_err(|error| RpcError::internal(error.to_string()))?
                .map_err(RpcError::internal)
                .and_then(|result| {
                    let mut value = serde_json::to_value(result)
                        .map_err(|error| RpcError::internal(error.to_string()))?;
                    if let Some(object) = value.as_object_mut() {
                        object.insert("path".to_string(), Value::String(".mcp.json".to_string()));
                    }
                    Ok(value)
                })
        }

        "write_agent_config" => {
            let agent: String = required(&args, "agent")?;
            let value: Value = required(&args, "value")?;
            let expected_raw: Option<String> = optional_aliased(&args, "expected_raw", "expectedRaw")?;
            let expect_absent: Option<bool> = optional_aliased(&args, "expect_absent", "expectAbsent")?;
            tokio::task::spawn_blocking(move || {
                agent_commands::write_agent_config(agent, value, expected_raw, expect_absent)
            })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(RpcError::internal)
                .and_then(|r| {
                    serde_json::to_value(r).map_err(|e| RpcError::internal(e.to_string()))
                })
        }

        // ── Generic server secret store ──────────────────────────────────────
        "secret_store_get" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let input: cognia_secrets::keyring_secrets::SecretStoreInput =
                required(&args, "input")?;
            require_non_org_namespace(&input.namespace)?;
            require_generic_secret_access(&input, None)?;
            let value = tokio::task::spawn_blocking(move || {
                cognia_secrets::keyring_secrets::get(&input.namespace, &input.key)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            to_json(value)
        }

        "secret_store_set" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let input: cognia_secrets::keyring_secrets::SecretStoreInput =
                required(&args, "input")?;
            require_non_org_namespace(&input.namespace)?;
            let value = input
                .value
                .clone()
                .ok_or_else(|| RpcError::malformed(format!("{name}.input.value is required")))?;
            // The guarded form is the desktop's compare-and-set; dropping it
            // here would turn a revision check into a blind overwrite.
            let condition: Option<cognia_secrets::keyring_secrets::SecretStoreSetCondition> =
                optional(&args, "condition")?;
            require_generic_secret_access(&input, condition.as_ref())?;
            tokio::task::spawn_blocking(move || match condition {
                Some(condition) => cognia_secrets::keyring_secrets::set_if(
                    &input.namespace,
                    &input.key,
                    &value,
                    &condition,
                ),
                None => cognia_secrets::keyring_secrets::set(&input.namespace, &input.key, &value),
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }

        "secret_store_delete" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let input: cognia_secrets::keyring_secrets::SecretStoreInput =
                required(&args, "input")?;
            require_non_org_namespace(&input.namespace)?;
            require_generic_secret_access(&input, None)?;
            tokio::task::spawn_blocking(move || {
                cognia_secrets::keyring_secrets::clear(&input.namespace, &input.key)
            })
            .await
            .map_err(|error| RpcError::internal(error.to_string()))?
            .map_err(RpcError::internal)?;
            Ok(Value::Null)
        }
        unknown => Err(RpcError::unknown_command(unknown)),
    };
    result
}

/// Host-owned credential records (ADR-0246) never cross the generic secret store.
fn require_generic_secret_access(
    input: &cognia_secrets::keyring_secrets::SecretStoreInput,
    condition: Option<&cognia_secrets::keyring_secrets::SecretStoreSetCondition>,
) -> Result<(), (StatusCode, Json<RpcError>)> {
    cognia_secrets::keyring_secrets::require_generic_access(input, condition).map_err(|message| {
        (
            StatusCode::FORBIDDEN,
            Json(RpcError::new("host_surface_forbidden", message)),
        )
    })
}

fn require_non_org_namespace(namespace: &str) -> Result<(), (StatusCode, Json<RpcError>)> {
    if cognia_companion::org_credentials::reserved_namespace(namespace) {
        Err((
            StatusCode::FORBIDDEN,
            Json(RpcError::new(
                "host_surface_forbidden",
                "organization secrets require the dedicated organization commands",
            )),
        ))
    } else {
        Ok(())
    }
}

/// The body both send arms share.
///
/// Registers this device's remote-execution context so the approval it will be
/// asked for can be validated back to *this* turn, materialises a hosted task
/// workspace when the caller sent one, and hands the result to the same
/// host-generic send the desktop uses. `command_id` is the caller's idempotency
/// key.
/// Decide whether `device_id` may answer permission `request_id` on
/// `session_id`.
///
/// Two authorities, chosen by where the turn came from:
///
/// * **Remote-originated** — the turn was sent by a paired device through
///   `agent_send`, so `send_arm` minted a
///   [`RemoteExecutionContext`] and the sidecar echoed it on the
///   `permission_request` frame. The frame was targeted at the origin device
///   only, and only that device may answer, with the context: generation,
///   expiry and single-use are all checked by `validate_and_consume`.
/// * **Host-originated** — the desktop composer, an IM connector, the
///   scheduler or a brain-driven HostState intent started the turn. No
///   context exists, the frame was broadcast, and `agent-chat-events.ts`
///   routes the prompt to the device holding a *control* attachment on the
///   session with the words "the remote … will resolve it via
///   `agent_resolve_permission`". That route answered `400 missing
///   remote_execution_context` for every such call, so a phone could only
///   ever approve turns it had itself sent. Here the authority is the
///   remote-control grant (`workspace.write`, what a control attachment is
///   gated on) or the service scope (the brain answering on the host's own
///   behalf).
///
/// Omitting the context is not a way around the first rule: a request the
/// registry knows as remote-scoped is refused on this path outright.
///
/// [`RemoteExecutionContext`]: cognia_companion::remote_execution::RemoteExecutionContext
fn authorize_approval(
    context: Option<&cognia_companion::remote_execution::RemoteExecutionContext>,
    device_id: &str,
    scope: Option<&str>,
    session_id: &str,
    request_id: &str,
) -> Result<(), (StatusCode, Json<RpcError>)> {
    let registry = cognia_companion::remote_execution::global();
    if let Some(context) = context {
        return registry
            .validate_and_consume(context, device_id, session_id, request_id, unix_time_ms())
            .map_err(remote_context_error);
    }
    if registry.is_remote_scoped(session_id, request_id) {
        return Err(remote_context_error("REMOTE_SCOPE_DENIED"));
    }
    if cognia_companion::jwt::is_service_scope(scope) || super::device_can_control(device_id) {
        return Ok(());
    }
    Err(RpcError::forbidden(
        "answering a host-originated approval requires remote-control authorization",
    ))
}

/// Accept one answer to a tool call. The device whose turn it is answers for
/// its own tools; the Host's runtime answers a device's turn only for the calls
/// it runs itself, those of a plugin installed on the Host.
fn consume_tool_answer(
    context: &cognia_companion::remote_execution::RemoteExecutionContext,
    device_id: &str,
    scope: Option<&str>,
    session_id: &str,
    tool_use_id: &str,
) -> Result<(), &'static str> {
    let registry = cognia_companion::remote_execution::global();
    if cognia_companion::jwt::is_service_scope(scope) && context.origin_device_id != device_id {
        return registry.consume_host_run(context, session_id, tool_use_id, unix_time_ms());
    }
    registry.validate_and_consume(context, device_id, session_id, tool_use_id, unix_time_ms())
}

/// Who asked, as the authenticated request established it. The sidecar puts it
/// on every frame that answers the request, and the event bus delivers those
/// frames to this device alone.
fn asking_device(state: &SharedState, device_id: &str, session_id: &str) -> Value {
    json!({
        "hostId": opaque_host_id(state),
        "originDeviceId": device_id,
        "sessionId": session_id,
    })
}

/// Who sent a turn, as the authenticated request established it.
#[derive(Clone, Copy)]
struct SendCaller<'a> {
    device_id: &'a str,
    tenant_id: Option<&'a str>,
    scope: Option<&'a str>,
}

/// Make a device's turn durable on this Host before the sidecar sees it, so
/// the brain's terminal-event persister keeps the reply. Synchronous on
/// purpose: the persister looks for the open submission on the first frame.
async fn admit_paired_turn(
    state: &SharedState,
    caller: SendCaller<'_>,
    reader: cognia_companion::data_plane::PairedReader,
    session_id: &str,
    prompt: &Value,
    message_id: Option<&str>,
    request_id: &str,
    options: &mut Option<claude_commands::SendOptions>,
) -> Result<Option<String>, (StatusCode, Json<RpcError>)> {
    let Some(args) = cognia_companion::paired_turn::admission_args(
        caller.scope,
        caller.tenant_id,
        session_id,
        prompt,
        message_id,
        request_id,
        reader,
        serde_json::to_value(options.as_ref())
            .map_err(|error| RpcError::internal(error.to_string()))?,
    ) else {
        return Ok(None);
    };
    // Same binding HostState uses: the account and Host id come from the
    // authenticated request, overwriting anything a client could send.
    let args = super::host_state::bind_authority(args, state, caller.tenant_id, caller.device_id)?;
    let transport = cognia_companion::ws_bridge::resolve_bridge_transport(state)
        .map_err(RpcError::service_unavailable)?;
    let result = cognia_companion::paired_turn::admit(
        std::sync::Arc::clone(&state.desktop_writes_bridge),
        transport,
        args,
    )
    .await
    .map_err(|unanswered| match unanswered {
        cognia_companion::paired_turn::Unanswered::Stopped => {
            cognia_companion::paired_turn::stopped_error()
        }
        cognia_companion::paired_turn::Unanswered::Bridge(error) => {
            map_desktop_write_bridge_error(cognia_companion::paired_turn::ADMIT, error)
        }
    })?;
    let prepared = result.get("options").cloned();
    let admission = cognia_companion::paired_turn::interpret_admission(result)?;
    if admission.is_some() && prepared.is_none() {
        return Err(RpcError::internal(
            "paired admission omitted Host options".into(),
        ));
    }
    // An untracked turn has options of the Host's too: its plugin tools are
    // the Host's own entries either way.
    if let Some(prepared) = prepared {
        *options = Some(
            serde_json::from_value(prepared)
                .map_err(|error| RpcError::internal(error.to_string()))?,
        );
    }
    Ok(admission)
}

/// The turn was admitted but never reached the runtime: seal it as failed so
/// the session holds no open submission that nothing will end. Best effort —
/// the client already gets the send's own error, and the brain's outbox
/// settles an orphan once its lease lapses.
async fn abandon_paired_turn(state: &SharedState, submission_id: &str, error_code: &str) {
    let outcome = async {
        let transport = cognia_companion::ws_bridge::resolve_bridge_transport(state)?;
        std::sync::Arc::clone(&state.desktop_writes_bridge)
            .dispatch(
                transport.as_ref(),
                cognia_companion::paired_turn::ABANDON,
                serde_json::json!({ "submissionId": submission_id, "errorCode": error_code }),
                cognia_companion::desktop_writes_bridge::DEFAULT_TIMEOUT,
            )
            .await
    }
    .await;
    if let Err(error) = outcome {
        tracing::warn!(submission_id, %error, "could not settle an abandoned paired turn");
    }
}

#[allow(clippy::too_many_arguments)]
/// Give a turn that names a provider but carries no key the key an owner
/// device sealed on this Host for it (ADR-0224). A phone keeps its provider
/// keys to itself and cannot read the Host's, so without this a paired phone
/// could not chat on a key it sealed. Only a caller that may manage the Host's
/// secrets runs on them: a member device granted chat must not spend the
/// owner's key. The Host's own service principal already resolved its keys.
fn fill_host_provider_key(options: &mut claude_commands::SendOptions, caller: SendCaller<'_>) {
    if caller.scope == Some("person-brain") {
        return;
    }
    options.fill_missing_provider_key(|provider| {
        if cognia_companion::jwt::is_service_scope(caller.scope)
            || !super::canonical_device_has_capability(caller.device_id, "secret.manage")
        {
            return None;
        }
        match cognia_secrets::host_secrets::get(
            cognia_secrets::host_secrets::HostSecretKind::Provider,
            provider,
        ) {
            Ok(key) => key,
            Err(error) => {
                tracing::warn!(provider, %error, "could not read a provider key sealed on this host");
                None
            }
        }
    });
}

async fn send_arm(
    state: &SharedState,
    host: &dyn crate::rpc_host::RpcHost,
    caller: SendCaller<'_>,
    session_id: String,
    prompt: Value,
    options: Option<claude_commands::SendOptions>,
    command_id: Option<String>,
    message_id: Option<String>,
) -> Result<Value, (StatusCode, Json<RpcError>)> {
    // P6c returns before task-workspace admission or Host credential fill.
    if caller.scope == Some("person-brain") {
        let person = cognia_companion::person_partition::current()
            .filter(|person| Some(person.local_account_id.as_str()) == caller.tenant_id)
            .ok_or_else(crate::person_model::person_forbidden)?;
        let gateway = host
            .gateway()
            .ok_or_else(crate::person_model::person_forbidden)?;
        let status = gateway.status();
        let port = status
            .bound_port
            .filter(|_| status.running)
            .ok_or_else(crate::person_model::person_forbidden)?;
        return crate::person_model::person_send_turn(
            host, &person, port, session_id, prompt, options, command_id,
        )
        .await;
    }
    cognia_companion::person_chat::PERSON_SESSIONS
        .bind(&session_id, None)
        .map_err(crate::person_model::person_partition_refusal)?;
    let device_id = caller.device_id;
    let reader = cognia_companion::data_plane::PairedReader::for_caller(
        caller.tenant_id,
        caller.device_id,
        caller.scope,
    );
    let mut options = options;
    let context = cognia_companion::remote_execution::global().register(
        &opaque_host_id(state),
        device_id,
        &session_id,
        unix_time_ms(),
    );
    let request_id = context.request_id.clone();
    options
        .get_or_insert_with(claude_commands::SendOptions::default)
        .extra
        .insert(
            "remoteExecutionContext".to_string(),
            serde_json::to_value(&context)
                .map_err(|error| RpcError::internal(error.to_string()))?,
        );
    if let Some(send_options) = options.as_mut() {
        if let Some(envelope) = send_options.extra.remove("taskWorkspace") {
            let envelope: cognia_task_workspace_host::host_surface::TaskWorkspaceTurnEnvelope =
                serde_json::from_value(envelope)
                    .map_err(|error| RpcError::malformed(error.to_string()))?;
            let sink: std::sync::Arc<dyn cognia_task_workspace::TaskWorkspaceEventSink> =
                std::sync::Arc::new(
                    cognia_task_workspace_host::host_surface::BusResourceEventSink(
                        std::sync::Arc::clone(&state.event_bus),
                    ),
                );
            let run = cognia_task_workspace_host::host_surface::begin_hosted_turn(
                session_id.clone(),
                envelope,
                sink,
            )
            .map_err(RpcError::internal)?;
            send_options.cwd = Some(run.execution_root);
        }
        if reader == cognia_companion::data_plane::PairedReader::Owner {
            fill_host_provider_key(send_options, caller);
        }
    }
    // Last before the handoff, so no refusal above can strand an admission.
    let admission = admit_paired_turn(
        state,
        caller,
        reader,
        &session_id,
        &prompt,
        message_id.as_deref(),
        &request_id,
        &mut options,
    )
    .await?;
    // The turn starts now, however long the admission took to set it up.
    let context = cognia_companion::remote_execution::global().renew(context, unix_time_ms());
    if let Some(send_options) = options.as_mut() {
        send_options.extra.insert(
            "remoteExecutionContext".to_string(),
            serde_json::json!(context),
        );
    }
    let sent = claude_commands::claude_send_with_host_and_id(
        host.sidecar_host(),
        host.sidecar_state(),
        session_id,
        prompt,
        options,
        command_id,
    )
    .await;
    match sent {
        Ok(_) => Ok(Value::Null),
        Err(error) => {
            if let Some(submission_id) = admission.as_deref() {
                abandon_paired_turn(state, submission_id, "dispatch_failed").await;
            }
            Err(RpcError::internal(error))
        }
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn p6c_dispatcher_person_allowlist_and_mint_are_not_service_authority() {
        let state = super::super::tests::test_state();
        let host = crate::headless::HeadlessServices::stub_for_tests();
        for command in [
            "host_provider_credential_set",
            "sync_pull",
            "agent_start",
            "agent_approve",
        ] {
            let (status, body) = super::super::dispatch(
                command,
                serde_json::json!({}),
                &state,
                &host,
                "brain-person",
                Some("pb_person"),
                Some("person-brain"),
                cognia_companion::remote_execution::ExecutionPlane::LoopbackPlaintext,
            )
            .await
            .unwrap_err();
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert_eq!(body.0.code, "host_surface_forbidden");
        }
        for command in ["person_model_ticket_mint", "person_model_title_complete"] {
            for scope in ["service", "owner", "device", "person-brain"] {
                let (status, body) = super::super::dispatch(
                    command,
                    serde_json::json!({}),
                    &state,
                    &host,
                    "caller",
                    Some("pb_person"),
                    Some(scope),
                    cognia_companion::remote_execution::ExecutionPlane::LoopbackPlaintext,
                )
                .await
                .unwrap_err();
                assert_eq!(status, StatusCode::FORBIDDEN);
                assert_eq!(body.0.code, "host_surface_forbidden");
            }
        }
    }

    #[tokio::test]
    async fn p6a_generic_secret_commands_never_export_or_mutate_org_namespaces() {
        let state = super::super::tests::test_state();
        let host = crate::headless::HeadlessServices::stub_for_tests();
        let org = "org_p6a_generic";
        let key = "org-key-not-exportable";
        cognia_companion::org_credentials::OrgCredentials::set(org, "openai", key, "operator", 1)
            .unwrap();
        for namespace in [
            "host-org-provider-credentials",
            "host-org-provider-index",
            "host-org-agent-policy",
        ] {
            for command in [
                "secret_store_get",
                "secret_store_set",
                "secret_store_delete",
            ] {
                let (status, error) = super::dispatch(command, serde_json::json!({"input":{"namespace":namespace,"key":format!("{org}/openai"),"value":key}}),
                    &state, &host, "operator", Some("tenant"), Some("service")).await.unwrap_err();
                assert_eq!(status, StatusCode::FORBIDDEN);
                assert!(!serde_json::to_string(&error.0).unwrap().contains(key));
            }
        }
        assert_eq!(
            cognia_companion::org_credentials::OrgCredentials::list(org)
                .unwrap()
                .len(),
            1
        );
        for (command, expected) in [
            ("secret_store_set", Value::Null),
            ("secret_store_get", serde_json::json!("legacy-value")),
            ("secret_store_delete", Value::Null),
        ] {
            let result = super::dispatch(command, serde_json::json!({"input":{"namespace":"p6a-legacy","key":"key","value":"legacy-value"}}),
                &state, &host, "operator", Some("tenant"), Some("service")).await.unwrap();
            assert_eq!(result, expected);
        }
        cognia_companion::org_credentials::OrgCredentials::delete(org, "openai").unwrap();
    }

    #[test]
    fn remote_tool_host_control_is_exposed_without_general_feature_calls() {
        assert!(super::COMMANDS.contains(&"agent_tool_host_control"));
        assert!(!super::COMMANDS.contains(&"claude_feature_call"));
    }
    use super::*;

    /// A sealed key is the owner's: a device that may not manage this Host's
    /// secrets, and the Host's own service principal (which resolved its keys
    /// before sending), get nothing filled in.
    #[test]
    fn only_a_device_that_manages_host_secrets_runs_on_them() {
        use cognia_secrets::host_secrets::{self, HostSecretKind};
        host_secrets::set(
            HostSecretKind::Provider,
            "chat-fill-gate",
            "sealed-key",
            None,
            1,
        )
        .expect("seal a key");
        let unfilled = |caller: SendCaller<'_>| {
            let mut options: claude_commands::SendOptions =
                serde_json::from_value(serde_json::json!({ "provider": "chat-fill-gate" }))
                    .expect("options");
            fill_host_provider_key(&mut options, caller);
            options.provider_credentials.is_none()
        };
        assert!(unfilled(SendCaller {
            device_id: "device-without-secret-manage",
            tenant_id: None,
            scope: None,
        }));
        assert!(unfilled(SendCaller {
            device_id: "service",
            tenant_id: None,
            scope: Some("service"),
        }));
        host_secrets::delete(HostSecretKind::Provider, "chat-fill-gate").expect("clean up");
    }

    /// The ADR-0090 control verbs are how a paired device drives a turn, so
    /// each must be reachable over the remote transports with the execution
    /// target, and must have an arm, or the manifest promises a command the
    /// dispatcher will 404.
    #[test]
    fn canonical_control_verbs_are_remote_execution_commands() {
        use cognia_companion::command_manifest::{descriptor, CommandTarget, CommandTransport};
        for canonical in [
            "agent_send",
            "agent_interrupt",
            "agent_compact",
            "agent_close_session",
            "agent_resolve_permission",
        ] {
            let a = descriptor(canonical)
                .unwrap_or_else(|| panic!("{canonical} is missing from the command manifest"));
            assert_eq!(a.target, CommandTarget::Execution, "{canonical} target");
            assert_eq!(a.capability, "agent.run", "{canonical} capability");
            // Reachability is decided by the transport list, not by intent.
            assert!(
                !a.transports.contains(&CommandTransport::Internal),
                "{canonical} is still confined to the internal transport"
            );
            assert!(COMMANDS.contains(&canonical), "{canonical} has no arm");
        }
    }

    #[test]
    fn command_family_is_non_empty_and_unique() {
        assert!(!COMMANDS.is_empty());
        let unique: std::collections::HashSet<_> = COMMANDS.iter().copied().collect();
        assert_eq!(unique.len(), COMMANDS.len());
    }

    #[test]
    fn the_host_answers_a_device_turn_only_for_the_calls_it_runs() {
        let session = format!("session-{}", uuid::Uuid::new_v4());
        let registry = cognia_companion::remote_execution::global();
        let context = registry.register("host", "phone-a", &session, unix_time_ms());
        registry.register_host_run(&context, "host-call").unwrap();
        registry.register_pending(&context, "phone-call").unwrap();
        let answer = |device: &str, scope: Option<&str>, call: &str| {
            consume_tool_answer(&context, device, scope, &session, call)
        };

        assert!(answer("brain-local", Some("service"), "phone-call").is_err());
        assert!(answer("phone-a", None, "host-call").is_err());
        assert!(answer("phone-b", None, "host-call").is_err());
        assert_eq!(answer("brain-local", Some("service"), "host-call"), Ok(()));
        assert_eq!(answer("phone-a", None, "phone-call"), Ok(()));

        // The Host's own turn is answered as any device answers its own.
        let own = registry.register("host", "brain-local", &session, unix_time_ms());
        registry.register_pending(&own, "own-call").unwrap();
        assert_eq!(
            consume_tool_answer(&own, "brain-local", Some("service"), &session, "own-call"),
            Ok(())
        );
    }

    /// Host-originated turns carry no context: the brain answering on the
    /// host's behalf (service scope) is admitted without one.
    #[test]
    fn approval_without_context_admits_the_service_scope() {
        let session = format!("session-{}", uuid::Uuid::new_v4());
        assert!(authorize_approval(None, "brain", Some("service"), &session, "req-1").is_ok());
    }

    /// Omitting the context on a request the registry knows as
    /// remote-scoped is refused outright — the grant path is not a way
    /// around the origin-device binding, even for the service scope.
    #[test]
    fn approval_without_context_refuses_a_remote_scoped_request() {
        let session = format!("session-{}", uuid::Uuid::new_v4());
        let registry = cognia_companion::remote_execution::global();
        let context = registry.register("host", "phone-a", &session, unix_time_ms());
        registry
            .register_pending(&context, "req-1")
            .expect("pending registers");

        let err = authorize_approval(None, "phone-b", Some("service"), &session, "req-1")
            .expect_err("remote-scoped request must refuse the grant path");
        assert_eq!(err.0, StatusCode::FORBIDDEN);
        assert_eq!(err.1 .0.code, "REMOTE_SCOPE_DENIED");

        // The origin device, with its context, is still the one that answers.
        assert!(authorize_approval(Some(&context), "phone-a", None, &session, "req-1").is_ok());
    }

    /// A paired device with no remote-control grant (no security store row in
    /// tests) may not answer a host-originated approval.
    #[test]
    fn approval_without_context_requires_remote_control() {
        let session = format!("session-{}", uuid::Uuid::new_v4());
        let err = authorize_approval(None, "phone-observer", None, &session, "req-1")
            .expect_err("observer must not approve");
        assert_eq!(err.0, StatusCode::FORBIDDEN);
    }
}
