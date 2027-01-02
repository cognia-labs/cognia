//! Companion RPC data-sync, messaging, and application-state command
//! dispatcher.
//!
//! Handles push token registration, remote notifications, table sync pulls,
//! session/message operations, background jobs and monitors, workflow
//! approvals/human input, and host-state mutations.

use super::*;

static DEFAULT_SYNC_REGISTRY: std::sync::LazyLock<
    std::sync::Arc<cognia_companion::sync_registry::SyncTableRegistry>,
> = std::sync::LazyLock::new(cognia_companion::sync_registry::SyncTableRegistry::with_defaults);

fn default_sync_registry() -> &'static cognia_companion::sync_registry::SyncTableRegistry {
    DEFAULT_SYNC_REGISTRY.as_ref()
}

/// How long the app may take for a command that it answers. "Other tools"
/// (ADR-0279) start programs and wait for servers, 120 seconds at most.
fn bridge_timeout(name: &str) -> std::time::Duration {
    match name {
        "discovery_read" | "discovery_mutate" | "mcp_sign_in" => {
            std::time::Duration::from_secs(140)
        }
        _ => cognia_companion::desktop_writes_bridge::DEFAULT_TIMEOUT,
    }
}

/// The commands whose answer depends on whether the caller's device belongs to
/// this Host's owner. The mark is verified here and replaces the client's own.
fn stamps_paired_reader(name: &str) -> bool {
    matches!(
        name,
        "host_state_submit"
            | "memory_search"
            | "memory_list"
            | "memory_store"
            | "memory_update"
            | "memory_forget"
            | "memory_mutate"
            | "retrieval_profile_dek_export"
            | "backup_export"
            | "backup_import"
            | "session_history_search"
            | "session_message_find"
            | "plugin_agent_catalog_get"
            // Scripts, values and secret names go to the owner's devices only.
            | "project_environment_list"
            // Only the owner's turn may start the setup of the Host's environment.
            | "external_agent_run_turn"
            // Only a task the owner writes runs with the owner's agent login.
            | "scheduled_task_create"
            | "scheduled_task_update"
            | "scheduled_task_resume"
    )
}

pub(super) const COMMANDS: &[&str] = &[
    "register_push_token",
    "revoke_push_token",
    "remote_notification_publish",
    "remote_notification_list",
    "sync_list_tables",
    "sync_pull",
    "message_update",
    "message_delete",
    "session_list",
    "message_get_by_session",
    "transcript_capabilities",
    "session_timeline",
    "session_turn_messages",
    "message_send",
    "background_job_list",
    "background_job_read",
    "background_job_settlements",
    "background_job_claim_delivery",
    "background_job_kill",
    "background_job_extend",
    "background_job_spawn_scheduled",
    "background_job_spawn_session",
    "background_monitor_list",
    "background_monitor_cancel",
    "background_monitor_register_scheduled",
    "workflow_approval_list",
    "workflow_approval_respond",
    "workflow_human_input_list",
    "workflow_human_input_submit",
    "character_upsert",
    "character_delete",
    "character_bind_twin",
    "skill_set_enabled",
    "plugin_set_enabled",
    "plugin_frontend_trust_get",
    "plugin_frontend_trust_set",
    "plugin_cogset_activate",
    "plugin_install_origin_record",
    "issue_apply_action",
    "issue_create",
    "mcp_set_enabled",
    "mcp_set_tool_rules",
    "adapter_update_policy",
    "adapter_instance_mutate",
    "project_mutate",
    "project_environment_list",
    "project_environment_preview",
    "project_environment_save",
    "project_environment_delete",
    "twin_profile_get",
    "host_capabilities",
    "host_feature_manifest",
    "host_state_snapshot",
    "host_state_submit",
    "host_state_status",
    "provider_diagnostics_status",
    "provider_diagnostics_history",
    "provider_diagnostics_start",
    "provider_diagnostics_cancel",
    "provider_local_engine_read",
    "provider_local_engine_mutate",
    "plugin_agent_catalog_get",
    "discovery_read",
    "discovery_mutate",
    "mcp_sign_in",
    "session_history_search",
    "session_message_find",
    "session_reference_search",
    "session_reference_snapshot",
    "connector_send",
    "connector_inbound_recovery_get",
    "connector_history_get",
    "connector_history_load",
    "connector_unfinished_resolve",
    "connector_inbound_recovery_resolve",
    "connector_enqueue_outbound",
    "connector_approve_draft",
    "connector_reject_draft",
    "workflow_trigger_manual",
    "workflow_placement_probe",
    "workflow_handoff_create",
    "workflow_app_handoff_create",
    "workflow_handoff_run_get",
    "workflow_handoff_run_cancel",
    "twin_ingest_source",
    "bot_trigger_set_armed",
    "bot_installation_mutate",
    "integration_github_account_connect_from_secret",
    "bot_console_read",
    "bot_run_manual",
    "bot_delivery_replay",
    "pet_get",
    "pet_dnd_set",
    "files_library_list",
    "files_library_folder_list",
    "files_library_collection_list",
    "files_library_search",
    "files_library_get",
    "files_library_access_get",
    "files_library_read_chunk",
    "files_library_favorite",
    "files_library_tags_set",
    "files_library_move",
    "files_library_trash",
    "files_library_restore",
    "files_library_purge",
    "files_library_touch",
    "files_library_rename",
    "files_library_duplicate",
    "files_library_attach",
    "files_library_folder_create",
    "files_library_folder_rename",
    "files_library_folder_move",
    "files_library_folder_style",
    "files_library_folder_delete",
    "files_library_collection_upsert",
    "files_library_collection_delete",
    "files_library_upload_init",
    "files_library_upload_chunk",
    "files_library_upload_commit",
    "files_library_upload_abort",
    "glance_subscribe",
    "glance_request",
    "glance_quota_enable",
    "device_capabilities_report",
    "session_mark_read",
    "session_mark_unread",
    "session_set_attention",
    "source_control_handoff_offer",
    "session_attach",
    "session_detach",
    "room_send",
    "room_stop",
    "room_squad_handoff_decide",
    "session_attachment_upload_init",
    "session_attachment_upload_chunk",
    "session_attachment_upload_commit",
    "session_attachment_upload_abort",
    "goal_pause",
    "goal_resume",
    "goal_stop",
    "goal_accept",
    "goal_delete",
    "goal_continue",
    "goal_verify_retry",
    "goal_subgoals_generate",
    "goal_subgoal_mark",
    "goal_subgoals_clear",
    "team_task_move",
    "team_task_create",
    "team_task_comment",
    "team_run_start",
    "execution_run_control",
    "execution_run_detail",
    "execution_run_approval_list",
    "execution_run_approval_respond",
    "execution_run_create",
    "execution_run_resume",
    "execution_run_get",
    "execution_run_events",
    "claude_call_reserve_respond",
    "agent_task_start",
    "agent_task_pause",
    "agent_task_resume",
    "agent_task_cancel",
    "agent_task_comment",
    "agent_task_move",
    "workflow_create",
    "workflow_update",
    "workflow_delete",
    "workflow_publish",
    "workflow_folder_upsert",
    "workflow_folder_delete",
    "workflow_credential_set",
    "workflow_credential_delete",
    "workflow_credential_status",
    "workflow_run_list",
    "workflow_preview_run",
    "workflow_run_events_list",
    "workflow_cancel_run",
    "workflow_run_delete",
    "workflow_schedule_pause",
    "workflow_schedule_resume",
    "scheduled_task_list",
    "scheduled_task_get",
    "scheduled_task_runs",
    "scheduled_task_preview_backfill",
    "scheduled_task_run_snapshot",
    "scheduled_task_get_run",
    "scheduled_task_statistics",
    "scheduled_task_upcoming",
    "scheduled_task_export",
    "scheduled_task_create",
    "scheduled_task_update",
    "scheduled_task_reschedule_next",
    "scheduled_task_skip_next",
    "scheduled_task_delete",
    "scheduled_task_pause",
    "scheduled_task_resume",
    "scheduled_task_contact_lease",
    "scheduled_task_run_now",
    "scheduled_task_cancel_run",
    "scheduled_task_cancel_bound_run",
    "scheduled_task_backfill",
    "scheduled_task_backfill_batch",
    "scheduled_task_resend_notification",
    "scheduled_task_import",
    "scheduled_task_commit_import",
    "scheduled_task_cleanup",
    "scheduled_task_emit_event",
    "workflow_step_result",
    "twin_delete",
    "twin_source_list",
    "twin_source_update",
    "twin_source_delete",
    "twin_job_status",
    "twin_job_cancel",
    "twin_job_pause",
    "twin_job_resume",
    "twin_job_retry",
    "twin_create",
    "twin_source_create",
    "twin_draft_review",
    "twin_profile_update",
    "goal_create",
    "goal_update",
    "goal_status",
    "goal_verification_options",
    "radar_suggestion_list",
    "radar_suggestion_get",
    "radar_suggestion_decide",
    "memory_search",
    "memory_list",
    "memory_store",
    "memory_update",
    "memory_forget",
    "memory_mutate",
    "retrieval_profile_dek_export",
    "conversation_overrides_update",
    "backup_export",
    "backup_import",
    "external_agent_list",
    "external_agent_update",
    "external_agent_admit_run",
    "external_agent_cancel_run",
    "external_agent_cognia_models",
    "external_agent_config_create",
    "external_agent_config_delete",
    "external_agent_config_duplicate",
    "external_agent_config_get",
    "external_agent_config_list",
    "external_agent_config_reconcile",
    "external_agent_config_update",
    "external_agent_release_run",
    "external_agent_resolve_decision",
    "external_agent_run_turn",
    "external_agent_session_query",
    "external_agent_session_mutate",
    "browser_companion_capability",
    "browser_context_submit",
    "browser_context_list",
    "browser_context_get",
    "browser_context_result",
    "browser_context_cancel",
    "browser_attachment_upload_init",
    "browser_attachment_upload_chunk",
    "browser_attachment_upload_commit",
    "browser_attachment_upload_abort",
    "perf_close_lease",
    "perf_hotspots",
    "perf_lease_snapshot",
    "perf_list_traces",
    "perf_open_lease",
    "perf_read_observations",
    "perf_renew_lease",
    "perf_trace_close",
    "perf_trace_open",
    "perf_trace_read_chunk",
    "perf_system_details",
    "thread_handoff_offer",
    "thread_handoff_preflight",
    "thread_handoff_accept",
    "thread_handoff_commit",
    "thread_handoff_abort",
    "thread_handoff_status",
];

fn validate_content_protocol(
    table: &str,
    content_protocol_version: Option<u64>,
) -> Result<(), (StatusCode, Json<RpcError>)> {
    if table == "memories" && content_protocol_version != Some(1) {
        return Err(RpcError::upgrade_required(
            "retrieval content protocol v1 is required for memory sync".to_string(),
        ));
    }
    Ok(())
}

/// Whether a durable-waitpoint command must be answered by the host's TS layer
/// rather than the local Rust `workflow_waitpoint` mirror.
///
/// True only on headless hosts. The brain's Dexie is the authority for a
/// pending approval there: it authors every waitpoint, and its mirror write
/// (`workflow_waitpoint_create` over the service plane, `rpc/service_plane.rs`)
/// is a best-effort copy that a failed RPC leaves behind. On a Tauri host the
/// renderer mirrors every waitpoint into SQLite, and answering natively is what
/// lets a paired device decide while the WebView is asleep.
fn waitpoint_command_needs_ts_authority(name: &str, headless: bool) -> bool {
    headless && matches!(name, "workflow_approval_list" | "workflow_approval_respond")
}

fn person_push_registry(
    state: &SharedState,
) -> std::sync::Arc<cognia_companion::push::PushTokenRegistry> {
    cognia_companion::person_partition::current()
        .map(|person| state.push_tokens.for_account(&person.local_account_id))
        .unwrap_or_else(|| state.push_tokens.clone())
}

fn person_remote_notifications(
    state: &SharedState,
) -> std::sync::Arc<cognia_companion::remote_notifications::RemoteNotificationLedger> {
    cognia_companion::person_partition::current()
        .map(|person| {
            state
                .event_bus
                .remote_notifications()
                .for_account(&person.local_account_id)
        })
        .unwrap_or_else(|| state.event_bus.remote_notifications().clone())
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
    // Production HTTP and canonical dispatch bind a tenant; unproven None is Member.
    let paired_reader =
        cognia_companion::data_plane::PairedReader::for_caller(tenant_id, device_id, scope);
    let result = match name {
        // ── Sync down (M4.7) ──────────────────────────────────────────────────

        "register_push_token" => {
            // Wave 3.4 — phone hands its FCM/APNs token to the desktop
            // so the dispatcher can route inbound events to the device
            // when no WS subscription is live. Idempotent: re-registering
            // overwrites the previous record.
            let provider_str: String = required(&args, "provider")?;
            let token: String = required(&args, "token")?;
            let provider = match provider_str.as_str() {
                "fcm" => cognia_companion::push::PushProvider::Fcm,
                "apns" => cognia_companion::push::PushProvider::Apns,
                "hms" => cognia_companion::push::PushProvider::Hms,
                other => {
                    return Err(RpcError::malformed(format!(
                        "register_push_token.provider must be 'fcm', 'apns', or 'hms', got '{other}'"
                    )));
                }
            };
            let app_version: Option<String> = optional(&args, "app_version")?;
            let device_locale: Option<String> = optional(&args, "device_locale")?;
            let registry = person_push_registry(state);
            registry.register(cognia_companion::push::PushTokenRecord {
                    device_id: device_id.to_string(),
                    provider,
                    token,
                    app_version,
                    device_locale,
                    registered_at: chrono::Utc::now().timestamp_millis(),
                });
            Ok(Value::Null)
        }

        "revoke_push_token" => {
            // Phone explicitly clears its token (sign-out / token rotation).
            person_push_registry(state).revoke(device_id);
            Ok(Value::Null)
        }

        "remote_notification_publish" => {
            host.headless()
                .ok_or_else(|| RpcError::headless_host_required(name))?;
            let title: String = required(&args, "title")?;
            let body: String = required(&args, "body")?;
            let level: Option<String> = optional(&args, "level")?;
            let level = level.unwrap_or_else(|| "info".into());
            if title.trim().is_empty() || title.len() > 160 || title.chars().any(char::is_control) {
                return Err(RpcError::malformed(
                    "remote_notification_publish.title must be 1..160 printable bytes".into(),
                ));
            }
            if body.trim().is_empty() || body.len() > 2_000 {
                return Err(RpcError::malformed(
                    "remote_notification_publish.body must be 1..2000 bytes".into(),
                ));
            }
            if !matches!(level.as_str(), "info" | "success" | "warning" | "error") {
                return Err(RpcError::malformed(
                    "remote_notification_publish.level is invalid".into(),
                ));
            }
            let href: Option<String> = optional(&args, "href")?;
            if href.as_deref().is_some_and(|value| {
                !value.starts_with('/') || value.starts_with("//") || value.len() > 512
            }) {
                return Err(RpcError::malformed(
                    "remote_notification_publish.href must be an app-relative path".into(),
                ));
            }
            let id: Option<String> = optional(&args, "id")?;
            let id = id.unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
            if id.trim().is_empty() || id.len() > 128 || id.chars().any(char::is_control) {
                return Err(RpcError::malformed(
                    "remote_notification_publish.id must be 1..128 printable bytes".into(),
                ));
            }
            // Optional originating subsystem (`NotificationSource` on the TS
            // side: scheduler / workflow / connector / …) so a companion files
            // the record under the right source preference. Free-form but
            // bounded; the client falls back to `system` when absent/unknown.
            let source: Option<String> = optional(&args, "source")?;
            if source.as_deref().is_some_and(|value| {
                value.trim().is_empty()
                    || value.len() > 64
                    || !value
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ':')
            }) {
                return Err(RpcError::malformed(
                    "remote_notification_publish.source must be 1..64 [A-Za-z0-9_:-] bytes".into(),
                ));
            }
            let created_at = chrono::Utc::now().timestamp_millis();
            let payload = json!({
                "id": id,
                "title": title,
                "body": body,
                "level": level,
                "href": href,
                "source": source,
                "createdAt": created_at,
            });
            let frame = match cognia_companion::person_partition::current() {
                Some(person) => state.event_bus.publish_person(
                    "notification://remote".to_string(),
                    payload,
                    person.local_account_id,
                ),
                None => state
                    .event_bus
                    .publish("notification://remote".to_string(), payload),
            };
            person_remote_notifications(state).record(
                cognia_companion::remote_notifications::RemoteNotificationRecord {
                    id: id.clone(),
                    title,
                    body,
                    level,
                    href,
                    source,
                    created_at,
                    seq: frame.seq,
                },
            );
            Ok(json!({ "id": id }))
        }

        "remote_notification_list" => {
            let page_request = cognia_companion::paging::PageRequest::from_args(&args)
                .map_err(|error| RpcError::malformed(error.to_string()))?;
            let since_created_at: Option<i64> = optional(&args, "sinceCreatedAt")?;
            if since_created_at.is_some_and(|ts| ts < 0) {
                return Err(RpcError::malformed(
                    "remote_notification_list.sinceCreatedAt must be >= 0".into(),
                ));
            }
            let now_ms = chrono::Utc::now().timestamp_millis();
            let items = person_remote_notifications(state).list_since(since_created_at, now_ms);
            let page = cognia_companion::paging::Page::slice_all(items, &page_request, 100)
                .map_err(|error| RpcError::malformed(error.to_string()))?;
            serde_json::to_value(page).map_err(|error| RpcError::internal(error.to_string()))
        }

        "sync_list_tables" => {
            // Wave 3.5 introspection — surface every registered Dexie
            // table the phone is allowed to mirror. Used by the mobile
            // shell to discover plugin-added tables without a release.
            let descriptors = if cognia_companion::person_partition::current().is_some() {
                default_sync_registry().list()
            } else { state.sync_registry.list() };
            let payload: Vec<serde_json::Value> = descriptors
                .into_iter()
                .map(|d| {
                    serde_json::json!({
                        "name": d.name,
                        "description": d.description,
                        "hasTombstones": d.has_tombstones,
                    })
                })
                .collect();
            Ok(serde_json::json!({ "tables": payload }))
        }

        "sync_pull" => {
            let table: String = required(&args, "table")?;
            let since: i64 = optional::<i64>(&args, "since")?.unwrap_or(0);
            let content_protocol_version = optional::<u64>(&args, "content_protocol_version")?;
            let cursor = optional::<String>(&args, "cursor")?;
            if cursor.as_ref().is_some_and(|value| value.len() > 4096) {
                return Err(RpcError::malformed("sync cursor exceeds 4096 bytes".into()));
            }
            validate_content_protocol(&table, content_protocol_version)?;
            let tenant_id = tenant_id.ok_or_else(|| {
        RpcError::forbidden("sync_pull requires an account-bound device principal")
            })?;
            // Wave 3.5 — table allowlist now lives on the declarative
            // `SyncTableRegistry` (`sync_registry.rs`) so plugins can
            // register new tables at boot without a code edit here.
            // The `with_defaults()` factory seeds the 9 Wave 1+2 tables.
            if !(if cognia_companion::person_partition::current().is_some() {
                default_sync_registry().contains(&table)
            } else { state.sync_registry.contains(&table) }) {
                return Err(RpcError::malformed(format!(
                    "table '{table}' is not exposed to mobile sync"
                )));
            }
            let bridge = cognia_companion::ws_bridge::sync_bridge(state);
            // Connected brain first, desktop WebView second (ADR-0059 R4/R5);
            // 503 while a headless server's brain is down — sync has no
            // degraded-store path.
            let transport = cognia_companion::ws_bridge::resolve_bridge_transport(state)
                .map_err(RpcError::service_unavailable)?;
            let transport = cognia_companion::data_plane::PairedReaderTransport::bind_device(
                transport,
                paired_reader,
                device_id,
            );
            // The principal's `tenant_id` is a *tenant*; the responder on the
            // far side (`desktop-sync-source`) checks it against its unlocked
            // local account id and refuses a mismatch. Translating here is the
            // same fix applied to `companion://device-paired`: two id spaces
            // that only matched while the tenant was a hardcoded literal.
            let account_namespace =
                cognia_companion::person_partition::current().map(|person| person.local_account_id)
                    .unwrap_or_else(|| cognia_companion::host_identity::event_namespace_for_tenant(tenant_id));
            bridge
                .pull(
                    transport.as_ref(),
                    table,
                    since,
                    account_namespace,
                    content_protocol_version,
                    cursor,
                    cognia_companion::sync_bridge::DEFAULT_TIMEOUT,
                )
                .await
                .map_err(RpcError::internal)
        }

        // ── Desktop-message bridge (Mobile completeness P2) ──────────────────
        //
        // Every message / session RPC routes through `DataPlane::pick`: the
        // connected headless brain, or the desktop WebView. With neither it
        // answers the retryable `HOST_UNAVAILABLE`.

        // The four session-scoped message arms answer in the transcript
        // vocabulary: a session this Host does not hold is `SESSION_NOT_FOUND`
        // (400), not an `internal_error` (500) a client can only print.
        "message_update" => {
            let session_id: String = required(&args, "session_id")?;
            let message_id: String = required(&args, "message_id")?;
            let updates: Value = required(&args, "updates")?;
            let dp = pick_data_plane(state)?.for_paired_reader(paired_reader);
            dp.update_message(session_id, message_id, updates)
                .await
                .map_err(RpcError::transcript)
        }

        "message_delete" => {
            let session_id: String = required(&args, "session_id")?;
            let message_id: String = required(&args, "message_id")?;
            let dp = pick_data_plane(state)?.for_paired_reader(paired_reader);
            dp.delete_message(session_id, message_id)
                .await
                .map_err(RpcError::transcript)
        }

        // Paging (ADR-0175): the wire takes pageSize and pageToken and
        // answers {items, nextPageToken}. The bridge still pages by offset
        // underneath, so the token carries the offset.
        "session_list" | "message_get_by_session" if args.get("workspaceId").is_some() => {
            scoped_history_page(name, &args, state, host, device_id, tenant_id).await
        }
        "session_list" => {
            let page = page_request(&args)?;
            let updated_before: Option<i64> = optional(&args, "updatedBefore")?;
            let offset = page.offset().map_err(paging_error)?;
            let limit = page.page_size_or(cognia_companion::paging::DEFAULT_PAGE_SIZE);
            let dp = pick_data_plane(state)?.for_paired_reader(paired_reader);
            let legacy = dp
                .list_sessions(limit, wire_offset(offset)?, updated_before)
                .await
                .map_err(RpcError::transcript)?;
            Ok(cognia_companion::paging::Page::from_legacy_offset_page(legacy, "rows", offset)
                .into_value_with(serde_json::Map::new()))
        }

        "message_get_by_session" => {
            let session_id: String = required(&args, "session_id")?;
            let page = page_request(&args)?;
            let offset = page.offset().map_err(paging_error)?;
            let limit = page.page_size_or(cognia_companion::paging::DEFAULT_PAGE_SIZE);
            let dp = pick_data_plane(state)?.for_paired_reader(paired_reader);
            let legacy = dp
                .get_messages_by_session(session_id, Some(limit), Some(wire_offset(offset)?))
                .await
                .map_err(RpcError::transcript)?;
            Ok(cognia_companion::paging::Page::from_legacy_offset_page(legacy, "rows", offset)
                .into_value_with(serde_json::Map::new()))
        }

        "transcript_capabilities" => {
            let dp = pick_data_plane(state)?.for_paired_reader(paired_reader);
            dp.transcript_capabilities()
                .await
                .map_err(RpcError::internal)
        }

        "session_timeline" => {
            let session_id: String = required(&args, "session_id")?;
            let direction: Option<String> = optional(&args, "direction")?;
            let cursor: Option<String> = optional(&args, "cursor")?;
            let limit: Option<u32> = optional(&args, "limit")?;
            let dp = pick_data_plane(state)?.for_paired_reader(paired_reader);
            dp.session_timeline(session_id, direction, cursor, limit)
                .await
                .map_err(RpcError::transcript)
        }

        "session_turn_messages" => {
            let session_id: String = required(&args, "session_id")?;
            let turn_key: String = required(&args, "turn_key")?;
            let revision: u64 = required(&args, "revision")?;
            let detail_revision: u64 = required(&args, "detail_revision")?;
            let page = page_request(&args)?;
            let cursor = page.cursor().map_err(paging_error)?;
            let dp = pick_data_plane(state)?.for_paired_reader(paired_reader);
            let legacy = dp
                .session_turn_messages(
                    session_id,
                    turn_key,
                    revision,
                    detail_revision,
                    cursor,
                    page.page_size,
                )
                .await
                .map_err(RpcError::transcript)?;
            let (page, extras) = cognia_companion::paging::Page::from_legacy_cursor_page(
                legacy,
                "messages",
                "nextCursor",
                "hasMore",
                &["revision", "detailRevision", "total", "approximateBytes"],
            );
            Ok(page.into_value_with(extras))
        }

        "message_send" => {
            let session_id: String = required(&args, "session_id")?;
            let content: String = required(&args, "content")?;
            let role: Option<String> = optional(&args, "role")?;
            let dp = pick_data_plane(state)?.for_paired_reader(paired_reader);
            dp.send_message(session_id, content, role)
                .await
                .map_err(RpcError::transcript)
        }

        // ── Rust-owned background jobs and durable monitors ─────────────────
        // These calls never depend on a renderer bridge, so they keep working
        // on a headless host and when the desktop WebView is suspended.
        "background_job_list" => cognia_jobs::host::dispatch_host_rpc("jobs.list", &args)
            .await
            .map_err(RpcError::internal),
        "background_job_read" => cognia_jobs::host::dispatch_host_rpc("jobs.read", &args)
            .await
            .map_err(RpcError::internal),
        "background_job_kill" => cognia_jobs::host::dispatch_host_rpc("jobs.kill", &args)
            .await
            .map_err(RpcError::internal),
        "background_job_spawn_scheduled" => {
            let task_id: String = required(&args, "taskId")?;
            let command: String = required(&args, "command")?;
            let cwd: std::path::PathBuf = required(&args, "cwd")?;
            let label: Option<String> = optional(&args, "label")?;
            let start_key: Option<String> = optional(&args, "startKey")?;
            let max_runtime_ms: Option<u64> = optional(&args, "maxRuntimeMs")?;
            cognia_jobs::commands::background_job_spawn_scheduled(
                task_id,
                command,
                cwd,
                label,
                start_key,
                max_runtime_ms,
            )
            .await
            .map_err(RpcError::internal)
        }
        // A chat composer's `!` line on a paired client. The argv arrives
        // already built from the caller's configured shell; the session id
        // only names the (prefixed) owner the job is filed under.
        "background_job_spawn_session" => {
            let session_id: String = required(&args, "sessionId")?;
            let command: String = required(&args, "command")?;
            let program: String = required(&args, "program")?;
            let argv: Vec<String> = optional(&args, "args")?.unwrap_or_default();
            let cwd: std::path::PathBuf = required(&args, "cwd")?;
            let label: Option<String> = optional(&args, "label")?;
            cognia_jobs::commands::background_job_spawn_session(session_id, command, program, argv, cwd, label)
                .await
                .map_err(RpcError::internal)
        }
        "background_job_extend" => {
            let job_id: String = required(&args, "jobId")?;
            cognia_jobs::commands::background_job_extend(job_id)
                .await
                .map_err(RpcError::internal)
        }
        "background_job_settlements" => {
            let jobs_after: Option<Value> = optional(&args, "jobsAfter")?;
            let monitors_after: Option<Value> = optional(&args, "monitorsAfter")?;
            cognia_jobs::commands::background_job_settlements(jobs_after, monitors_after)
                .await
                .map_err(RpcError::internal)
        }
        "background_job_claim_delivery" => {
            let kind: String = required(&args, "kind")?;
            let id: String = required(&args, "id")?;
            let consumer: String = required(&args, "consumer")?;
            cognia_jobs::commands::background_job_claim_delivery(kind, id, consumer)
                .await
                .map_err(RpcError::internal)
        }
        "background_monitor_list" => cognia_jobs::host::dispatch_host_rpc("monitors.list", &args)
            .await
            .map_err(RpcError::internal),
        "background_monitor_cancel" => cognia_jobs::host::dispatch_host_rpc("monitors.cancel", &args)
            .await
            .map_err(RpcError::internal),
        "background_monitor_register_scheduled" => {
            let task_id: String = required(&args, "taskId")?;
            let condition: cognia_jobs::MonitorCondition = required(&args, "condition")?;
            let expires_at_ms: Option<i64> = optional(&args, "expiresAtMs")?;
            let label: Option<String> = optional(&args, "label")?;
            let start_key: Option<String> = optional(&args, "startKey")?;
            cognia_jobs::commands::background_monitor_register_scheduled(
                task_id,
                condition,
                expires_at_ms,
                label,
                start_key,
            )
            .await
                .map_err(RpcError::internal)
        }

        // ── Durable workflow waitpoints ─────────────────────────────────────
        // Which store is authoritative depends on the host, so these two
        // commands take one of two paths.
        //
        // Headless: the brain's Dexie is the only copy. The sole writer of the
        // Rust `workflow_waitpoint` table is the `workflow_waitpoint_create`
        // Tauri command, and a Node brain cannot reach it —
        // `lib/workflow/runtime/tauri-bridge.ts` short-circuits every native
        // call to `null` off-Tauri. So route to the brain's TS arms in
        // `lib/companion/desktop-write-source.ts`. Answering from the
        // always-empty local mirror instead left the phone's pending-approvals
        // card permanently blank on a cloud host and let every approval gate
        // run out its timeout onto the `rejected` branch.
        "workflow_approval_list" | "workflow_approval_respond"
            if waitpoint_command_needs_ts_authority(
                name,
                host.headless().is_some(),
            ) =>
        {
            let args = inject_caller_device_id(name, args, device_id);
            let bridge = cognia_companion::ws_bridge::writes_bridge(state);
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
                .map_err(|error| map_desktop_write_bridge_error(name, error))
        }

        // Tauri: host-owned SQLite is the authority — the renderer mirrors every
        // waitpoint into it, so a paired device can decide while the WebView is
        // asleep and the renderer observes the terminal row when it resumes
        // polling (`getWorkflowWaitpoint` reads native-first).
        "workflow_approval_list" => {
            let rows = super::service_plane::workflow_state(host)?
                .mirror
                .list_pending_waitpoints()
                .map_err(|error| RpcError::internal(error.to_string()))?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            let approvals: Vec<Value> = rows
                .into_iter()
                .filter_map(|row| answerable_approval(row, now))
                .collect();
            Ok(json!({ "approvals": approvals }))
        }
        "workflow_approval_respond" => {
            let approval_id: String = required_aliased(&args, "approval_id", "approvalId")?;
            let decision: String = required(&args, "decision")?;
            if decision != "approved" && decision != "rejected" {
                return Err(RpcError::malformed(
                    "workflow_approval_respond.decision must be 'approved' or 'rejected'"
                        .to_string(),
                ));
            }
            let resolved_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0);
            let input = cognia_scheduling::workflow::types::WorkflowWaitpointDecisionInput {
                id: approval_id.clone(),
                status: if decision == "approved" {
                    "resolved".to_string()
                } else {
                    "rejected".to_string()
                },
                resolution: json!({
                    "outcome": decision,
                    "respondedBy": format!("device:{device_id}"),
                    "resolvedAt": resolved_at,
                }),
                updated_at: resolved_at,
            };
            let (changed, current) = {
                let workflow = super::service_plane::workflow_state(host)?;
                let changed = workflow.mirror.decide_waitpoint(&input);
                let current = workflow.mirror.get_waitpoint(&approval_id);
                (changed, current)
            };
            let changed = changed.map_err(|error| RpcError::internal(error.to_string()))?;
            let current = current.map_err(|error| RpcError::internal(error.to_string()))?;
            Ok(if changed {
                json!({ "ok": true })
            } else {
                match current {
                    // Still pending after a refused decision: the answer came
                    // after the deadline (the mirror's CAS refuses those).
                    Some(row) if row.status == "pending" => {
                        json!({ "ok": false, "reason": "expired" })
                    }
                    Some(_) => json!({ "ok": false, "reason": "already-decided" }),
                    None => json!({ "ok": false, "reason": "not-found" }),
                }
            })
        }

        // ── Desktop-write bridge (Wave 2 mutating RPCs) ──────────────────────
        // All commands route through one generic bridge that emits
        // `companion://desktop-write-request` with `{ command, payload }`.
        // The desktop WebView dispatches by command name and resolves via
        // the `companion_desktop_write_response` Tauri command.
        "character_upsert"
        | "character_delete"
        | "character_bind_twin"
        | "skill_set_enabled"
        | "plugin_set_enabled"
        // Whether this Host trusts a plugin's unsandboxed code (ADR-0258 §4,
        // `lib/plugin/lifecycle/host-frontend-trust.ts`). The change is
        // interactive: the admin lease is checked before the arm.
        | "plugin_frontend_trust_get"
        | "plugin_frontend_trust_set"
        // Cogsets (ADR-0209): a paired client switches the host's cogset, and
        // records where an install it drove came from, in the host's tables.
        | "plugin_cogset_activate"
        | "plugin_install_origin_record"
        // Issue tracker writes from a paired phone (spec 2026-09-06 D8). The
        // TS arm re-runs the board's own gates, so a stale phone cannot move
        // an issue the runtime currently owns.
        | "issue_apply_action"
        | "issue_create"
        // MCP server enable/disable + per-tool deny rules. Definition CRUD is
        // deliberately absent: it carries credentials and a trust decision.
        | "mcp_set_enabled"
        | "mcp_set_tool_rules"
        | "adapter_update_policy"
        // A whole connector instance from another device of the account, or a
        // change to one this host runs (ADR-0224). Interactive: the admin
        // lease is checked before the arm, and the TS side keeps secrets out.
        | "adapter_instance_mutate"
        // A copy of another device's workspace for the always-on work bound
        // to it (ADR-0224). Interactive, like the move it belongs to.
        | "project_mutate"
        // The workspace's environments (ADR-0281). The two writes are
        // interactive, and the lease checked before the arm is bound to these
        // very arguments (`admin_lease::approval_covers_one_change`).
        | "project_environment_list"
        | "project_environment_preview"
        | "project_environment_save"
        | "project_environment_delete"
        | "twin_profile_get"
        | "host_capabilities"
        | "host_feature_manifest"
        | "host_state_snapshot"
        | "host_state_submit"
        | "host_state_status"
        | "provider_diagnostics_status"
        | "provider_diagnostics_history"
        | "provider_diagnostics_start"
        | "provider_diagnostics_cancel"
        // A client whose turns run here manages this host's inference engines
        // (`lib/ai/local-engine/host-rpc.ts`). The read is ungated like the
        // other reads; the change is gated by CONTROL_COMMANDS.
        | "provider_local_engine_read"
        | "provider_local_engine_mutate"
        // The plugin tools and skills a paired device's chat may use (ADR-0258
        // §5, `lib/plugin/agent-catalog/host-catalog.ts`). Server stamps
        // `pairedReader`: only the owner's devices get any.
        | "plugin_agent_catalog_get"
        // "Other tools" (ADR-0279, `lib/plugin/discovery/host-rpc.ts`). Reading
        // starts programs, so it needs the same grant as the changes.
        | "discovery_read"
        | "discovery_mutate"
        | "mcp_sign_in"
        // Full-text conversation history search and permalink message lookup from
        // a paired device. Server stamps `pairedReader` before bridging.
        | "session_history_search"
        | "session_message_find"
        // `@msg:` / `@prompt:` / `^` from a paired device, which syncs only the
        // recent end of each conversation. Reads, answered by the host's own
        // history search in `lib/chat/mentions/host-reference-rpc.ts`.
        | "session_reference_search"
        | "session_reference_snapshot"
        | "perf_close_lease"
        | "perf_hotspots"
        | "perf_lease_snapshot"
        | "perf_list_traces"
        | "perf_open_lease"
        | "perf_read_observations"
        | "perf_renew_lease"
        | "perf_trace_close"
        | "perf_trace_open"
        | "perf_trace_read_chunk"
        | "perf_system_details"
        // Mobile outbound-queue RPCs — same generic bridge, different
        // TS-side dispatch arms in `lib/companion/desktop-write-source.ts`.
        | "connector_send"
        // ADR-0131 cross-shell inbox relay — a phone / web companion /
        // desktop driving this host enqueues the real outbound job here;
        // the TS arm replays idempotently on `request.metadata.idempotencyKey`.
        | "connector_inbound_recovery_get"
        | "connector_history_get"
        | "connector_history_load"
        | "connector_unfinished_resolve"
        | "connector_inbound_recovery_resolve"
        | "connector_enqueue_outbound"
        | "connector_approve_draft"
        | "connector_reject_draft"
        | "workflow_trigger_manual"
        | "workflow_human_input_list"
        | "workflow_human_input_submit"
        | "workflow_placement_probe"
        | "workflow_handoff_create"
        // ADR-0136 placement: a Workflow App run another Host admitted, and
        // that Host's reads/cancel of it. Explicit request schemas; caller id
        // injected (the TS arms scope every run to it).
        | "workflow_app_handoff_create"
        | "workflow_handoff_run_get"
        | "workflow_handoff_run_cancel"
        | "twin_ingest_source"
        // The Bot control plane. Sharing this arm is safe because all three
        // carry an EXPLICIT request schema in
        // `protocol/companion-request-schemas.json`, and an explicit schema
        // wins over the one `extractCommandArgumentSchemas` would derive from
        // the arm and hand to every name in it.
        | "bot_trigger_set_armed"
        | "bot_installation_mutate"
        | "integration_github_account_connect_from_secret"
        | "bot_console_read"
        | "bot_run_manual"
        | "bot_delivery_replay"
        // The remote pet page (ADR-0219, amended by ADR-0273 §12): a paired
        // phone reads the DESKTOP pet and quiets it. The TS arms
        // (`lib/pet/remote/host-dispatch.ts`) run in the renderer that holds
        // the pet's state; a headless Node backend refuses the write with
        // `headless-host`. Each carries an explicit request schema.
        | "pet_get"
        | "pet_dnd_set"
        // A paired device's Files page (ADR-0223 §9): the host's library, read
        // and managed by its own writers in the renderer
        // (`lib/files-library/remote/host-dispatch.ts`); a headless Node backend
        // answers every arm `headless_host`. Each carries an explicit request
        // schema, and the caller id is injected below: the keyed writes and
        // the upload staging are scoped to the device.
        | "files_library_list"
        | "files_library_folder_list"
        | "files_library_collection_list"
        | "files_library_search"
        | "files_library_get"
        | "files_library_access_get"
        | "files_library_read_chunk"
        | "files_library_favorite"
        | "files_library_tags_set"
        | "files_library_move"
        | "files_library_trash"
        | "files_library_restore"
        | "files_library_purge"
        | "files_library_touch"
        | "files_library_rename"
        | "files_library_duplicate"
        | "files_library_attach"
        | "files_library_folder_create"
        | "files_library_folder_rename"
        | "files_library_folder_move"
        | "files_library_folder_style"
        | "files_library_folder_delete"
        | "files_library_collection_upsert"
        | "files_library_collection_delete"
        | "files_library_upload_init"
        | "files_library_upload_chunk"
        | "files_library_upload_commit"
        | "files_library_upload_abort"
        // Glance on a paired phone (ADR-0225 §7): the phone leases the
        // desktop's glance snapshot, asks for a re-read, or turns quota
        // queries on for a vault account. The arms
        // (`lib/glance/remote/host-dispatch.ts`) run in the renderer whose
        // publisher builds the snapshots, which then ride `glance://update`;
        // a headless Node backend answers every one `headless_host`. Each carries an
        // explicit request schema. Only the subscribe has the caller id
        // injected: the renderer keys each lease on the verified device plus
        // the phone's consumer id.
        | "glance_subscribe"
        | "glance_request"
        | "glance_quota_enable"
        // ADR-0060 — device capability report; TS arm persists onto the
        // caller's `pairedDevices` row (caller id injected below).
        | "device_capabilities_report"
        // Remote Session Control — attach/detach a remote watcher + steer
        // host goal loops. Same generic bridge; TS-side dispatch arms live in
        // `lib/companion/desktop-write-source.ts`. Gated by CONTROL_COMMANDS.
        | "session_mark_read"
        | "session_mark_unread"
        | "session_set_attention"
        // A paired device asks the person at the desktop window to go on in
        // Source Control where it is (`lib/scm/host-writes.ts`). Only the
        // desktop advertises it: a headless host has no window to ask in.
        | "source_control_handoff_offer"
        | "session_attach"
        | "session_detach"
        // ADR-0177 team rooms — a companion hands a room turn to this host's
        // process-wide runner (`lib/companion/room-write-handlers.ts`), which
        // answers on acceptance and streams member events back, and a member's
        // hand-off to a Squad is decided there (ADR-0252 §4). Each carries an
        // explicit request schema in `protocol/companion-request-schemas.json`.
        | "room_send"
        | "room_stop"
        | "room_squad_handoff_decide"
        // Remote Session Control — chunked attachment upload. The chunk arm is
        // the only bridged command whose body is dominated by payload rather
        // than parameters; it is sized against the RPC body ceiling, not the
        // file (see `limits.attachmentUploadChunkBytes`).
        | "session_attachment_upload_init"
        | "session_attachment_upload_chunk"
        | "session_attachment_upload_commit"
        | "session_attachment_upload_abort"
        | "goal_pause"
        | "goal_resume"
        | "goal_stop"
        // The rest of the goal lifecycle (`lib/companion/desktop-write-source.ts`
        // goal arms). Gated by CONTROL_COMMANDS like the three above.
        | "goal_accept"
        | "goal_delete"
        | "goal_continue"
        | "goal_verify_retry"
        // The subgoal checklist (same file's `goal_subgoal*` arms): generation
        // calls the model in the renderer, through the Subgoals tab's own
        // generator and PII gate. Gated by CONTROL_COMMANDS.
        | "goal_subgoals_generate"
        | "goal_subgoal_mark"
        | "goal_subgoals_clear"
        // Agent-Team board control (team-board CQRS) — same generic bridge;
        // TS arms in `lib/companion/agent-team-write-handlers.ts` validate
        // through the shared `canMoveTask` guard. Gated by CONTROL_COMMANDS.
        | "team_task_move"
        | "team_task_create"
        | "team_task_comment"
        | "team_run_start"
        // ADR-0169 run control: the cockpit's `RunControlCommand` from a
        // paired device, through the same TS gate. Gated by CONTROL_COMMANDS.
        | "execution_run_control"
        | "execution_run_detail"
        // ADR-0224: parked approvals. The TS arms (`lib/execution/run-approvals.ts`)
        // serve only pending tool and Bot approvals, and answer through the
        // same control gate as the arm above.
        | "execution_run_approval_list"
        | "execution_run_approval_respond"
        // ADR-0188 companion RPC: Router + Fusion runs for a paired device.
        // The TS arm (`lib/router-fusion/gate/companion-bridge.ts`) runs the
        // Run API with the injected `callerDeviceId` as the run's actor, and
        // refuses with ROUTER_FUSION_DISABLED while the companion switch is
        // off. Sharing this arm is safe because all four carry an explicit
        // request contract (`scripts/build/companion-request-schema-contracts.mjs`).
        | "execution_run_create"
        | "execution_run_resume"
        | "execution_run_get"
        | "execution_run_events"
        // Single-Agent task board control — TS arms validate Agent ownership,
        // state-machine moves, and Scheduler lifecycle actions.
        | "agent_task_start"
        | "agent_task_pause"
        | "agent_task_resume"
        | "agent_task_cancel"
        | "agent_task_comment"
        | "agent_task_move"
        // Wave 4.1 — Workflow CRUD, Twin source/job control, conversation
        // overrides, and app-data backup. Same generic bridge; TS-side dispatch
        // arms live in `lib/companion/desktop-write-source.ts`. Destructive
        // members are gated by CONTROL_COMMANDS; reads are in READ_ONLY_COMMANDS.
        | "workflow_create"
        | "workflow_update"
        | "workflow_delete"
        | "workflow_publish"
        | "workflow_folder_upsert"
        | "workflow_folder_delete"
        // The keys workflow steps send. The TS arm seals them in this Host's secret
        // store; the status names ids and sites, and no arm answers a key.
        | "workflow_credential_set"
        | "workflow_credential_delete"
        | "workflow_credential_status"
        | "workflow_run_list"
        // A paired editor's draft preview of this Host's saved copy (WF-10,
        // WF-15) and a paired run detail's step events, paged by the TS arm
        // on `afterSequence` (WF-23; events never ride companion sync).
        | "workflow_preview_run"
        | "workflow_run_events_list"
        | "workflow_cancel_run"
        // Clears the history of ended runs. The TS arm keeps every run that is
        // still going and answers how many it kept.
        | "workflow_run_delete"
        | "workflow_schedule_pause"
        | "workflow_schedule_resume"
        // App scheduler CRUD/data plane. The bridge resolves to the connected
        // brain first, so a remote desktop operates the host's durable Dexie
        // scheduler rather than its own local database.
        | "scheduled_task_list"
        | "scheduled_task_get"
        | "scheduled_task_runs"
        | "scheduled_task_preview_backfill"
        | "scheduled_task_run_snapshot"
        | "scheduled_task_get_run"
        | "scheduled_task_statistics"
        | "scheduled_task_upcoming"
        | "scheduled_task_export"
        | "scheduled_task_create"
        | "scheduled_task_update"
        | "scheduled_task_reschedule_next"
        | "scheduled_task_skip_next"
        | "scheduled_task_delete"
        | "scheduled_task_pause"
        | "scheduled_task_resume"
        | "scheduled_task_contact_lease"
        | "scheduled_task_run_now"
        | "scheduled_task_cancel_run"
        | "scheduled_task_cancel_bound_run"
        | "scheduled_task_backfill"
        | "scheduled_task_backfill_batch"
        | "scheduled_task_resend_notification"
        | "scheduled_task_import"
        | "scheduled_task_commit_import"
        | "scheduled_task_cleanup"
        | "scheduled_task_emit_event"
        // ADR-0061 — HITL approval gate; respond gets callerDeviceId
        // injected below so the responder identity is spoof-proof.
        // ADR-0061 — chunked result for a desktop-issued remote step.
        | "workflow_step_result"
        | "twin_delete"
        | "twin_source_list"
        | "twin_source_update"
        | "twin_source_delete"
        | "twin_job_status"
        | "twin_job_cancel"
        | "twin_job_pause"
        | "twin_job_resume"
        | "twin_job_retry"
        | "twin_create"
        | "twin_source_create"
        | "twin_draft_review"
        | "twin_profile_update"
        | "goal_create"
        | "goal_update"
        | "goal_status"
        | "goal_verification_options"
        // Radar suggestions for a paired device; the TS arm is
        // `lib/radar/host-writes.ts`. The decision is gated by CONTROL_COMMANDS.
        | "radar_suggestion_list"
        | "radar_suggestion_get"
        | "radar_suggestion_decide"
        // Long-term memory (ADR-0069) — same generic bridge; TS-side dispatch
        // arms in `lib/companion/desktop-write-source.ts` delegate to the
        // shared `lib/memory/api/*` helpers (PII gate, `external` provenance,
        // never procedural). Writes are gated by CONTROL_COMMANDS.
        | "memory_search"
        | "memory_list"
        | "memory_store"
        | "memory_update"
        | "memory_forget"
        | "memory_mutate"
        | "retrieval_profile_dek_export"
        | "conversation_overrides_update"
        | "backup_export"
        | "backup_import"
        // ADR-0056 Wave 4 — external-agent list (read) + update (enable/disable
        // + permission mode). TS-side dispatch arms in
        // `lib/companion/desktop-write-source.ts`.
        | "external_agent_list"
        | "external_agent_update"
        // Host-owned external-agent configurations. Same generic bridge:
        // the head/revision store lives in the renderer's Dexie, so the
        // authority is there and this only carries the call.
        | "external_agent_config_create"
        | "external_agent_config_delete"
        | "external_agent_config_duplicate"
        | "external_agent_config_get"
        | "external_agent_config_list"
        | "external_agent_config_reconcile"
        | "external_agent_config_update"
        // The Cognia models a configuration can run on through this Host's
        // gateway. Answered by the Host's TS layer because the eligibility rule
        // and the provider settings it reads live there.
        | "external_agent_cognia_models"
        // Run admission. The stamp a caller presents is checked against the
        // head here, so the answer to "may this run start" is decided by the
        // host that owns the configuration rather than by the browser that
        // asked. Not in MOBILE_OUTBOUND_COMMANDS on purpose: an admission
        // replayed from an offline queue would be answering a question about a
        // moment that has passed.
        | "external_agent_admit_run"
        | "external_agent_release_run"
        // The turn itself. It streams over `external-agent://session-event`
        // rather than through this call's response, so the RPC answers as soon
        // as the run is accepted — a client holding an RPC open for a whole
        // turn would lose it to any reconnect.
        | "external_agent_run_turn"
        | "external_agent_session_query"
        | "external_agent_session_mutate"
        | "external_agent_cancel_run"
        | "external_agent_resolve_decision"
        // Browser Companion — a captured page becomes a new session on the
        // renderer, so it rides the same generic bridge. Deliberately NOT in
        // CONTROL_COMMANDS: that gate maps to `GrantKind::Control`, and a
        // browser device holds none of those. Its authority is the descriptor
        // capability `browser.submit` / `browser.read-own` alone.
        | "browser_companion_capability"
        | "browser_context_submit"
        | "browser_context_list"
        | "browser_context_get"
        | "browser_context_result"
        | "browser_context_cancel"
        | "browser_attachment_upload_init"
        | "browser_attachment_upload_chunk"
        | "browser_attachment_upload_commit"
        | "browser_attachment_upload_abort" => {
            // The kill switch, checked per request rather than only at boot.
            //
            // `BrowserAccessConfig.enabled` used to be read exactly once, when
            // it decided whether to bind the listener. Switching it off left an
            // already-bound listener accepting submissions until the server
            // restarted — while the ADR promised a switch that stops them.
            // `companion_browser_access_set` now mirrors the saved value into
            // the process-global this reads, so it takes effect immediately.
            //
            // Only the writes — a submission, a stop, and staging the
            // attachments a submission will carry. The reads keep answering on
            // purpose: a browser that already started tasks must still be able
            // to see them and open them in Cognia, which is exactly what
            // "leaving existing sessions reachable" means. They are also polled
            // every few seconds, and this is a file read.
            if matches!(
                name,
                "browser_context_submit"
                    | "browser_context_cancel"
                    | "browser_attachment_upload_init"
                    | "browser_attachment_upload_chunk"
                    | "browser_attachment_upload_commit"
                    | "browser_attachment_upload_abort"
            )
                && !cognia_companion::browser_access::submissions_enabled()
            {
                return Err(RpcError::browser_submissions_disabled());
            }
            if matches!(
                name,
                "backup_export" | "backup_import" | "retrieval_profile_dek_export"
            ) && paired_reader != cognia_companion::data_plane::PairedReader::Owner
            {
                return Err((
                    StatusCode::FORBIDDEN,
                    Json(RpcError::new(
                        "paired_reader_not_owner",
                        "paired_reader_not_owner: backup and DEK export commands require owner authority",
                    )),
                ));
            }
            // ADR-0060: some TS dispatch arms must know the authenticated
            // caller device. Injected server-side (overwriting any
            // client-sent value) so a device can never spoof another's id.
            let args = if stamps_paired_reader(name) {
                paired_reader.stamp(args)
            } else {
                args
            };
            let args = inject_caller_device_id(name, args, device_id);
            let args = inject_caller_event_streams(name, args, device_id);
            let args = inject_caller_device_grants(name, args, state, device_id, tenant_id);
            // Browser Companion joins the HostState binding because its submit
            // arm reaches the same authority: it needs the verified account and
            // this Host's opaque id to construct the `message.enqueue` it
            // submits. The binding OVERWRITES whatever the client sent, which is
            // the whole point — a browser must not be able to name an account.
            let args = if super::host_state::COMMANDS.contains(&name)
                || (matches!(name, "host_feature_manifest" | "session_attach" | "session_detach")
                    && cognia_companion::person_partition::current().is_some())
                || super::BROWSER_COMPANION_COMMANDS.contains(&name)
            {
                super::host_state::bind_authority(args, state, tenant_id, device_id)?
            } else {
                args
            };
            // Paging (ADR-0175): the wire shape is pageSize/pageToken and
            // {items, nextPageToken}. The TS arms behind the bridge still take
            // limit/offset, so the translation lives here, on the host.
            let (args, paging) = bridged_page_args(name, args)?;
            let bridge = cognia_companion::ws_bridge::writes_bridge(state);
            // Connected brain first, desktop WebView second (ADR-0059 R4/R5).
            let transport = cognia_companion::ws_bridge::resolve_bridge_transport(state)
                .map_err(RpcError::service_unavailable)?;
            let result = bridge
                .dispatch(transport.as_ref(), name, args, bridge_timeout(name))
                .await
                .map_err(|error| {
                    if error.starts_with("personal_visibility_") { RpcError::transcript(error) }
                    else { map_desktop_write_bridge_error(name, error) }
                })?;
            // A submission or a stop just changed this browser's list: hint its
            // device socket (ADR-0228 §5) so a second panel or the badge sees
            // it without waiting for a poll. Best-effort by design.
            if matches!(name, "browser_context_submit" | "browser_context_cancel") {
                if let Some(tenant_id) = tenant_id {
                    cognia_companion::ws_browser_companion::notify_status(tenant_id, device_id);
                }
            }
            Ok(bridged_page_result(name, paging, result))
        }
        "thread_handoff_offer"
        | "thread_handoff_preflight"
        | "thread_handoff_accept"
        | "thread_handoff_commit"
        | "thread_handoff_abort"
        | "thread_handoff_status" => {
            let args = super::host_state::bind_authority(args, state, tenant_id, device_id)?;
            let bridge = cognia_companion::ws_bridge::writes_bridge(state);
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
                .map_err(|error| map_desktop_write_bridge_error(name, error))
        }
        // ADR-0188 companion RPC: a companion renderer answers a Router +
        // Fusion `call_reserve_request` this host's sidecar raised for a turn
        // that companion started; its own ledger reserved or refused the call.
        // The brain decides whether this host relays at all (its companion
        // switch is authoritative, `lib/router-fusion/gate/companion-bridge.ts`),
        // and only an `ok` verdict reaches the sidecar, as the same frame the
        // desktop renderer's `claude_call_reserve_decision` writes.
        //
        // Ownership is bound here, where the device is authenticated: the
        // reservation must be pending on a turn this very device sent
        // (`send_arm` registered its execution context, and the event bus
        // recorded the request under it as it published it). Any other caller
        // — another paired device, or one answering a host-started turn — is
        // refused before the brain is asked, and the verified origin is
        // stamped for the brain's own check. The request is consumed only once
        // the brain said relay, so a gate refusal leaves it answerable.
        "claude_call_reserve_respond" => {
            let session_id: String = required(&args, "sessionId")?;
            let request_id: String = required(&args, "requestId")?;
            let decision: String = required(&args, "decision")?;
            let attempt_id: Option<String> = optional(&args, "attemptId")?;
            let attempt_no: Option<u32> = optional(&args, "attemptNo")?;
            let code: Option<String> = optional(&args, "code")?;
            let message: Option<String> = optional(&args, "message")?;
            let registry = cognia_companion::remote_execution::global();
            let origin = match registry.session_response_origin(
                device_id,
                &session_id,
                &request_id,
                unix_time_ms(),
            ) {
                Ok(origin) => origin,
                Err(reason) => return Ok(reservation_answer_refusal(reason)),
            };
            let args = bind_reservation_origin(inject_caller_device_id(name, args, device_id), &origin);
            let bridge = cognia_companion::ws_bridge::writes_bridge(state);
            let transport = cognia_companion::ws_bridge::resolve_bridge_transport(state)
                .map_err(RpcError::service_unavailable)?;
            let verdict = bridge
                .dispatch(
                    transport.as_ref(),
                    name,
                    args,
                    cognia_companion::desktop_writes_bridge::DEFAULT_TIMEOUT,
                )
                .await
                .map_err(|error| map_desktop_write_bridge_error(name, error))?;
            if verdict.get("ok") != Some(&Value::Bool(true)) {
                return Ok(verdict);
            }
            if let Err(reason) = registry.consume_session_response(
                device_id,
                &session_id,
                &request_id,
                unix_time_ms(),
            ) {
                // Answered meanwhile, or retired by a later send: nothing is
                // written, so the sidecar never sees a second decision.
                return Ok(reservation_answer_refusal(reason));
            }
            claude_commands::claude_call_reserve_decision_impl(
                &host.sidecar_state(),
                session_id,
                request_id,
                decision,
                attempt_id,
                attempt_no,
                code,
                message,
            )
            .await
            .map_err(RpcError::internal)?;
            Ok(verdict)
        }
        unknown => Err(RpcError::unknown_command(unknown)),
    };
    result
}

/// Server-side stamp of the device that sent the turn a reservation belongs to
/// (`reservationOriginDeviceId`), read by the brain's relay verdict
/// (`lib/router-fusion/gate/companion-bridge.ts`). Always overwritten, so a
/// payload cannot name an origin of its own.
fn bind_reservation_origin(mut args: Value, origin_device_id: &str) -> Value {
    if let Value::Object(map) = &mut args {
        map.insert(
            "reservationOriginDeviceId".to_string(),
            Value::String(origin_device_id.to_string()),
        );
    }
    args
}

/// The Router + Fusion envelope a refused reservation answer returns, from the
/// registry's reason. Same `{ ok: false, error }` shape the brain's verdicts
/// use, so the answering renderer (`callReserveDecision` in `lib/ai/agent/execution/sidecar-client.ts`)
/// learns that nothing reached the sidecar.
fn reservation_answer_refusal(reason: &str) -> Value {
    let (status, code, message) = match reason {
        "REMOTE_RESPONSE_STALE" => (
            409,
            "RESERVATION_NOT_PENDING",
            "the reservation is not pending on this session",
        ),
        "REMOTE_PROXY_DISCONNECTED" => (
            410,
            "RESERVATION_EXPIRED",
            "the turn that raised this reservation has expired",
        ),
        _ => (
            403,
            "RESERVATION_NOT_OWNED",
            "only the device that started this turn may answer its reservations",
        ),
    };
    serde_json::json!({
        "ok": false,
        "error": { "status": status, "code": code, "message": message },
    })
}

/// ADR-0245. The root and account come from the Host, never from a device.
/// A distinct internal bridge command makes an old or disconnected brain
/// refuse the request rather than answer it from the global history store.
async fn scoped_history_page(
    name: &str,
    args: &Value,
    state: &SharedState,
    host: &dyn crate::rpc_host::RpcHost,
    device_id: &str,
    tenant_id: Option<&str>,
) -> Result<Value, (StatusCode, Json<RpcError>)> {
    use super::source_control::GitWorkspaceSource;
    let tenant = tenant_id.ok_or_else(|| RpcError::forbidden("account scope is required"))?;
    let workspace_id: String = required(args, "workspaceId")?;
    let source = GitWorkspaceSource::for_host(host);
    if args.get("root").is_some() || workspace_id.trim().is_empty() {
        return Err(RpcError::malformed("name a workspace by id".into()));
    }
    let (workspace, _) = source
        .resolve(tenant, workspace_id.trim(), "")
        .map_err(RpcError::forbidden)?;
    super::filesystem::confirm_grant_binds_root(device_id, tenant_id, name, args, &workspace.path)?;
    let page = page_request(args)?;
    let offset = page.offset().map_err(paging_error)?;
    let session_id: Option<String> = if name == "message_get_by_session" {
        Some(required(args, "session_id")?)
    } else {
        None
    };
    let payload = super::host_state::bind_authority(
        serde_json::json!({
            "workspaceId": workspace.workspace_id,
            "registeredPath": workspace.path,
            "headless": matches!(source, GitWorkspaceSource::HeadlessPolicy(_)),
            "sessionId": session_id,
            "before": optional::<i64>(args, "updatedBefore")?,
            "limit": page.page_size_or(25).min(50),
            "offset": wire_offset(offset)?,
        }),
        state,
        tenant_id,
        device_id,
    )?;
    let transport = cognia_companion::ws_bridge::resolve_bridge_transport(state)
        .map_err(RpcError::service_unavailable)?;
    let result = cognia_companion::ws_bridge::writes_bridge(state)
        .dispatch(
            transport.as_ref(),
            "workspace_history_read",
            payload,
            cognia_companion::desktop_writes_bridge::DEFAULT_TIMEOUT,
        )
        .await
        .map_err(RpcError::transcript)?;
    // Do not publish a page after a concurrent revocation or root change.
    let (current, _) = source
        .resolve(tenant, workspace_id.trim(), "")
        .map_err(RpcError::forbidden)?;
    if current.path != workspace.path {
        return Err(RpcError::forbidden("workspace changed"));
    }
    super::filesystem::confirm_grant_binds_root(device_id, tenant_id, name, args, &current.path)?;
    Ok(
        cognia_companion::paging::Page::from_legacy_offset_page(result, "rows", offset)
            .into_value_with(serde_json::Map::new()),
    )
}

/// An offset the bridge can take.
fn wire_offset(offset: u64) -> Result<u32, (StatusCode, Json<RpcError>)> {
    u32::try_from(offset).map_err(|_| RpcError::malformed("pageToken is out of range".to_string()))
}

/// The bridged list arms that page: the member each answers its rows under, and
/// the most rows it answers at once. All three take an offset, so a page that
/// comes back full issues a token. The cap is the TS arm's own: asking for more
/// than it gives would make every page look short, and the list would end at
/// the first one. `files_library_list` and `files_library_folder_list` are
/// deliberately absent: their TS arms read `pageSize`/`pageToken` and issue
/// their own tokens, so translating them here would page them twice.
const BRIDGED_PAGED_ARMS: &[(&str, &str, u32)] = &[
    (
        "workflow_run_list",
        "runs",
        cognia_companion::paging::MAX_PAGE_SIZE,
    ),
    // `MEMORY_LIST_MAX` in lib/memory/api/read-memory.ts.
    ("memory_list", "memories", 200),
    // `listBrowserContextSubmissions` in lib/browser-companion/service.ts.
    ("browser_context_list", "items", 50),
];

struct BridgedPaging {
    rows_key: &'static str,
    offset: u64,
    page_size: u32,
}

/// Translate pageSize/pageToken into the limit/offset the TS arm reads.
fn bridged_page_args(
    name: &str,
    args: Value,
) -> Result<(Value, Option<BridgedPaging>), (StatusCode, Json<RpcError>)> {
    let Some((_, rows_key, most)) = BRIDGED_PAGED_ARMS
        .iter()
        .find(|(arm, _, _)| *arm == name)
        .copied()
    else {
        return Ok((args, None));
    };
    let page = page_request(&args)?;
    let offset = page.offset().map_err(paging_error)?;
    let page_size = page
        .page_size_or(cognia_companion::paging::DEFAULT_PAGE_SIZE)
        .min(most);
    let mut object = match args {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    object.remove("pageSize");
    object.remove("pageToken");
    object.insert("limit".to_string(), Value::from(page_size));
    object.insert("offset".to_string(), Value::from(wire_offset(offset)?));
    Ok((
        Value::Object(object),
        Some(BridgedPaging {
            rows_key,
            offset,
            page_size,
        }),
    ))
}

/// Wrap the TS arm's legacy answer into the page envelope. A refusal shape
/// (`{ok: false}`) passes through untouched.
fn bridged_page_result(name: &str, paging: Option<BridgedPaging>, result: Value) -> Value {
    let Some(paging) = paging else {
        return result;
    };
    if result.get("ok").is_some_and(|ok| ok == &Value::Bool(false)) {
        return result;
    }
    let mut object = match result {
        Value::Object(map) => map,
        Value::Array(items) => {
            let mut map = serde_json::Map::new();
            map.insert(paging.rows_key.to_string(), Value::Array(items));
            map
        }
        other => {
            log::warn!("companion-api {name}: legacy page is not an object: {other}");
            return other;
        }
    };
    let items = match object.remove(paging.rows_key) {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    };
    object.remove("ok");
    let more = items.len() as u32 >= paging.page_size;
    let page = cognia_companion::paging::Page::from_offset(items, paging.offset, more);
    page.into_value_with(object)
}

/// One `workflow_approval_list` entry, or `None` for a row nobody can answer.
///
/// A pending row past its deadline stays `pending` until the run's waiter wakes
/// and writes `timed_out`, and a Host that slept through the deadline has no
/// waiter awake. The decision path already refuses such a row
/// (`arrivesAfterDeadline`), so listing it would only offer a phone buttons
/// that cannot work.
fn answerable_approval(
    row: cognia_scheduling::workflow::types::WorkflowWaitpointRow,
    now: i64,
) -> Option<Value> {
    if row.kind != "approval" && row.kind != "risk_gate" {
        return None;
    }
    if row.expires_at.is_some_and(|deadline| deadline <= now) {
        return None;
    }
    Some(json!({
        "approvalId": row.id,
        "runId": row.run_id,
        "workflowId": row.workflow_id,
        "stepId": row.step_id,
        "title": row.title.unwrap_or_else(|| "Approval required".to_string()),
        "message": row.message,
        "requestedAt": row.created_at,
        "timeoutAt": row.expires_at,
        "kind": row.kind,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn waitpoint(
        kind: &str,
        expires_at: Option<i64>,
    ) -> cognia_scheduling::workflow::types::WorkflowWaitpointRow {
        cognia_scheduling::workflow::types::WorkflowWaitpointRow {
            id: format!("apr_{kind}"),
            kind: kind.to_string(),
            status: "pending".to_string(),
            run_id: "run-1".to_string(),
            workflow_id: "wf-1".to_string(),
            step_id: "step-1".to_string(),
            key: "approval:run-1:step-1".to_string(),
            correlation_id: None,
            title: Some("Ship it?".to_string()),
            message: None,
            created_at: 1_000,
            not_before: 1_000,
            expires_at,
            resolution: None,
            notification_sent_at: None,
            resolution_notification_sent_at: None,
            updated_at: 1_000,
        }
    }

    #[test]
    fn approval_list_leaves_out_rows_past_their_deadline_and_other_kinds() {
        let now = 10_000;
        let live = answerable_approval(waitpoint("approval", Some(now + 1)), now).unwrap();
        assert_eq!(live["approvalId"], "apr_approval");
        assert_eq!(live["timeoutAt"], now + 1);
        assert!(answerable_approval(waitpoint("risk_gate", None), now).is_some());
        // A Host that slept through the deadline still holds the row as pending.
        assert!(answerable_approval(waitpoint("approval", Some(now)), now).is_none());
        assert!(answerable_approval(waitpoint("approval", Some(now - 1)), now).is_none());
        assert!(answerable_approval(waitpoint("event", None), now).is_none());
    }

    #[test]
    fn an_external_agent_turn_says_whether_the_owner_sent_it() {
        assert!(COMMANDS.contains(&"external_agent_run_turn"));
        assert!(stamps_paired_reader("external_agent_run_turn"));
        assert!(!stamps_paired_reader("external_agent_cancel_run"));
    }

    #[test]
    fn a_written_or_enabled_scheduled_task_says_whether_the_owner_sent_it() {
        for name in ["create", "update", "resume"] {
            assert!(stamps_paired_reader(&format!("scheduled_task_{name}")));
        }
        assert!(!stamps_paired_reader("scheduled_task_import"));
    }

    #[tokio::test]
    async fn hms_registration_and_revocation_work_on_a_headless_host() {
        let state = super::super::tests::test_state();
        let host = crate::headless::HeadlessServices::stub_for_tests();
        dispatch(
            "register_push_token",
            serde_json::json!({"provider":"hms", "token":"huawei-token"}),
            &state,
            &host,
            "hms-test-phone",
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            state.push_tokens.get("hms-test-phone").unwrap().provider,
            cognia_companion::push::PushProvider::Hms
        );
        dispatch(
            "revoke_push_token",
            serde_json::json!({}),
            &state,
            &host,
            "hms-test-phone",
            None,
            None,
        )
        .await
        .unwrap();
        assert!(state.push_tokens.get("hms-test-phone").is_none());
    }

    #[test]
    fn a_reservation_answer_is_refused_unless_the_caller_sent_the_turn() {
        let registry = cognia_companion::remote_execution::global();
        let session = "data-sync-reserve-owner-session";
        let context = registry.register("host-a", "device-owner", session, unix_time_ms());
        registry
            .register_pending(&context, "reserve-1")
            .expect("pending registers");

        let foreign = registry
            .session_response_origin("device-foreign", session, "reserve-1", unix_time_ms())
            .map_err(reservation_answer_refusal)
            .expect_err("a foreign device is refused");
        assert_eq!(foreign["ok"], Value::Bool(false));
        assert_eq!(foreign["error"]["status"], 403);
        assert_eq!(foreign["error"]["code"], "RESERVATION_NOT_OWNED");

        let origin = registry
            .session_response_origin("device-owner", session, "reserve-1", unix_time_ms())
            .expect("the owner is accepted");
        let bound = bind_reservation_origin(
            inject_caller_device_id(
                "claude_call_reserve_respond",
                serde_json::json!({
                    "sessionId": session,
                    "requestId": "reserve-1",
                    "callerDeviceId": "spoofed",
                    "reservationOriginDeviceId": "spoofed",
                }),
                "device-owner",
            ),
            &origin,
        );
        assert_eq!(bound["callerDeviceId"], "device-owner");
        assert_eq!(bound["reservationOriginDeviceId"], "device-owner");

        registry
            .consume_session_response("device-owner", session, "reserve-1", unix_time_ms())
            .expect("the owner's answer consumes the reservation");
        let replay = registry
            .consume_session_response("device-owner", session, "reserve-1", unix_time_ms())
            .map_err(reservation_answer_refusal)
            .expect_err("a second answer is refused");
        assert_eq!(replay["error"]["status"], 409);
        assert_eq!(replay["error"]["code"], "RESERVATION_NOT_PENDING");
    }

    #[test]
    fn a_host_started_turn_has_no_device_to_answer_its_reservations() {
        let registry = cognia_companion::remote_execution::global();
        let refusal = registry
            .session_response_origin(
                "device-any",
                "data-sync-host-started-session",
                "reserve-1",
                unix_time_ms(),
            )
            .map_err(reservation_answer_refusal)
            .expect_err("no remote context means no owner");
        assert_eq!(refusal["error"]["code"], "RESERVATION_NOT_OWNED");
        assert_eq!(
            reservation_answer_refusal("REMOTE_PROXY_DISCONNECTED")["error"]["code"],
            "RESERVATION_EXPIRED"
        );
    }

    #[test]
    fn external_agent_run_turn_reset_session_accepts_only_optional_boolean() {
        let contract = cognia_companion::command_manifest::headless_contract().unwrap();
        let mut args = serde_json::json!({
            "runId": "after-clear",
            "chatSessionId": "aside",
            "stamp": { "configId": "agent", "revision": "rev", "lifecycleGeneration": 1 },
            "prompt": "continue"
        });
        assert!(contract
            .validate_input("external_agent_run_turn", &args)
            .is_ok());
        for reset in [serde_json::json!(true), serde_json::json!(false)] {
            args["resetExternalSession"] = reset;
            assert!(contract
                .validate_input("external_agent_run_turn", &args)
                .is_ok());
        }
        for reset in [
            serde_json::json!("true"),
            serde_json::json!(null),
            serde_json::json!(1),
        ] {
            args["resetExternalSession"] = reset;
            assert!(contract
                .validate_input("external_agent_run_turn", &args)
                .is_err());
        }
        args["resetExternalSession"] = serde_json::json!(true);
        args["unknownField"] = serde_json::json!(true);
        assert!(contract
            .validate_input("external_agent_run_turn", &args)
            .is_err());
    }

    /// ADR-0269 §4: a turn may say whose it is, in the two words the Host
    /// knows, and nothing else.
    #[test]
    fn external_agent_run_turn_origin_accepts_only_person_or_derived() {
        let contract = cognia_companion::command_manifest::headless_contract().unwrap();
        let mut args = serde_json::json!({
            "runId": "run",
            "chatSessionId": "chat",
            "stamp": { "configId": "agent", "revision": "rev", "lifecycleGeneration": 1 },
            "prompt": "hi"
        });
        for origin in ["person", "derived"] {
            args["origin"] = serde_json::json!(origin);
            assert!(contract
                .validate_input("external_agent_run_turn", &args)
                .is_ok());
        }
        for origin in [
            serde_json::json!("operator"),
            serde_json::json!(null),
            serde_json::json!(true),
        ] {
            args["origin"] = origin;
            assert!(contract
                .validate_input("external_agent_run_turn", &args)
                .is_err());
        }
    }

    /// ADR-0090: a page that runs an external agent hands the turn's messages
    /// over, so this Host keeps them. What a message holds is the page's own.
    #[test]
    fn external_agent_run_turn_takes_the_messages_the_host_keeps() {
        let contract = cognia_companion::command_manifest::headless_contract().unwrap();
        let mut args = serde_json::json!({
            "runId": "run",
            "chatSessionId": "chat",
            "stamp": { "configId": "agent", "revision": "rev", "lifecycleGeneration": 1 },
            "prompt": "hi",
            "record": {
                "messages": [{
                    "id": "q1",
                    "role": "user",
                    "parts": [{ "type": "text", "text": "hi" }],
                    "metadata": { "createdAt": 1 }
                }],
                "questionId": "q1",
                "reply": { "messageId": "a1", "metadata": {} }
            }
        });
        assert!(contract
            .validate_input("external_agent_run_turn", &args)
            .is_ok());
        args["record"]["messages"][0]["role"] = serde_json::json!("tool");
        assert!(contract
            .validate_input("external_agent_run_turn", &args)
            .is_err());
        args["record"] = serde_json::json!({ "messages": [] });
        assert!(contract
            .validate_input("external_agent_run_turn", &args)
            .is_err());
    }

    /// A phone sends a note, a photo or a file as it is, not as a source row.
    #[test]
    fn twin_source_create_takes_what_a_phone_sends() {
        let contract = cognia_companion::command_manifest::headless_contract().unwrap();
        for args in [
            serde_json::json!({ "source": { "twinId": "t1", "kind": "document" } }),
            serde_json::json!({
                "twinId": "t1", "kind": "document", "format": "markdown", "text": "notes"
            }),
            serde_json::json!({
                "twinId": "t1", "kind": "document", "format": "pdf",
                "mime": "application/pdf", "filename": "cv.pdf", "base64": "aGk="
            }),
        ] {
            assert!(contract.validate_input("twin_source_create", &args).is_ok());
        }
        for args in [
            serde_json::json!({ "twinId": "t1" }),
            serde_json::json!({ "twinId": "t1", "text": "notes", "path": "/etc/passwd" }),
        ] {
            assert!(contract
                .validate_input("twin_source_create", &args)
                .is_err());
        }
    }

    #[test]
    fn github_credential_setup_is_internal_and_only_accepts_a_reference() {
        let name = "integration_github_account_connect_from_secret";
        assert!(COMMANDS.contains(&name));
        let manifest: Value =
            serde_json::from_str(include_str!("../../../../protocol/companion-commands.json"))
                .unwrap();
        let command = manifest["commands"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["name"] == name)
            .unwrap();
        assert_eq!(command["capability"], "service.internal");
        assert_eq!(command["transports"], serde_json::json!(["internal"]));
        assert_eq!(command["idempotency"], "required");
        let schemas: Value = serde_json::from_str(include_str!(
            "../../../../protocol/companion-request-schemas.json"
        ))
        .unwrap();
        let schema = &schemas["commands"][name];
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(schema["properties"].as_object().unwrap().len(), 2);
        assert!(schema["properties"].get("operationId").is_some());
        assert!(schema["properties"].get("expectedLogin").is_some());
    }

    #[test]
    fn bridged_paging_translates_the_wire_shape_and_wraps_the_legacy_answer() {
        let token = cognia_companion::paging::PageToken::Offset(20).encode();
        let (args, paging) = bridged_page_args(
            "workflow_run_list",
            serde_json::json!({ "workflowId": "wf", "pageSize": 10, "pageToken": token }),
        )
        .unwrap();
        assert_eq!(args["limit"], 10);
        assert_eq!(args["offset"], 20);
        assert_eq!(args["workflowId"], "wf");
        assert!(args.get("pageSize").is_none() && args.get("pageToken").is_none());
        let runs: Vec<Value> = (0..10).map(Value::from).collect();
        let page = bridged_page_result(
            "workflow_run_list",
            paging,
            serde_json::json!({ "runs": runs }),
        );
        assert_eq!(page["items"].as_array().unwrap().len(), 10);
        assert_eq!(
            page["nextPageToken"]
                .as_str()
                .map(cognia_companion::paging::PageToken::decode),
            Some(Ok(cognia_companion::paging::PageToken::Offset(30)))
        );

        // memory_list pages by offset too, and a refusal passes through.
        let (args, paging) = bridged_page_args(
            "memory_list",
            serde_json::json!({ "pageSize": 5, "pageToken": token }),
        )
        .unwrap();
        assert_eq!(args["limit"], 5);
        assert_eq!(args["offset"], 20);
        let page = bridged_page_result(
            "memory_list",
            paging,
            serde_json::json!({ "ok": true, "memories": [1, 2, 3, 4, 5] }),
        );
        assert_eq!(page["items"].as_array().unwrap().len(), 5);
        assert_eq!(
            page["nextPageToken"]
                .as_str()
                .map(cognia_companion::paging::PageToken::decode),
            Some(Ok(cognia_companion::paging::PageToken::Offset(25)))
        );
        assert!(page.get("ok").is_none());
        let (_, paging) = bridged_page_args("memory_list", serde_json::json!({})).unwrap();
        let refusal = bridged_page_result(
            "memory_list",
            paging,
            serde_json::json!({ "ok": false, "reason": "disabled" }),
        );
        assert_eq!(refusal["ok"], false);

        // browser_context_list keeps capabilityRevision beside the items, and
        // pages by offset (ADR-0228): a full page issues the next token, the
        // search query passes through untouched.
        let (args, paging) = bridged_page_args(
            "browser_context_list",
            serde_json::json!({ "pageSize": 2, "query": "docs" }),
        )
        .unwrap();
        assert_eq!(args["limit"], 2);
        assert_eq!(args["offset"], 0);
        assert_eq!(args["query"], "docs");
        let page = bridged_page_result(
            "browser_context_list",
            paging,
            serde_json::json!({ "items": [1, 2], "capabilityRevision": "r1" }),
        );
        assert_eq!(page["capabilityRevision"], "r1");
        assert_eq!(
            page["nextPageToken"]
                .as_str()
                .map(cognia_companion::paging::PageToken::decode),
            Some(Ok(cognia_companion::paging::PageToken::Offset(2)))
        );
        let (_, paging) = bridged_page_args("browser_context_list", serde_json::json!({})).unwrap();
        let page = bridged_page_result(
            "browser_context_list",
            paging,
            serde_json::json!({ "items": [], "capabilityRevision": "r1" }),
        );
        assert!(page.get("nextPageToken").is_none());

        // A legacy spelling is refused before anything crosses the bridge.
        assert!(bridged_page_args("workflow_run_list", serde_json::json!({ "limit": 3 })).is_err());
        // The Files library's two pages (ADR-0223 §9) page natively in their
        // TS arms; their tokens pass through.
        for command in ["files_library_list", "files_library_folder_list"] {
            let (args, paging) = bridged_page_args(
                command,
                serde_json::json!({ "pageSize": 7, "pageToken": "o200" }),
            )
            .unwrap();
            assert!(paging.is_none(), "{command} pages natively");
            assert_eq!(
                args,
                serde_json::json!({ "pageSize": 7, "pageToken": "o200" })
            );
        }
        // Other bridged commands are untouched.
        let (args, paging) =
            bridged_page_args("workflow_create", serde_json::json!({ "a": 1 })).unwrap();
        assert!(paging.is_none());
        assert_eq!(args["a"], 1);
    }

    /// A page size over what the TS arm gives used to make a full page look
    /// short, so the list ended there with rows still unread.
    #[test]
    fn a_page_size_over_the_arms_own_cap_still_reaches_the_next_page() {
        for (name, rows_key, most) in BRIDGED_PAGED_ARMS {
            let (args, paging) = bridged_page_args(
                name,
                serde_json::json!({ "pageSize": cognia_companion::paging::MAX_PAGE_SIZE }),
            )
            .unwrap();
            assert_eq!(args["limit"], *most, "{name}");
            let rows: Vec<Value> = (0..*most).map(Value::from).collect();
            let page = bridged_page_result(
                name,
                paging,
                serde_json::json!({ "ok": true, *rows_key: rows }),
            );
            assert!(page["nextPageToken"].is_string(), "{name}");
        }
    }

    /// The Host refuses an answer its published schema does not allow, so a
    /// schema that names the TS arm's own members (`runs`, `memories`) turns
    /// every call into a 500 `contract_output_violation`.
    #[test]
    fn bridged_pages_are_what_the_contract_publishes() {
        let contract =
            cognia_companion::command_manifest::headless_contract().expect("embedded contract");
        for name in ["workflow_run_list", "memory_list"] {
            let (_, paging) =
                bridged_page_args(name, serde_json::json!({ "pageSize": 1 })).unwrap();
            let rows_key = paging.as_ref().unwrap().rows_key;
            let row = if name == "memory_list" {
                serde_json::json!({
                    "id": "m1", "text": "likes tea", "type": "semantic", "scope": "global",
                    "importance": 0.5, "tags": [], "pinned": false, "provenance": {},
                    "createdAt": 1, "updatedAt": 2,
                })
            } else {
                serde_json::json!({ "id": "run-1" })
            };
            let page = bridged_page_result(
                name,
                paging,
                serde_json::json!({ "ok": true, rows_key: [row] }),
            );
            assert!(page["nextPageToken"].is_string());
            contract
                .validate_output(name, &page)
                .unwrap_or_else(|error| panic!("{name}: {error:?}"));
        }
        contract
            .validate_output(
                "memory_list",
                &serde_json::json!({ "ok": false, "reason": "disabled" }),
            )
            .expect("a refusal is a published answer");
    }

    #[test]
    fn headless_hosts_route_approval_commands_to_the_ts_authority() {
        for name in ["workflow_approval_list", "workflow_approval_respond"] {
            assert!(
                waitpoint_command_needs_ts_authority(name, true),
                "{name} must reach the brain's Dexie on a headless host; the Rust waitpoint mirror is never written there"
            );
            assert!(
                !waitpoint_command_needs_ts_authority(name, false),
                "{name} must stay native on Tauri so a device can decide while the WebView is asleep"
            );
        }
    }

    #[test]
    fn no_other_command_is_diverted_to_the_ts_authority() {
        for name in COMMANDS {
            if matches!(
                *name,
                "workflow_approval_list" | "workflow_approval_respond"
            ) {
                continue;
            }
            assert!(
                !waitpoint_command_needs_ts_authority(name, true),
                "{name} was diverted off its own dispatch arm"
            );
        }
    }

    #[test]
    fn approval_respond_carries_the_verified_caller_device_id() {
        // The native arm stamps `device:{device_id}` itself; the headless arm
        // hands the decision to TS, which reads `callerDeviceId`. That field is
        // only injected for commands on the allowlist, so dropping it there
        // would silently strip the responder identity from every cloud-host
        // approval.
        assert_eq!(
            inject_caller_device_id(
                "workflow_approval_respond",
                serde_json::json!({ "approvalId": "apr_1", "callerDeviceId": "spoofed" }),
                "dev-real",
            )["callerDeviceId"],
            serde_json::json!("dev-real")
        );
    }

    #[test]
    fn workflow_placement_commands_stay_in_the_desktop_write_dispatch_family() {
        for name in [
            "workflow_placement_probe",
            "workflow_handoff_create",
            "workflow_app_handoff_create",
            "workflow_handoff_run_get",
            "workflow_handoff_run_cancel",
        ] {
            assert!(
                COMMANDS.contains(&name),
                "{name} must reach the TS workflow authority"
            );
            assert!(
                !waitpoint_command_needs_ts_authority(name, true),
                "{name} must use its canonical desktop-write dispatch arm"
            );
        }
    }

    #[tokio::test]
    async fn paired_scheduler_commands_reach_the_scheduler_dispatcher() {
        use cognia_companion::ws_bridge::{self, test_support};

        let _slot = test_support::lock_slot().await;
        test_support::clear_socket_for_testing();
        struct Cleanup;
        impl Drop for Cleanup {
            fn drop(&mut self) {
                test_support::clear_socket_for_testing();
            }
        }
        let _cleanup = Cleanup;
        let state = super::super::tests::test_state();
        let host = crate::headless::HeadlessServices::stub_for_tests();
        let mut socket = test_support::install_socket_for_testing(&state);
        for command in [
            "scheduled_task_run_snapshot",
            "scheduled_task_get_run",
            "scheduled_task_preview_backfill",
            "scheduled_task_skip_next",
            "scheduled_task_reschedule_next",
            "scheduled_task_resend_notification",
            "scheduled_task_cancel_bound_run",
            "scheduled_task_commit_import",
            "scheduled_task_backfill_batch",
        ] {
            assert!(COMMANDS.contains(&command));
            assert!(!waitpoint_command_needs_ts_authority(command, true));
            let version = json!({
                "id": "scheduled", "definitionRevision": "approved",
                "updatedAt": "2026-11-01T00:00:00.000Z"
            });
            let instant = "2026-12-01T00:00:00.000Z";
            let args = match command {
                "scheduled_task_run_snapshot" => json!({"limit": 200, "since": 100}),
                "scheduled_task_get_run" => json!({"runId":"execution"}),
                "scheduled_task_preview_backfill" | "scheduled_task_backfill_batch" => json!({
                    "taskId": "scheduled", "start": instant, "end": "2026-12-02T00:00:00.000Z",
                    "expectedTask": version, "reprocess":"all"
                }),
                "scheduled_task_reschedule_next" => json!({"taskId":"scheduled","runAt":instant}),
                "scheduled_task_commit_import" => json!({
                    "mode":"replace", "expectedTaskVersions":[version],
                    "data":{"version":1, "tasks":[]}
                }),
                "scheduled_task_skip_next" => json!({"taskId":"scheduled"}),
                _ => json!({"taskId":"scheduled","runId":"execution"}),
            };
            let reply = json!({"reply":command});
            let receive = async {
                let frame = socket.recv().await.expect("scheduler request");
                let axum::extract::ws::Message::Text(text) = frame else {
                    panic!("expected a scheduler event");
                };
                let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                let request = &frame["payload"];
                assert_eq!(request["command"], command);
                assert_eq!(request["payload"], args);
                ws_bridge::writes_bridge(&state).resolve(
                    cognia_companion::desktop_writes_bridge::DesktopWriteResponse {
                        request_id: request["requestId"].as_str().unwrap().to_owned(),
                        result: Some(reply.clone()),
                        error: None,
                    },
                );
            };
            let result = tokio::time::timeout(std::time::Duration::from_secs(2), async {
                let (result, _) = tokio::join!(
                    dispatch(
                        command,
                        args.clone(),
                        &state,
                        &host,
                        "scheduler-client",
                        Some("tenant"),
                        Some("device")
                    ),
                    receive
                );
                result
            })
            .await
            .unwrap_or_else(|_| panic!("missing bridge request for {command}"));
            assert_eq!(result.unwrap(), reply);
        }
        assert!(socket.try_recv().is_err());
    }

    #[test]
    fn command_family_is_non_empty_and_unique() {
        assert!(!COMMANDS.is_empty());
        let unique: std::collections::HashSet<_> = COMMANDS.iter().copied().collect();
        assert_eq!(unique.len(), COMMANDS.len());
    }

    #[test]
    fn memory_sync_requires_retrieval_content_protocol_v1() {
        let (status, Json(error)) = validate_content_protocol("memories", None).unwrap_err();
        assert_eq!(status, StatusCode::UPGRADE_REQUIRED);
        assert_eq!(error.code, "upgrade_required");
        assert!(error.message.contains("protocol v1"));
        assert!(validate_content_protocol("memories", Some(1)).is_ok());
        assert!(validate_content_protocol("sessions", None).is_ok());
    }

    #[tokio::test]
    async fn workspace_history_pages_use_the_bound_root_and_recheck_each_page() {
        use cognia_companion::device_grants::{InvitationKind, WorkspaceCapability};
        use cognia_companion::security_store::{install_security_store, test_guard, SecurityStore};
        use cognia_companion::ws_bridge::{self, test_support};
        use serde_json::json;
        let _slot = test_support::lock_slot().await;
        let _security = test_guard();
        let store = SecurityStore::in_memory().unwrap();
        install_security_store(Some(store.clone()));
        struct Cleanup;
        impl Drop for Cleanup {
            fn drop(&mut self) {
                test_support::clear_socket_for_testing();
                install_security_store(None);
            }
        }
        let _cleanup = Cleanup;
        let tenant =
            cognia_companion::host_identity::bind_local_account_from_operator("acct_history")
                .unwrap()
                .remote_tenant_id;
        let invite = store
            .create_invitation_with_kind(&tenant, "owner", InvitationKind::Restricted, 100, 300)
            .unwrap();
        let challenge = store.issue_challenge(&tenant, 100, 120).unwrap();
        store
            .register_owner_device(
                &tenant,
                &invite,
                &challenge.id,
                &challenge.nonce,
                "guest",
                "Phone",
                "pem",
                "thumb",
                105,
            )
            .unwrap();
        let state = super::super::tests::test_state();
        let host = crate::headless::HeadlessServices::stub_for_tests();
        std::fs::create_dir_all(host.spawn_policy.workspaces_dir()).unwrap();
        let root = tempfile::Builder::new()
            .prefix("history-")
            .tempdir_in(host.spawn_policy.workspaces_dir())
            .unwrap();
        let id = root.path().file_name().unwrap().to_str().unwrap();
        let source = super::super::source_control::GitWorkspaceSource::for_host(&host);
        let grant = super::super::host_admin::set_workspace_grant_in(
            &source,
            &tenant,
            "guest",
            id,
            WorkspaceCapability::SessionsRead,
            None,
            "owner",
        )
        .unwrap();
        let listing =
            super::super::host_admin::workspace_grant_listing_in(&source, &tenant, vec![grant]);
        assert_eq!(listing[0]["historyScope"], "workspace-text-v1");
        let mut socket = test_support::install_socket_for_testing(&state);
        let read = |name: &'static str, args: Value| {
            dispatch(
                name,
                args,
                &state,
                &host,
                "guest",
                Some(&tenant),
                Some("device"),
            )
        };
        for command in ["session_list", "message_get_by_session"] {
            let messages = command == "message_get_by_session";
            let receive = async {
                let frame = tokio::time::timeout(std::time::Duration::from_secs(2), socket.recv())
                    .await
                    .unwrap()
                    .unwrap();
                let axum::extract::ws::Message::Text(text) = frame else {
                    panic!("expected bridge request")
                };
                let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                let request = &frame["payload"];
                assert_eq!(request["command"], "workspace_history_read");
                let payload = &request["payload"];
                assert_eq!(payload["workspaceId"], id);
                assert_eq!(payload["callerAccountId"], "acct_history");
                assert_eq!(
                    payload["sessionId"],
                    if messages { json!("s") } else { Value::Null }
                );
                assert_eq!(payload["headless"], true);
                assert_eq!(payload["limit"], 2);
                assert!(payload["registeredPath"].as_str().unwrap().ends_with(id));
                if messages {
                    store
                        .revoke_workspace_capability(
                            &tenant,
                            "guest",
                            id,
                            WorkspaceCapability::SessionsRead,
                            "owner",
                            115,
                        )
                        .unwrap();
                }
                ws_bridge::writes_bridge(&state).resolve(
                    cognia_companion::desktop_writes_bridge::DesktopWriteResponse {
                        request_id: request["requestId"].as_str().unwrap().to_string(),
                        result: Some(json!({"rows": [{"id":"s","title":"A","createdAt":1,"updatedAt":2}], "next_offset": 1})),
                        error: None,
                    },
                );
            };
            let (result, _) = tokio::join!(
                read(
                    command,
                    json!({"workspaceId":id, "session_id":"s", "pageSize":2})
                ),
                receive,
            );
            if messages {
                assert_eq!(result.unwrap_err().0, StatusCode::FORBIDDEN);
            } else {
                let page = result.unwrap();
                assert_eq!(page["items"][0]["id"], "s");
                assert!(page["nextPageToken"].is_string());
                assert!(page.get("registeredPath").is_none());
            }
        }
        assert_eq!(
            read("session_list", json!({"workspaceId":id}))
                .await
                .unwrap_err()
                .0,
            StatusCode::FORBIDDEN
        );
        assert!(socket.try_recv().is_err());
    }

    #[tokio::test]
    async fn backup_export_and_import_enforce_owner_authority_and_stamp_reader() {
        use cognia_companion::ws_bridge::{self, test_support};

        let _slot = test_support::lock_slot().await;
        let _security = cognia_companion::security_store::test_guard();
        let store = cognia_companion::security_store::SecurityStore::in_memory().unwrap();
        let owner_challenge = store.issue_challenge("tenant-a1", 100, 60).unwrap();
        let owner_invite = store
            .create_owner_invitation("tenant-a1", "local-trust-root", 100, 60)
            .unwrap();
        store
            .register_owner_device(
                "tenant-a1",
                &owner_invite,
                &owner_challenge.id,
                &owner_challenge.nonce,
                "dev-owner",
                "Owner Mac",
                "pem",
                "thumb-owner",
                101,
            )
            .unwrap();
        let member_challenge = store.issue_challenge("tenant-a1", 100, 60).unwrap();
        let member_enroll = store
            .create_worker_enrollment("tenant-a1", "local-trust-root", 100, 60)
            .unwrap();
        store
            .register_worker_device(
                "tenant-a1",
                &member_enroll,
                &member_challenge.id,
                &member_challenge.nonce,
                "dev-member",
                "Member Phone",
                "pem",
                "thumb-member",
                101,
            )
            .unwrap();
        cognia_companion::security_store::install_security_store(Some(store));
        test_support::clear_socket_for_testing();
        struct Cleanup;
        impl Drop for Cleanup {
            fn drop(&mut self) {
                test_support::clear_socket_for_testing();
                cognia_companion::security_store::install_security_store(None);
            }
        }
        let _cleanup = Cleanup;

        let state = super::super::tests::test_state();
        let host = crate::headless::HeadlessServices::stub_for_tests();
        let mut socket = test_support::install_socket_for_testing(&state);

        // 1. Registered member (even granted host.admin) is refused with machine code paired_reader_not_owner.
        for command in [
            "backup_export",
            "backup_import",
            "retrieval_profile_dek_export",
        ] {
            let (status, Json(error)) = dispatch(
                command,
                serde_json::json!({
                    "pairedReader": "owner",
                    "plaintextConfirmed": true,
                    "package": { "schemaVersion": 3 },
                    "profileId": "memory-shared",
                    "contentProtocolVersion": 1
                }),
                &state,
                &host,
                "dev-member",
                Some("tenant-a1"),
                Some("device"),
            )
            .await
            .expect_err("member device must be refused before bridging");
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert_eq!(error.code, "paired_reader_not_owner");
        }
        assert!(socket.try_recv().is_err(), "member calls must never hit bridge");

        // 2. Registered owner and service callers pass through with Host-stamped pairedReader = "owner".
        for (device_id, scope) in [("dev-owner", Some("device")), ("service-1", Some("service"))] {
            for command in ["backup_export", "backup_import"] {
                let args = serde_json::json!({
                    "pairedReader": "member",
                    "paired_reader": "member",
                    "plaintextConfirmed": true,
                    "package": { "schemaVersion": 3 }
                });
                let receive = async {
                    let frame = tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        socket.recv(),
                    )
                    .await
                    .unwrap()
                    .unwrap();
                    let axum::extract::ws::Message::Text(text) = frame else {
                        panic!("expected bridge text frame");
                    };
                    let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                    let request = &frame["payload"];
                    assert_eq!(request["command"], command);
                    let payload = &request["payload"];
                    assert_eq!(payload["pairedReader"], "owner");
                    assert!(payload.get("paired_reader").is_none());
                    ws_bridge::writes_bridge(&state).resolve(
                        cognia_companion::desktop_writes_bridge::DesktopWriteResponse {
                            request_id: request["requestId"].as_str().unwrap().to_string(),
                            result: Some(serde_json::json!({ "ok": true })),
                            error: None,
                        },
                    );
                };
                let (result, _) = tokio::join!(
                    dispatch(
                        command,
                        args,
                        &state,
                        &host,
                        device_id,
                        Some("tenant-a1"),
                        scope
                    ),
                    receive
                );
                assert_eq!(result.unwrap(), serde_json::json!({ "ok": true }));
            }
        }
    }
}

#[cfg(test)]
mod p5_tests {
    use super::*;
    use cognia_companion::{
        person_partition::{scope, PersonPartition},
        sync_registry::SyncTableDescriptor,
    };
    #[tokio::test]
    async fn p5d_dispatch_binds_partition_manifest_and_attach_without_changing_legacy() {
        use cognia_companion::ws_bridge::{self, test_support};
        let _slot = test_support::lock_slot().await;
        // ADR-0253: caller grants come from a readable security store, and a
        // device the store does not hold has none (`[]`). Without a store the
        // field is left out, so the Host-derived empty set needs a real store.
        let _security = cognia_companion::security_store::test_guard();
        cognia_companion::security_store::install_security_store(Some(
            cognia_companion::security_store::SecurityStore::in_memory().unwrap(),
        ));
        test_support::clear_socket_for_testing();
        struct Cleanup;
        impl Drop for Cleanup {
            fn drop(&mut self) {
                test_support::clear_socket_for_testing();
                cognia_companion::security_store::install_security_store(None);
            }
        }
        let _cleanup = Cleanup;
        let state = super::super::tests::test_state();
        let host = crate::headless::HeadlessServices::stub_for_tests();
        let person = PersonPartition::new("org-p5d".into(), "user-p5d".into());
        let mut operator = test_support::install_socket_for_testing(&state);
        let mut personal =
            test_support::install_person_socket_for_testing(&state, &person.local_account_id);
        let other = PersonPartition::new("org-p5d".into(), "other-user-p5d".into());
        let mut other_personal =
            test_support::install_person_socket_for_testing(&state, &other.local_account_id);
        for partitioned in [false, true] {
            for command in [
                "host_feature_manifest",
                "session_attach",
                "session_detach",
                "session_mark_read",
                "session_mark_unread",
                "session_set_attention",
            ] {
                scope(partitioned.then_some(person.clone()), async {
                    let args = json!({"sessionId":"s-p5d", "readThrough":20, "callerDeviceId":"spoofed-device",
                        "callerDeviceGrants":["host.admin"], "callerEventStreams":[{"leaseId":"spoofed-stream"}]});
                    let receive = async {
                        let socket = if partitioned { &mut personal } else { &mut operator };
                        let frame = tokio::time::timeout(std::time::Duration::from_secs(2), socket.recv()).await.unwrap().unwrap();
                        let axum::extract::ws::Message::Text(text) = frame else { panic!("expected event"); };
                        let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                        let request = &frame["payload"];
                        assert_eq!(request["command"], command);
                        let payload = &request["payload"];
                        if partitioned
                            && !matches!(
                                command,
                                "session_mark_read" | "session_mark_unread" | "session_set_attention"
                            )
                        {
                            assert_eq!(payload["callerAccountId"], person.local_account_id);
                            assert_eq!(payload["callerPartition"], true);
                            assert_eq!(payload["callerDeviceId"], "p5d-dispatch-device");
                            assert_eq!(payload["callerDeviceGrants"], json!([]));
                        } else {
                            assert!(payload.get("callerAccountId").is_none());
                            assert!(payload.get("callerPartition").is_none());
                        }
                        if command == "session_attach" {
                            assert_eq!(payload["callerEventStreams"], json!([]));
                            assert_eq!(payload["callerDeviceId"], "p5d-dispatch-device");
                            assert_eq!(payload["callerDeviceGrants"], json!([]));
                        }
                        ws_bridge::writes_bridge(&state).resolve(cognia_companion::desktop_writes_bridge::DesktopWriteResponse {
                            request_id: request["requestId"].as_str().unwrap().to_string(), result: Some(json!({"ok":true})), error: None,
                        });
                    };
                    let (result, _) = tokio::join!(dispatch(command, args, &state, &host, "p5d-dispatch-device", Some("tenant-p5d"), Some("device")), receive);
                    assert_eq!(result.unwrap(), json!({"ok":true}));
                }).await;
            }
        }
        assert!(personal.try_recv().is_err());
        assert!(operator.try_recv().is_err());
        assert!(
            other_personal.try_recv().is_err(),
            "unread writes never reach another person's brain"
        );
    }

    #[tokio::test]
    async fn p5_rust_data_arms_partition_tokens_and_use_static_sync_tables() {
        let state = super::super::tests::test_state();
        let services = crate::headless::HeadlessServices::stub_for_tests();
        let host = services;
        state.sync_registry.register(SyncTableDescriptor {
            name: "operator-only".into(),
            description: "operator table".into(),
            has_tombstones: false,
        });
        let a = PersonPartition::new("org".into(), "a".into());
        let b = PersonPartition::new("org".into(), "b".into());
        for (person, token) in [(a.clone(), "a-token"), (b.clone(), "b-token")] {
            scope(Some(person), async {
                dispatch(
                    "register_push_token",
                    json!({"provider":"fcm", "token":token}),
                    &state,
                    &host,
                    "same-device",
                    Some("org"),
                    Some("device"),
                )
                .await
                .unwrap();
                let tables = dispatch(
                    "sync_list_tables",
                    json!({}),
                    &state,
                    &host,
                    "same-device",
                    Some("org"),
                    Some("device"),
                )
                .await
                .unwrap();
                assert!(!tables.to_string().contains("operator-only"));
            })
            .await;
        }
        assert_eq!(
            state
                .push_tokens
                .for_account(&a.local_account_id)
                .get("same-device")
                .unwrap()
                .token,
            "a-token"
        );
        assert_eq!(
            state
                .push_tokens
                .for_account(&b.local_account_id)
                .get("same-device")
                .unwrap()
                .token,
            "b-token"
        );
        assert!(state.push_tokens.get("same-device").is_none());
        let legacy = dispatch(
            "sync_list_tables",
            json!({}),
            &state,
            &host,
            "device",
            Some("org"),
            Some("device"),
        )
        .await
        .unwrap();
        assert!(legacy.to_string().contains("operator-only"));
    }
}
