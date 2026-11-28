/**
 * Cross-channel continuity migration for `/resume` (`F8`).
 *
 * Rebinding a `ChatSession` onto the verified Host owner's current private DM
 * is only half the handoff: any live `goal`, `team`, `delegation`, `plan`, or
 * `agent-turn` execution run belonging to that session must also move its
 * progress-card binding (`executionRunBindings`), live Goal driver route, and
 * pending approval cards (`plan_approve` / `tool_approve` / pending interrupts)
 * to the current DM so the operator can monitor progress and approve in flight.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { ConnectorCallbackBindingRow } from "@/lib/db/connector-types"
import { putExecutionRunBinding } from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { syncGoalExecutionRun } from "@/lib/execution/agent-state-bridge"
import * as personalSinkHost from "@/lib/execution/personal-sink"
import { buildA2UISegment } from "@/lib/connectors/a2ui-bridge/a2ui-to-segments"
import { recordCallbackBinding } from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import { retargetConnectorGoalDriversForSession } from "@/lib/connectors/commands/goal"
import { enqueueGoverned as enqueueOutbound } from "@/lib/connectors/delivery-gateway"
import {
  PLAN_APPROVE_PREFIX,
  PLAN_REJECT_PREFIX,
  buildPlanApprovalSurface,
  type PlanApprovalDecision,
} from "@/lib/connectors/hitl/plan-approval"
import {
  TOOL_ALLOW_REQUEST_PREFIX,
  TOOL_ALLOW_SESSION_PREFIX,
  TOOL_APPROVE_PREFIX,
  TOOL_DENY_PREFIX,
  buildToolApprovalSurface,
  type ToolApprovalDecision,
} from "@/lib/connectors/hitl/tool-approval"
import { deliveryTargetFromEvent, type NormalizedInboundEvent } from "@/types/connectors/event"
import { newIdempotencyKey } from "@/types/connectors/outbound"
import { isTerminalRunStatus, type ExecutionRun } from "@/types/execution/run"

export interface CrossChannelContinuityMigrationDeps {
  enqueue?: typeof enqueueOutbound
  recordBinding?: typeof recordCallbackBinding
  now?: () => number
}

export interface CrossChannelContinuityMigrationResult {
  migratedRunIds: string[]
  retargetedGoalDriverCount: number
  migratedApprovalCount: number
}

const ACTIVE_GOAL_STATUSES = new Set(["active", "paused"])

function executionBindingId(runId: string, adapterId: string, conversationKey: string): string {
  return `execution-binding:${runId}:${adapterId}:${conversationKey}`
}

function decisionActionPrefix(
  kind: "plan_approve" | "tool_approve",
  decision: string,
  bindingId: string
): { actionId: string; componentId: string; allowedAction: "approve" | "cancel" } | null {
  if (kind === "plan_approve") {
    if (decision === "approve") {
      return {
        actionId: PLAN_APPROVE_PREFIX + bindingId,
        componentId: "approve",
        allowedAction: "approve",
      }
    }
    if (decision === "reject") {
      return {
        actionId: PLAN_REJECT_PREFIX + bindingId,
        componentId: "reject",
        allowedAction: "cancel",
      }
    }
    return null
  }
  if (decision === "allow") {
    return {
      actionId: TOOL_APPROVE_PREFIX + bindingId,
      componentId: "allow",
      allowedAction: "approve",
    }
  }
  if (decision === "deny") {
    return {
      actionId: TOOL_DENY_PREFIX + bindingId,
      componentId: "deny",
      allowedAction: "cancel",
    }
  }
  if (decision === "allow_session") {
    return {
      actionId: TOOL_ALLOW_SESSION_PREFIX + bindingId,
      componentId: "allowSession",
      allowedAction: "approve",
    }
  }
  if (decision === "allow_request") {
    return {
      actionId: TOOL_ALLOW_REQUEST_PREFIX + bindingId,
      componentId: "allowRequest",
      allowedAction: "approve",
    }
  }
  return null
}

function callbackBelongsToSessionOrRuns(
  row: ConnectorCallbackBindingRow,
  sessionId: string,
  runIds: ReadonlySet<string>,
  sourceIds: ReadonlySet<string>
): boolean {
  const payload = row.payload ?? {}
  if (typeof payload.sessionId === "string" && payload.sessionId === sessionId) return true
  if (
    typeof payload.runId === "string" &&
    (runIds.has(payload.runId) || sourceIds.has(payload.runId))
  ) {
    return true
  }
  return false
}

/**
 * Migrate active Goal/Team/Delegation/Agent progress bindings, live Goal driver
 * routes, and pending approval cards to the verified Host owner's current
 * private DM when continuing a session across channels (`F8`).
 */
export async function migrateSessionContinuityToPrivateDm(
  event: NormalizedInboundEvent,
  session: ChatSession,
  deps: CrossChannelContinuityMigrationDeps = {}
): Promise<CrossChannelContinuityMigrationResult> {
  const db = getDb()
  const now = deps.now?.() ?? Date.now()
  const enqueue = deps.enqueue ?? enqueueOutbound
  const recordBinding = deps.recordBinding ?? recordCallbackBinding
  const deliveryTarget = deliveryTargetFromEvent(event)

  // 1. Ensure open goals on this session have a projected ExecutionRun so
  //    Desktop-started goals immediately gain a progress card in the DM.
  const openGoals = await db.chatGoals
    .filter((g) => g.sessionId === session.id && ACTIVE_GOAL_STATUSES.has(g.status))
    .toArray()
    .catch(() => [])
  for (const goal of openGoals) {
    await syncGoalExecutionRun(goal, session).catch(() => undefined)
  }

  // 2. Collect every non-terminal execution run associated with this session.
  const directRuns = await db.executionRuns
    .filter((run) => run.sessionId === session.id && !isTerminalRunStatus(run.status))
    .toArray()
    .catch(() => [] as ExecutionRun[])

  // Also include durable Agent Team runs launched from this session whose
  // ExecutionRun may be linked via `execution:team:<teamRunId>` without sessionId.
  const teamRuns = await db.agentTeamRuns
    .filter((row) => row.executionConstraints?.triggeredFrom?.sessionId === session.id)
    .toArray()
    .catch(() => [])
  const runById = new Map<string, ExecutionRun>()
  for (const run of directRuns) {
    runById.set(run.id, run)
  }
  for (const teamRun of teamRuns) {
    const teamExecRunId = `execution:team:${teamRun.id}`
    if (runById.has(teamExecRunId)) continue
    const existing = await db.executionRuns.get(teamExecRunId).catch(() => undefined)
    if (existing && !isTerminalRunStatus(existing.status)) {
      runById.set(existing.id, existing)
    }
  }

  const activeRuns = [...runById.values()]
  const activeRunIds = new Set(activeRuns.map((run) => run.id))
  const activeSourceIds = new Set(activeRuns.map((run) => run.sourceId).filter(Boolean))

  // 3. Migrate progress-card & callback-authorization bindings to the new DM.
  for (const run of activeRuns) {
    const existingBindings = await db.executionRunBindings
      .where("runId")
      .equals(run.id)
      .toArray()
      .catch(() => [])
    for (const binding of existingBindings) {
      if (
        binding.conversationKey !== event.conversationKey &&
        (binding.status === "active" || binding.status === "degraded")
      ) {
        await db.executionRunBindings
          .update(binding.id, { status: "disabled", updatedAt: now })
          .catch(() => undefined)
      }
    }
    const targetBindingId = executionBindingId(run.id, event.adapterId, event.conversationKey)
    const existingTarget = await db.executionRunBindings.get(targetBindingId).catch(() => undefined)
    await putExecutionRunBinding({
      id: targetBindingId,
      runId: run.id,
      ...(run.projectId ? { projectId: run.projectId } : {}),
      adapterId: event.adapterId,
      conversationKey: event.conversationKey,
      status: "active",
      deliveryMode: "native",
      ...(deliveryTarget.sourceMessageId
        ? { sourceMessageId: deliveryTarget.sourceMessageId }
        : {}),
      deliveryTarget,
      ...(event.sender.remoteUserId ? { recipientUserId: event.sender.remoteUserId } : {}),
      // Reset to 0 so `run-presentation/runner` projects a fresh progress card in this DM.
      lastProjectedRevision: 0,
      createdAt: existingTarget?.createdAt ?? now,
      updatedAt: now,
    })
  }

  // 4. Retarget any live headless Goal driver running for this session.
  const retargetedGoalDriverCount = retargetConnectorGoalDriversForSession(session.id, {
    adapterId: event.adapterId,
    conversationKey: event.conversationKey,
    conversationRef: event.conversationRef,
    deliveryTarget,
    ...(event.sender.remoteUserId ? { initiatorUserId: event.sender.remoteUserId } : {}),
  })

  // 5. Re-surface pending approval callbacks & interrupts in the new private DM.
  let migratedApprovalCount = 0
  const surfacedRequestKeys = new Set<string>()

  const pendingCallbacks = await db.connectorCallbackBindings
    .filter(
      (row) =>
        (row.kind === "plan_approve" || row.kind === "tool_approve") &&
        row.consumedAt === undefined &&
        (row.expiresAt === undefined || row.expiresAt > now) &&
        callbackBelongsToSessionOrRuns(row, session.id, activeRunIds, activeSourceIds)
    )
    .toArray()
    .catch(() => [] as ConnectorCallbackBindingRow[])

  const alreadyOnCurrentDm = new Set<string>()
  const groupsBySurface = new Map<string, ConnectorCallbackBindingRow[]>()
  for (const row of pendingCallbacks) {
    const reqKey = `${row.kind}:${String(row.payload?.requestId ?? row.surfaceId)}`
    if (row.conversationKey === event.conversationKey) {
      alreadyOnCurrentDm.add(reqKey)
      continue
    }
    const list = groupsBySurface.get(row.surfaceId) ?? []
    list.push(row)
    groupsBySurface.set(row.surfaceId, list)
  }

  for (const rows of groupsBySurface.values()) {
    const sample = rows[0]
    if (!sample || (sample.kind !== "plan_approve" && sample.kind !== "tool_approve")) continue
    const reqKey = `${sample.kind}:${String(sample.payload?.requestId ?? sample.surfaceId)}`
    if (alreadyOnCurrentDm.has(reqKey) || surfacedRequestKeys.has(reqKey)) continue
    surfacedRequestKeys.add(reqKey)

    const bindingId = newIdempotencyKey().slice(0, 8)
    const nextSurfaceId = `${sample.kind}:${event.conversationKey}:${bindingId}`
    const operatorOnly = sample.actorScope?.mode === "operators"
    const nextActorScope =
      operatorOnly || !event.sender.remoteUserId
        ? { mode: "operators" as const }
        : { mode: "initiator" as const, allowedUserIds: [event.sender.remoteUserId] }

    const remappedButtons = rows
      .map((row) => {
        const decision = String(row.payload?.decision ?? "")
        const mapped = decisionActionPrefix(
          sample.kind as "plan_approve" | "tool_approve",
          decision,
          bindingId
        )
        return mapped ? { row, mapped, decision } : null
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)

    if (remappedButtons.length === 0) continue

    await Promise.all(
      remappedButtons.map(({ row, mapped }) =>
        recordBinding({
          adapterId: event.adapterId,
          actionId: mapped.actionId,
          surfaceId: nextSurfaceId,
          componentId: mapped.componentId,
          conversationKey: event.conversationKey,
          kind: sample.kind,
          payload: { ...(row.payload ?? {}) },
          actorScope: nextActorScope,
          allowedActions: [mapped.allowedAction],
          ...(row.expiresAt !== undefined ? { expiresAt: row.expiresAt } : {}),
        })
      )
    )

    const surface =
      sample.kind === "plan_approve"
        ? buildPlanApprovalSurface({
            bindingId,
            objective:
              activeRuns.find(
                (r) => r.id === sample.payload?.runId || r.sourceId === sample.payload?.runId
              )?.title ??
              session.title ??
              "Team run",
            planText:
              "继续处理原会话中的待批准计划，请点击下方按钮批准或拒绝。 / Pending plan approval migrated from your previous channel. Approve or reject below.",
            operatorOnly,
            revision: 1,
          })
        : buildToolApprovalSurface({
            bindingId,
            toolName: String(sample.payload?.toolName ?? "tool"),
            perCall: !remappedButtons.some((b) => b.decision === "allow_session"),
            allowForRequest: remappedButtons.some((b) => b.decision === "allow_request"),
          })

    const approvalRunId =
      typeof sample.payload?.runId === "string" ? sample.payload.runId : undefined
    await enqueue({
      personalContext: approvalRunId
        ? { executionRunId: approvalRunId }
        : personalSinkHost.sessionPersonalSinkContext(session.id),
      adapterId: event.adapterId,
      conversationKey: event.conversationKey,
      request: {
        conversationRef: event.conversationRef,
        deliveryTarget,
        segments: [buildA2UISegment(nextSurfaceId, surface)],
        metadata: { idempotencyKey: newIdempotencyKey() },
      },
      source: "ai-run",
      authorization: { kind: "system-notice", inboundConversationKey: event.conversationKey },
    }).catch(() => undefined)
    migratedApprovalCount += 1
  }

  // Also check Desktop-originated pending tool/plan interrupts that never had an IM card yet.
  for (const run of activeRuns) {
    const interrupts = await db.executionRunInterrupts
      .where("[runId+status]")
      .equals([run.id, "pending"])
      .toArray()
      .catch(() => [])
    for (const interrupt of interrupts) {
      if (interrupt.expiresAt !== undefined && interrupt.expiresAt <= now) continue
      if (interrupt.type !== "tool_approval" && interrupt.type !== "plan_approval") continue
      const kind = interrupt.type === "plan_approval" ? "plan_approve" : "tool_approve"
      const reqId = interrupt.requestDigest ?? interrupt.id
      const reqKey = `${kind}:${reqId}`
      if (alreadyOnCurrentDm.has(reqKey) || surfacedRequestKeys.has(reqKey)) continue
      surfacedRequestKeys.add(reqKey)

      const bindingId = newIdempotencyKey().slice(0, 8)
      const nextSurfaceId = `${kind}:${event.conversationKey}:${bindingId}`
      const actorScope = event.sender.remoteUserId
        ? { mode: "initiator" as const, allowedUserIds: [event.sender.remoteUserId] }
        : { mode: "operators" as const }

      if (kind === "plan_approve") {
        const planButtons: Array<{
          decision: PlanApprovalDecision
          actionId: string
          componentId: string
          allowed: "approve" | "cancel"
        }> = [
          {
            decision: "approve",
            actionId: PLAN_APPROVE_PREFIX + bindingId,
            componentId: "approve",
            allowed: "approve",
          },
          {
            decision: "reject",
            actionId: PLAN_REJECT_PREFIX + bindingId,
            componentId: "reject",
            allowed: "cancel",
          },
        ]
        await Promise.all(
          planButtons.map((btn) =>
            recordBinding({
              adapterId: event.adapterId,
              actionId: btn.actionId,
              surfaceId: nextSurfaceId,
              componentId: btn.componentId,
              conversationKey: event.conversationKey,
              kind: "plan_approve",
              payload: {
                runId: run.sourceId || run.id,
                requestId: reqId,
                decision: btn.decision,
              },
              actorScope,
              allowedActions: [btn.allowed],
              expiresAt: interrupt.expiresAt,
            })
          )
        )
        const surface = buildPlanApprovalSurface({
          bindingId,
          objective: run.title || session.title,
          planText: interrupt.title || "Pending plan approval",
          revision: 1,
        })
        await enqueue({
          personalContext: { executionRunId: run.id },
          adapterId: event.adapterId,
          conversationKey: event.conversationKey,
          request: {
            conversationRef: event.conversationRef,
            deliveryTarget,
            segments: [buildA2UISegment(nextSurfaceId, surface)],
            metadata: { idempotencyKey: newIdempotencyKey() },
          },
          source: "ai-run",
          authorization: { kind: "system-notice", inboundConversationKey: event.conversationKey },
        }).catch(() => undefined)
        migratedApprovalCount += 1
      } else {
        const toolName = interrupt.toolName || interrupt.title || "tool"
        const toolButtons: Array<{
          decision: ToolApprovalDecision
          actionId: string
          componentId: string
          allowed: "approve" | "cancel"
        }> = [
          {
            decision: "allow",
            actionId: TOOL_APPROVE_PREFIX + bindingId,
            componentId: "allow",
            allowed: "approve",
          },
          {
            decision: "deny",
            actionId: TOOL_DENY_PREFIX + bindingId,
            componentId: "deny",
            allowed: "cancel",
          },
        ]
        await Promise.all(
          toolButtons.map((btn) =>
            recordBinding({
              adapterId: event.adapterId,
              actionId: btn.actionId,
              surfaceId: nextSurfaceId,
              componentId: btn.componentId,
              conversationKey: event.conversationKey,
              kind: "tool_approve",
              payload: {
                sessionId: session.id,
                requestId: reqId,
                toolName,
                decision: btn.decision,
              },
              actorScope,
              allowedActions: [btn.allowed],
              expiresAt: interrupt.expiresAt,
            })
          )
        )
        const surface = buildToolApprovalSurface({
          bindingId,
          toolName,
          perCall: true,
        })
        await enqueue({
          personalContext: personalSinkHost.sessionPersonalSinkContext(session.id),
          adapterId: event.adapterId,
          conversationKey: event.conversationKey,
          request: {
            conversationRef: event.conversationRef,
            deliveryTarget,
            segments: [buildA2UISegment(nextSurfaceId, surface)],
            metadata: { idempotencyKey: newIdempotencyKey() },
          },
          source: "ai-run",
          authorization: { kind: "system-notice", inboundConversationKey: event.conversationKey },
        }).catch(() => undefined)
        migratedApprovalCount += 1
      }
    }
  }

  return {
    migratedRunIds: activeRuns.map((run) => run.id),
    retargetedGoalDriverCount,
    migratedApprovalCount,
  }
}
