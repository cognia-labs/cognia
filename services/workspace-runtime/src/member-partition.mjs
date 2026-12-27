/**
 * Per-member workspace-runtime partitioning and scoped audience tickets
 * (ADR-0272 §4.2 #6–#7, A08/A14).
 *
 * Ensures organization private runs NEVER share a workspace-wide runtime,
 * browser profile, cookie jar, download directory, port, or bearer secret.
 * Keyed strictly by `(orgId, memberId, workspaceId, sessionGeneration)`.
 */

import crypto from "node:crypto"
import path from "node:path"

const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/

function assertSafeSegment(value, label) {
  if (typeof value !== "string" || !SAFE_SEGMENT.test(value)) {
    const err = new Error(`Invalid ${label} for member runtime partition`)
    err.code = "invalid_partition_coordinate"
    throw err
  }
}

/**
 * Derive isolated filesystem roots and deterministic partition identifier for
 * one member's workspace-runtime session generation.
 */
export function resolveMemberRuntimePartition({
  baseDir,
  orgId,
  memberId,
  workspaceId,
  sessionGeneration,
  mode = "multi-tenant",
}) {
  if (mode === "multi-tenant" && (!orgId || !memberId || !sessionGeneration)) {
    const err = new Error(
      "Multi-tenant workspace-runtime refuses workspace-wide singleton sharing; orgId, memberId, and sessionGeneration are required"
    )
    err.code = "shared_workspace_runtime_forbidden_for_private_run"
    throw err
  }
  assertSafeSegment(orgId, "orgId")
  assertSafeSegment(memberId, "memberId")
  assertSafeSegment(workspaceId, "workspaceId")
  if (!Number.isSafeInteger(sessionGeneration) || sessionGeneration < 1) {
    const err = new Error("sessionGeneration must be a positive integer")
    err.code = "invalid_session_generation"
    throw err
  }

  const digest = crypto
    .createHash("sha256")
    .update(`${orgId}\0${memberId}\0${workspaceId}\0${sessionGeneration}`)
    .digest("hex")
    .slice(0, 24)

  const partitionKey = `wrt_${digest}_g${sessionGeneration}`
  const root = path.join(baseDir, orgId, memberId, workspaceId, `gen-${sessionGeneration}`)

  return {
    partitionKey,
    orgId,
    memberId,
    workspaceId,
    sessionGeneration,
    rootDir: root,
    profileDir: path.join(root, "chromium-profile"),
    downloadsDir: path.join(root, "downloads"),
    tmpDir: path.join(root, "tmp"),
    bearerToken: crypto.randomBytes(32).toString("hex"),
  }
}

/**
 * Separate audience-bound runtime tickets (`observe`, `control`, `agent`) so
 * a read-only viewer cannot send input and a member cannot call `agent.kill-all`.
 */
export function authorizeRuntimeOperation({
  audience,
  operation,
  ticketPartitionKey,
  targetPartitionKey,
  ticketRevoked = false,
  nowMs = Date.now(),
  expiresAtMs,
}) {
  if (ticketRevoked) {
    return { allowed: false, code: "runtime_ticket_revoked" }
  }
  if (typeof expiresAtMs === "number" && nowMs >= expiresAtMs) {
    return { allowed: false, code: "runtime_ticket_expired" }
  }
  if (!ticketPartitionKey || ticketPartitionKey !== targetPartitionKey) {
    return { allowed: false, code: "runtime_partition_mismatch" }
  }
  // ADR-0272 §4.2 #7: members may NEVER invoke `agent.kill-all` across shared runtime processes.
  if (operation === "agent.kill-all") {
    return { allowed: false, code: "agent_kill_all_forbidden_in_multi_tenant" }
  }
  if (audience === "observe") {
    const allowed = operation === "browser.frame" || operation === "browser.status"
    return allowed
      ? { allowed: true }
      : { allowed: false, code: "observe_ticket_cannot_mutate_or_control" }
  }
  if (audience === "control") {
    const allowed =
      operation === "browser.frame" ||
      operation === "browser.status" ||
      operation === "browser.input" ||
      operation === "browser.navigate"
    return allowed ? { allowed: true } : { allowed: false, code: "control_ticket_op_denied" }
  }
  if (audience === "agent") {
    const allowed =
      operation === "agent.spawn" ||
      operation === "agent.io" ||
      operation === "agent.stop_own" ||
      operation === "browser.frame" ||
      operation === "browser.input"
    return allowed ? { allowed: true } : { allowed: false, code: "agent_ticket_op_denied" }
  }
  return { allowed: false, code: "unknown_ticket_audience" }
}
