/**
 * Rust `CommandError.code` → {@link DiagnosticCode}.
 *
 * Tauri commands reject with `{ code, message, retryable }`
 * (`crates/cognia-core/src/command_error.rs`), decoded on this side by
 * `lib/tauri/command-error.ts`. The code is a free-form Rust string, so the
 * table below covers the ones actually emitted today and everything else
 * degrades to `unknown` — which is the honest outcome: the message and stack
 * still reach the user, they just aren't given a confidently wrong label.
 *
 * `retryable` is taken from the envelope verbatim, never re-derived. Only the
 * command author knows whether the operation is safe to repeat, and a guess
 * here could turn a non-idempotent backend call into a duplicate write.
 */

import type { DiagnosticCode } from "@cognia/diagnostics"
import type { ParsedCommandError } from "@/lib/tauri/command-error"

/**
 * Multi-tenant Host refusals: the problem codes from
 * `crates/cognia-companion/src/host_surface_gate.rs`. The first three are
 * intentional dormancy (Rule 7) and get their own labels, so they never read
 * as a fault or as a permission the member could be granted.
 */
const HOST_REFUSAL_TO_DIAGNOSTIC: Readonly<Record<string, DiagnosticCode>> = {
  host_data_unpartitioned: "hostDataUnavailable",
  execution_isolation_unavailable: "executionUnavailable",
  workspace_unresolved: "workspaceUnresolved",
  host_surface_forbidden: "forbidden",
  host_principal_unbound: "forbidden",
  execution_request_forbidden: "forbidden",
  credential_use_forbidden: "forbidden",
  workspace_mount_forbidden: "forbidden",
  placement_binding_client_supplied: "forbidden",
  placement_client_supplied: "placementClientSupplied",
  host_authority_unavailable: "serviceUnavailable",
  // A member's own data partition (plan §9a). Model access is dormant there;
  // the other two are transient, and the Host marks them retryable.
  model_access_unavailable: "modelAccessUnavailable",
  // HostState `session.workspace` in a partition (P5d): it has no workspaces.
  workspace_unavailable: "partitionWorkspaceUnavailable",
  org_scope_unavailable: "orgScopeUnavailable",
  member_usage_cap_reached: "memberUsageCapReached",
  org_agent_not_allowed: "orgAgentNotAllowed",
  person_workspace_quota_exceeded: "personWorkspaceQuotaExceeded",
  person_workspace_unavailable: "personWorkspaceUnavailable",
  credential_delivery_refused: "credentialDeliveryRefused",
  // ADR-0253 §8: every person-partition refusal in
  // `protocol/person-partition-problems.json` has its own entry.
  person_brain_capacity: "resourceLimit",
  person_not_member: "personNotMember",
  org_suspended: "orgSuspended",
  session_partition_mismatch: "sessionPartitionMismatch",
  person_purging: "personPurging",
  person_brain_starting: "personBrainStarting",
  person_brain_stopping: "personBrainStopping",
  person_brain_busy: "personBrainBusy",
  person_storage_failed: "personStorageFailed",
  // ADR-0253 §9: the member device's own refusals of a send.
  member_send_unsupported: "memberSendUnsupported",
  member_attachment_unsupported: "memberAttachmentUnsupported",
  member_attachment_upload_failed: "memberAttachmentUploadFailed",
  host_state_channel_unavailable: "hostStateChannelUnavailable",
  // The paired Host prepares its own project environment before it starts a
  // device's turn (`lib/project-environment/host-turn-setup.ts`).
  environment_unavailable: "environmentUnavailable",
  environment_setup_failed: "environmentSetupFailed",
  environment_setup_owner_only: "environmentUnavailable",
  turn_stopped: "interrupted",
}

/**
 * Deliberately partial: unmapped codes fall through to `unknown` rather than
 * forcing a guess for every future backend error.
 */
const COMMAND_CODE_TO_DIAGNOSTIC: Readonly<Record<string, DiagnosticCode>> = {
  // Process lifecycle
  spawn_failed: "initializationFailed",
  lsp_host_spawn_failed: "initializationFailed",
  sidecar_error: "sidecarExited",
  // A member's sandboxed agent turn (P6e, `lib/headless/person-agent/`).
  person_agent_exited: "personAgentExited",
  person_agent_attachment_unsupported: "personAgentAttachmentUnsupported",
  // ADR-0253 §3: the Host stopped the turn or run because the member's
  // standing ended while it ran.
  revoked_during_run: "revokedDuringRun",
  // ADR-0253 §7: the Host restarted mid-turn and the organization does not
  // retry interrupted turns (`resumeAfterRestart`).
  host_restarted: "hostRestarted",
  // The organization gateway could not account a member's usage; it says so
  // rather than spend unmetered, and it passes.
  member_usage_unavailable: "serviceUnavailable",
  host_script_missing: "prerequisiteMissing",
  lsp_host_script_missing: "prerequisiteMissing",

  // Transport
  timeout: "timeout",
  send_failed: "fetchFailed",
  bad_response: "serverError",
  decode_error: "serverError",
  event_sink_missing: "eventChannelLost",

  // Configuration
  invalid_config: "providerMisconfigured",
  bad_manifest: "providerMisconfigured",

  // Lookup
  task_not_found: "notFound",
  // "extension not loaded" — the VS Code host has no such extension running.
  not_loaded: "pluginToolMissing",

  // Canonical RFC 9457 companion Problem codes (`crates/cognia-problem/src/lib.rs`)
  malformed_request: "invalidRequest",
  invalid_request: "invalidRequest",
  invalid_json_request: "invalidRequest",
  validation_failed: "invalidRequest",
  invalid_arguments: "invalidRequest",
  unsupported_media_type: "invalidRequest",
  contract_violation: "invalidRequest",
  output_contract_violation: "invalidRequest",
  conflict: "invalidRequest",
  idempotency_conflict: "invalidRequest",
  idempotency_indeterminate: "invalidRequest",
  missing_authorization: "unauthorized",
  invalid_token: "unauthorized",
  expired_token: "unauthorized",
  wrong_scope: "unauthorized",
  device_revoked: "unauthorized",
  service_token_remote: "unauthorized",
  oidc_authentication_failed: "unauthorized",
  invalid_device_proof: "unauthorized",
  session_required: "unauthorized",
  session_invalid: "unauthorized",
  missing_device_context: "unauthorized",
  forbidden: "forbidden",
  remote_control_forbidden: "forbidden",
  capability_missing: "forbidden",
  command_transport_forbidden: "forbidden",
  policy_constraints_mismatch: "forbidden",
  service_scope_required: "forbidden",
  operator_identity_required: "forbidden",
  browser_submissions_disabled: "forbidden",
  paired_reader_not_owner: "forbidden",
  capability_outside_device_class: "forbidden",
  unknown_command: "notFound",
  not_found: "notFound",
  operation_not_found: "notFound",
  media_not_found: "notFound",
  command_renamed: "notFound",
  payload_too_large: "payloadTooLarge",
  upgrade_required: "hostUpdateRequired",
  interactive_approval_required: "permissionDenied",
  signed_policy_required: "permissionDenied",
  rate_limited: "rateLimited",
  internal_error: "serverError",
  operation_failed: "serverError",
  operation_interrupted: "interrupted",
  service_unavailable: "serviceUnavailable",
  host_overloaded: "serviceUnavailable",
  security_store_unavailable: "serviceUnavailable",
  headless_unsupported: "serviceUnavailable",
  headless_host_required: "serviceUnavailable",
  server_draining: "serviceUnavailable",

  ...HOST_REFUSAL_TO_DIAGNOSTIC,
}

/**
 * True when `code` is explicitly mapped by the Rust CommandError / Problem
 * adapter (excluding inherited Object prototype keys).
 */
export function isKnownCommandErrorCode(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(COMMAND_CODE_TO_DIAGNOSTIC, code)
}

/**
 * Host refusal codes travel on several carriers (a `CompanionError`, a raw
 * problem document, a command envelope). This lets the dispatcher route any
 * of them here instead of to a table that does not know them.
 */
export function isHostRefusalCode(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(HOST_REFUSAL_TO_DIAGNOSTIC, code)
}

export interface CommandErrorDiagnosis {
  code: DiagnosticCode
  message: string
  /** Straight from the envelope — the Rust side is authoritative. */
  retryable: boolean
}

export function diagnoseCommandError(parsed: ParsedCommandError): CommandErrorDiagnosis {
  const mapped = isKnownCommandErrorCode(parsed.code)
    ? COMMAND_CODE_TO_DIAGNOSTIC[parsed.code]
    : "unknown"
  return { code: mapped, message: parsed.message, retryable: parsed.retryable }
}
