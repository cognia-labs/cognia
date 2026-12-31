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
import { readForResolution } from "@/lib/db/conversation-overrides"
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
  getLivePlanApprovalPreview,
} from "@/lib/connectors/hitl/plan-approval"
import {
  TOOL_ALLOW_REQUEST_PREFIX,
  TOOL_ALLOW_SESSION_PREFIX,
  TOOL_APPROVE_PREFIX,
  TOOL_DENY_PREFIX,
  buildToolApprovalSurface,
} from "@/lib/connectors/hitl/tool-approval"
import { runApprovalOutbound } from "@/lib/execution/run-approval-outbound"
import { outboundGrantableForRequest } from "@/lib/policy/action-review/policy"
import {
  deliveryTargetFromEvent,
  type NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/event"
import { newIdempotencyKey } from "@cognia/plugin-contract/types/connectors/outbound"
import type { PersonalSinkContext } from "@cognia/plugin-contract/types/execution/personal-sink"
import {
  isTerminalRunStatus,
  type ExecutionRun,
  type ExecutionRunInterrupt,
} from "@cognia/plugin-contract/types/execution/run"
import { approvalIsOpen, movedApprovalKey } from "@/lib/connectors/hitl/moved-approval"

export interface CrossChannelContinuityMigrationDeps {
  enqueue?: typeof enqueueOutbound
  recordBinding?: typeof recordCallbackBinding
  now?: () => number
}

export interface CrossChannelContinuityMigrationResult {
  migratedRunIds: string[]
  retargetedGoalDriverCount: number
  migratedApprovalCount: number
  /** Count of pending approval cards that failed to enqueue into the target DM (D12-06). */
  failedApprovalCount?: number
}

const ACTIVE_GOAL_STATUSES = new Set(["active", "paused"])

function executionBindingId(runId: string, adapterId: string, conversationKey: string): string {
  return `execution-binding:${runId}:${adapterId}:${conversationKey}`
}

interface DecisionButton {
  actionId: string
  componentId: string
  allowedAction: "approve" | "cancel"
}

function decisionButton(
  kind: "plan_approve" | "tool_approve",
  decision: string,
  bindingId: string
): DecisionButton | null {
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

/**
 * Whether the card behind a button went out. The app may close between a moved
 * card's buttons and the card; any other card is queued by its own turn.
 */
async function cardWentOut(
  row: Pick<ConnectorCallbackBindingRow, "payload" | "surfaceId">
): Promise<boolean> {
  if (row.payload?.moved !== true) return true
  const queue = getDb().outboundQueue.where("idempotencyKey")
  return (await queue.equals(movedApprovalKey(row.surfaceId)).count()) > 0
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
 * Every live run of a session, by id. A Squad run started from the session may
 * be linked through its durable row alone, without a `sessionId`.
 */
async function liveRunsOf(sessionId: string): Promise<ExecutionRun[]> {
  const db = getDb()
  const directRuns = await db.executionRuns
    .filter((run) => run.sessionId === sessionId && !isTerminalRunStatus(run.status))
    .toArray()
    .catch(() => [] as ExecutionRun[])
  const teamRuns = await db.agentTeamRuns
    .filter((row) => row.executionConstraints?.triggeredFrom?.sessionId === sessionId)
    .toArray()
    .catch(() => [])
  const runById = new Map(directRuns.map((run) => [run.id, run]))
  for (const teamRun of teamRuns) {
    const teamExecRunId = `execution:team:${teamRun.id}`
    if (runById.has(teamExecRunId)) continue
    const existing = await db.executionRuns.get(teamExecRunId).catch(() => undefined)
    if (existing && !isTerminalRunStatus(existing.status)) runById.set(existing.id, existing)
  }
  return [...runById.values()]
}

/** The approvals the session's live runs wait for, answerable on a card. */
async function openInterruptsOf(
  runs: readonly ExecutionRun[],
  now: number
): Promise<{ run: ExecutionRun; interrupt: ExecutionRunInterrupt }[]> {
  const found = await Promise.all(
    runs.map(async (run) => {
      const rows = await getDb()
        .executionRunInterrupts.where("[runId+status]")
        .equals([run.id, "pending"])
        .toArray()
        .catch(() => [] as ExecutionRunInterrupt[])
      return rows
        .filter(
          (row) =>
            (row.type === "tool_approval" || row.type === "plan_approval") &&
            (row.expiresAt === undefined || row.expiresAt > now)
        )
        .map((interrupt) => ({ run, interrupt }))
    })
  )
  return found.flat()
}

type OpenInterrupts = Awaited<ReturnType<typeof openInterruptsOf>>

/** What a button's decision answers: the same key whichever card carries it. */
function requestKey(row: Pick<ConnectorCallbackBindingRow, "kind" | "payload" | "surfaceId">) {
  return `${row.kind}:${String(row.payload?.requestId ?? row.surfaceId)}`
}

/** The interrupt a card's button answers, when its run recorded one. */
function interruptBehind(
  row: Pick<ConnectorCallbackBindingRow, "kind" | "payload">,
  open: OpenInterrupts
): ExecutionRunInterrupt | undefined {
  const { interruptId, requestId, runId } = row.payload ?? {}
  if (row.kind === "plan_approve")
    return open.find(
      ({ run, interrupt }) =>
        interrupt.type === "plan_approval" && (run.id === runId || run.sourceId === runId)
    )?.interrupt
  return open.find(({ interrupt }) =>
    typeof interruptId === "string"
      ? interrupt.id === interruptId
      : interrupt.type === "tool_approval" && interrupt.requestDigest === requestId
  )?.interrupt
}

/** The buttons still waiting for the session's answer, on any conversation. */
async function openButtonsOf(
  sessionId: string,
  runs: readonly ExecutionRun[],
  open: OpenInterrupts,
  now: number
): Promise<ConnectorCallbackBindingRow[]> {
  const runIds = new Set(runs.map((run) => run.id))
  const sourceIds = new Set(runs.map((run) => run.sourceId).filter(Boolean))
  const rows = await getDb()
    .connectorCallbackBindings.where("kind")
    .anyOf("plan_approve", "tool_approve")
    .filter(
      (row) =>
        row.consumedAt === undefined &&
        (row.expiresAt === undefined || row.expiresAt > now) &&
        callbackBelongsToSessionOrRuns(row, sessionId, runIds, sourceIds)
    )
    .toArray()
    .catch(() => [] as ConnectorCallbackBindingRow[])
  const waiting = await Promise.all(
    rows.map(
      async (row) =>
        interruptBehind(row, open) !== undefined || (await approvalIsOpen(row.payload, now))
    )
  )
  return rows.filter((_, index) => waiting[index])
}

/**
 * Whether an earlier move of this session to the conversation left something
 * behind: a card or an approval that only another conversation shows, or an
 * approval of a moved run that no card shows at all.
 */
export async function hasUnmovedContinuity(
  event: Pick<NormalizedInboundEvent, "conversationKey">,
  session: Pick<ChatSession, "id">,
  now: number = Date.now()
): Promise<boolean> {
  const runs = await liveRunsOf(session.id)
  const open = await openInterruptsOf(runs, now)
  const buttons = await openButtonsOf(session.id, runs, open, now)
  const isHere = (row: { conversationKey?: string }) =>
    row.conversationKey === event.conversationKey
  const here = new Set<string>()
  for (const row of buttons.filter(isHere)) if (await cardWentOut(row)) here.add(requestKey(row))
  if (buttons.some((row) => !here.has(requestKey(row)))) return true
  for (const run of runs) {
    const bindings = await getDb().executionRunBindings.where("runId").equals(run.id).toArray()
    const live = bindings.filter((row) => row.status === "active" || row.status === "degraded")
    if (live.some((row) => !isHere(row))) return true
    if (!live.some(isHere)) continue
    if (
      open.some(
        ({ interrupt }) =>
          interrupt.runId === run.id && !here.has(requestKey(interruptButton(interrupt)))
      )
    )
      return true
  }
  return false
}

/** An interrupt as the button that would answer it. */
function interruptButton(
  interrupt: ExecutionRunInterrupt
): Pick<ConnectorCallbackBindingRow, "kind" | "payload" | "surfaceId"> {
  return {
    kind: interrupt.type === "plan_approval" ? "plan_approve" : "tool_approve",
    payload: { requestId: interrupt.requestDigest ?? interrupt.id },
    surfaceId: interrupt.id,
  }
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
  const activeRuns = await liveRunsOf(session.id)

  // 3. D12-06: Atomically write the new DM binding and disable old channel
  // bindings inside ONE rw transaction so a failure writing the new binding
  // never leaves the run detached from its previous channel.
  const showsCards = (await readForResolution(event.conversationKey))?.liveActivity !== false
  for (const run of activeRuns) {
    const targetBindingId = executionBindingId(run.id, event.adapterId, event.conversationKey)
    await db.transaction("rw", db.executionRunBindings, async () => {
      const existingBindings = await db.executionRunBindings.where("runId").equals(run.id).toArray()
      const existingTarget = existingBindings.find((row) => row.id === targetBindingId)
      // Moved by an earlier try: its progress card is here already.
      if (existingTarget?.status !== "active")
        await db.executionRunBindings.put({
          id: targetBindingId,
          runId: run.id,
          ...(run.projectId ? { projectId: run.projectId } : {}),
          adapterId: event.adapterId,
          conversationKey: event.conversationKey,
          status: "active",
          deliveryMode: showsCards ? "native" : "none",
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
      for (const binding of existingBindings) {
        if (
          binding.id !== targetBindingId &&
          binding.conversationKey !== event.conversationKey &&
          (binding.status === "active" || binding.status === "degraded")
        ) {
          await db.executionRunBindings.update(binding.id, { status: "disabled", updatedAt: now })
        }
      }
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
  let failedApprovalCount = 0
  /** Put one whole card in the DM: its buttons together, then the card itself. */
  const sendCard = async (card: {
    kind: "plan_approve" | "tool_approve"
    bindingId: string
    buttons: { button: DecisionButton; payload: ConnectorCallbackBindingRow["payload"] }[]
    actorScope: ConnectorCallbackBindingRow["actorScope"]
    surface: ReturnType<typeof buildPlanApprovalSurface>
    expiresAt?: number
    personalContext: PersonalSinkContext
  }): Promise<void> => {
    const surfaceId = `${card.kind}:${event.conversationKey}:${card.bindingId}`
    const expiry = card.expiresAt !== undefined ? { expiresAt: card.expiresAt } : {}
    try {
      await db.transaction("rw", db.connectorCallbackBindings, () =>
        Promise.all(
          card.buttons.map(({ button, payload }) =>
            recordBinding({
              adapterId: event.adapterId,
              actionId: button.actionId,
              surfaceId,
              componentId: button.componentId,
              conversationKey: event.conversationKey,
              kind: card.kind,
              payload: { ...payload, moved: true },
              actorScope: card.actorScope,
              allowedActions: [button.allowedAction],
              ...expiry,
            })
          )
        )
      )
      await enqueue({
        personalContext: card.personalContext,
        adapterId: event.adapterId,
        conversationKey: event.conversationKey,
        request: {
          conversationRef: event.conversationRef,
          deliveryTarget,
          segments: [buildA2UISegment(surfaceId, card.surface)],
          metadata: { idempotencyKey: movedApprovalKey(surfaceId) },
        },
        source: "ai-run",
        ...expiry,
        authorization: { kind: "system-notice", inboundConversationKey: event.conversationKey },
      })
      migratedApprovalCount += 1
    } catch {
      // Roll back the buttons so a retried `/resume` does not take the card
      // that never went out for one that is here already.
      failedApprovalCount += 1
      await deleteButtons(surfaceId).catch(() => undefined)
    }
  }
  const deleteButtons = (surfaceId: string) =>
    db.connectorCallbackBindings.where("surfaceId").equals(surfaceId).delete()

  const openInterrupts = await openInterruptsOf(activeRuns, now)
  const surfacedRequestKeys = new Set<string>()
  const groupsBySurface = new Map<string, ConnectorCallbackBindingRow[]>()
  for (const row of await openButtonsOf(session.id, activeRuns, openInterrupts, now)) {
    if (row.conversationKey === event.conversationKey) {
      if (await cardWentOut(row)) surfacedRequestKeys.add(requestKey(row))
      else await deleteButtons(row.surfaceId)
      continue
    }
    const list = groupsBySurface.get(row.surfaceId) ?? []
    list.push(row)
    groupsBySurface.set(row.surfaceId, list)
  }

  for (const rows of groupsBySurface.values()) {
    const sample = rows[0]
    if (!sample || (sample.kind !== "plan_approve" && sample.kind !== "tool_approve")) continue
    const { kind } = sample
    const reqKey = requestKey(sample)
    if (surfacedRequestKeys.has(reqKey)) continue
    surfacedRequestKeys.add(reqKey)

    const bindingId = newIdempotencyKey().slice(0, 8)
    const operatorOnly = sample.actorScope?.mode === "operators"
    const buttons = rows.flatMap((row) => {
      const button = decisionButton(kind, String(row.payload?.decision ?? ""), bindingId)
      return button ? [{ button, payload: { ...(row.payload ?? {}) } }] : []
    })
    if (buttons.length === 0) continue
    const decisions = new Set(buttons.map(({ payload }) => payload.decision))
    const interrupt = interruptBehind(sample, openInterrupts)
    const text = (key: string) => {
      const value = sample.payload?.[key]
      return typeof value === "string" && value.length > 0 ? value : undefined
    }

    let surface: ReturnType<typeof buildPlanApprovalSurface>
    if (kind === "plan_approve") {
      const planRunId = text("runId")
      const planReqId = text("requestId")
      const livePreview =
        planRunId && planReqId ? getLivePlanApprovalPreview(planRunId, planReqId) : undefined
      const payloadRevision = sample.payload?.revision
      const subject = interrupt?.subject as { revision?: number; riskReason?: string } | undefined
      const riskReason =
        livePreview?.riskReason ??
        text("riskReason") ??
        (typeof subject?.riskReason === "string" ? subject.riskReason : undefined)
      surface = buildPlanApprovalSurface({
        bindingId,
        objective:
          livePreview?.objective ??
          text("objective") ??
          activeRuns.find((run) => run.id === planRunId || run.sourceId === planRunId)?.title ??
          session.title ??
          "Team run",
        planText:
          livePreview?.planText ??
          "继续处理原会话中的待批准计划，请点击下方按钮批准或拒绝。 / Pending plan approval migrated from your previous channel. Approve or reject below.",
        ...(riskReason ? { riskReason } : {}),
        operatorOnly: livePreview?.operatorOnly ?? operatorOnly,
        revision:
          livePreview?.revision ??
          (typeof payloadRevision === "number" && Number.isFinite(payloadRevision)
            ? payloadRevision
            : typeof subject?.revision === "number"
              ? subject.revision
              : 1),
      })
    } else {
      const interruptId = text("interruptId") ?? interrupt?.id
      const outbound = interruptId ? runApprovalOutbound(interruptId) : undefined
      surface = buildToolApprovalSurface({
        bindingId,
        toolName: text("toolName") ?? "tool",
        perCall: !decisions.has("allow_session"),
        ...(outbound ? { recipients: outbound.targets } : {}),
        allowForRequest:
          decisions.has("allow_request") && (!outbound || outboundGrantableForRequest(outbound)),
      })
    }

    const approvalRunId = text("runId")
    await sendCard({
      kind,
      bindingId,
      buttons,
      actorScope:
        operatorOnly || !event.sender.remoteUserId
          ? { mode: "operators" }
          : { mode: "initiator", allowedUserIds: [event.sender.remoteUserId] },
      surface,
      ...(sample.expiresAt !== undefined ? { expiresAt: sample.expiresAt } : {}),
      personalContext: approvalRunId
        ? { executionRunId: approvalRunId }
        : personalSinkHost.sessionPersonalSinkContext(session.id),
    })
  }

  // Also Desktop-originated pending tool/plan interrupts that never had an IM card yet.
  for (const { run, interrupt } of openInterrupts) {
    const reqKey = requestKey(interruptButton(interrupt))
    if (surfacedRequestKeys.has(reqKey)) continue
    surfacedRequestKeys.add(reqKey)
    const kind = interrupt.type === "plan_approval" ? "plan_approve" : "tool_approve"
    const requestId = interrupt.requestDigest ?? interrupt.id
    const bindingId = newIdempotencyKey().slice(0, 8)
    const card = {
      kind,
      bindingId,
      actorScope: event.sender.remoteUserId
        ? { mode: "initiator" as const, allowedUserIds: [event.sender.remoteUserId] }
        : { mode: "operators" as const },
      ...(interrupt.expiresAt !== undefined ? { expiresAt: interrupt.expiresAt } : {}),
    } as const
    if (kind === "plan_approve") {
      const planRunKey = run.sourceId || run.id
      const subject = interrupt.subject as { revision?: number; riskReason?: string } | undefined
      const livePreview = getLivePlanApprovalPreview(planRunKey, requestId)
      const riskReason =
        livePreview?.riskReason ??
        (typeof subject?.riskReason === "string" ? subject.riskReason : undefined)
      await sendCard({
        ...card,
        buttons: (["approve", "reject"] as const).map((decision) => ({
          button: decisionButton(kind, decision, bindingId)!,
          payload: { runId: planRunKey, requestId, decision, interruptId: interrupt.id },
        })),
        surface: buildPlanApprovalSurface({
          bindingId,
          objective: livePreview?.objective ?? (run.title || session.title),
          planText: livePreview?.planText ?? (interrupt.title || "Pending plan approval"),
          ...(riskReason ? { riskReason } : {}),
          ...(livePreview?.operatorOnly ? { operatorOnly: true } : {}),
          revision:
            livePreview?.revision ?? (typeof subject?.revision === "number" ? subject.revision : 1),
        }),
        personalContext: { executionRunId: run.id },
      })
      continue
    }
    const toolName = interrupt.toolName || interrupt.title || "tool"
    const outbound = runApprovalOutbound(interrupt.id)
    const allowForRequest = outboundGrantableForRequest(outbound)
    await sendCard({
      ...card,
      buttons: (["allow", "deny", ...(allowForRequest ? ["allow_request"] : [])] as const).map(
        (decision) => ({
          button: decisionButton(kind, decision, bindingId)!,
          payload: {
            sessionId: session.id,
            requestId,
            toolName,
            decision,
            interruptId: interrupt.id,
            runId: run.id,
          },
        })
      ),
      surface: buildToolApprovalSurface({
        bindingId,
        toolName,
        perCall: true,
        ...(outbound ? { recipients: outbound.targets } : {}),
        allowForRequest,
      }),
      personalContext: personalSinkHost.sessionPersonalSinkContext(session.id),
    })
  }

  return {
    migratedRunIds: activeRuns.map((run) => run.id),
    retargetedGoalDriverCount,
    migratedApprovalCount,
    failedApprovalCount,
  }
}
