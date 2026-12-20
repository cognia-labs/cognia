/**
 * IM plan-approval card — the delegate behind `GateBehavior: "delegate"`.
 *
 * `resolveGatePolicy` used to be a two-value map: interactive blocks, and
 * everything else is "headless", where the plan gate fails fast because
 * "approval without a human is meaningless". That premise holds for a
 * scheduler run at 3am. It does not hold for IM: there is a person on the
 * other end of the thread, and the approval machinery they would answer
 * through already exists — `tool-approval.ts` suspends a turn on an A2UI
 * Allow/Deny card with a TTL, an actor-scope guard, and a durable
 * `ExecutionRunInterrupt`. An IM-triggered team run whose plan tripped the risk
 * gate was failing loudly instead of asking a question it had every means to
 * ask.
 *
 * So this is deliberately the same shape as `tool-approval.ts` — same registry,
 * same binding mechanics, same fail-closed posture — rather than a second
 * approval system. What differs is only what the card says and what a rejection
 * carries: a plan rejection's feedback text goes straight into the lead's
 * existing re-planning loop, which means a person's reply in a chat thread
 * becomes the revision instruction.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import { settleApprovalCard } from "./approval-card-state"
import {
  PLAN_APPROVE_PREFIX,
  PLAN_REJECT_PREFIX,
} from "@/lib/ai/agent/execution/hitl/callback-prefixes"
import type { ApprovalDecision } from "@/lib/runtime/approval-bus"
import type {
  ConversationDeliveryTarget,
  ConversationReference,
} from "@cognia/plugin-contract/types/connectors/event"
import type { A2UISegmentContent } from "@cognia/plugin-contract/types/connectors/segment"
import { enqueueGoverned as enqueueOutbound } from "@/lib/connectors/delivery-gateway"
import { recordCallbackBinding } from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import { appendAudit } from "@/lib/connectors/audit"
import { buildA2UISegment } from "@/lib/connectors/a2ui-bridge/a2ui-to-segments"
import { newIdempotencyKey } from "@cognia/plugin-contract/types/connectors/outbound"
import { sanitizeActivityLabel } from "@/lib/execution/run-activity"

import { awaitApproval, resolveApproval } from "@/lib/ai/agent/execution/hitl/approval-registry"

/** Action-id namespaces so the bus can route the press back here. */
export {
  PLAN_APPROVE_PREFIX,
  PLAN_REJECT_PREFIX,
} from "@/lib/ai/agent/execution/hitl/callback-prefixes"

export type PlanApprovalDecision = "approve" | "reject"

/** A plan card waits longer than a tool card: it is a real reading task. */
export const DEFAULT_PLAN_APPROVAL_TTL_MS = 30 * 60 * 1_000

/** Plans are long; a card that pastes one whole is unreadable on a phone. */
const PLAN_EXCERPT_LIMIT = 1_200

export interface PlanApprovalSurfaceInput {
  bindingId: string
  objective: string
  planText: string
  /** Present only when risk — not an operator switch — is what raised the gate. */
  riskReason?: string
  /** True when Draft/suggest mode restricts plan approval to operators only. */
  operatorOnly?: boolean
  revision: number
}

/**
 * Pure builder for the Approve / Reject card.
 *
 * The plan text is excerpted rather than truncated silently: a reader who
 * cannot see the tail must be told the tail exists, or they approve something
 * they did not read.
 */
export function buildPlanApprovalSurface(input: PlanApprovalSurfaceInput): A2UISegmentContent {
  const approve = PLAN_APPROVE_PREFIX + input.bindingId
  const reject = PLAN_REJECT_PREFIX + input.bindingId
  const objective = sanitizeActivityLabel(input.objective, "Team run")
  const title = `计划待批准 / Plan awaiting approval: ${objective}`
  const baseWhy = input.riskReason
    ? `此运行涉及 ${input.riskReason}，需要批准。 / This run touches ${input.riskReason}, so approval is required.`
    : "负责人提出了计划。 / The lead proposed a plan."
  const why = input.operatorOnly
    ? `${baseWhy}\n此会话处于草稿审批模式，仅操作员可批准此计划。 / Draft mode requires an operator to approve this plan.`
    : baseWhy
  const truncated = input.planText.length > PLAN_EXCERPT_LIMIT
  const excerpt = truncated
    ? `${input.planText.slice(0, PLAN_EXCERPT_LIMIT)}\n…（已截断，完整计划见详情 / truncated, see details）`
    : input.planText
  const howToReject =
    "拒绝后请回复修改意见，负责人会据此重新规划。 / After rejecting, reply with feedback and the lead will re-plan."

  return {
    components: {
      root: { component: "Card", title, children: ["why", "plan", "howTo", "actions"] },
      why: { component: "Text", text: why },
      plan: { component: "Text", text: excerpt },
      howTo: { component: "Text", text: howToReject },
      actions: { component: "Row", children: ["approve", "reject"] },
      approve: { component: "Button", text: "批准 / Approve", action: "approve", value: approve },
      reject: { component: "Button", text: "拒绝 / Reject", action: "cancel", value: reject },
    },
    dataModel: {
      kind: "squad_plan_approval",
      objective,
      revision: input.revision,
      ...(input.riskReason ? { riskReason: input.riskReason } : {}),
      ...(input.operatorOnly ? { operatorOnly: true } : {}),
      truncated,
      planText: input.planText.slice(0, PLAN_EXCERPT_LIMIT),
    },
    rootId: "root",
    surfaceType: "inline",
    title,
    widget: {
      fallbackText: [
        `# ${title}`,
        why,
        excerpt,
        howToReject,
        "[批准 / Approve] [拒绝 / Reject]",
        "回复 1 批准 / 2 拒绝",
      ].join("\n"),
    },
  }
}

export interface ImPlanApprovalContext {
  /**
   * The registry key. Uses the run's own id rather than a chat session id
   * because a team run's plan gate is a property of the RUN — the same run may
   * be watched from more than one session, and only one plan is pending.
   */
  runId: string
  teamId: string
  /** Optional session owning this run so migrated private DMs receive future plan cards. */
  sessionId?: string
  objective: string
  adapterId: string
  conversationKey: string
  conversationRef: ConversationReference
  deliveryTarget?: ConversationDeliveryTarget
  /**
   * remoteUserId of the person whose message started this run. Feeds the
   * bindings' actorScope, so only the requester (or a configured operator) can
   * answer — the same rule the tool card uses.
   */
  initiatorUserId?: string
  /**
   * When true (Draft/suggest mode, F4), restrict card button approval to
   * configured operators (`actorScope: { mode: "operators" }`) rather than
   * letting the external IM requester self-approve.
   */
  operatorOnly?: boolean
  ttlMs?: number
  // Injectable for tests.
  enqueue?: typeof enqueueOutbound
  recordBinding?: typeof recordCallbackBinding
  audit?: typeof appendAudit
}

export interface PlanApprovalRequest {
  planText: string
  revision: number
  riskReason?: string
  /** Aborted when the plan review settles externally (e.g. Desktop) or run stops (L06). */
  signal?: AbortSignal
}

/**
 * In-memory live plan preview held only while a plan approval waits,
 * letting cross-channel continuity re-emit the actual plan text, risk reason,
 * and revision without storing sensitive plan bodies in IndexedDB bindings.
 */
export interface LivePlanApprovalPreview {
  objective: string
  planText: string
  revision: number
  riskReason?: string
  operatorOnly?: boolean
}

const MAX_LIVE_PLAN_PREVIEWS = 128
const livePlanPreviews = new Map<string, LivePlanApprovalPreview>()

export function getLivePlanApprovalPreview(
  runId: string,
  requestId: string
): LivePlanApprovalPreview | undefined {
  return livePlanPreviews.get(`${runId}:${requestId}`)
}

function rememberLivePlanApprovalPreview(
  runId: string,
  requestId: string,
  preview: LivePlanApprovalPreview
): void {
  const key = `${runId}:${requestId}`
  livePlanPreviews.delete(key)
  livePlanPreviews.set(key, preview)
  while (livePlanPreviews.size > MAX_LIVE_PLAN_PREVIEWS) {
    const oldest = livePlanPreviews.keys().next().value
    if (oldest === undefined) break
    livePlanPreviews.delete(oldest)
  }
}

function forgetLivePlanApprovalPreview(runId: string, requestId: string): void {
  livePlanPreviews.delete(`${runId}:${requestId}`)
}

export function __resetLivePlanApprovalPreviewsForTesting(): void {
  livePlanPreviews.clear()
}

/**
 * Build the delegate `applyGateBehavior` calls for `planApproval: "delegate"`.
 *
 * Returns a rejection rather than throwing when the card cannot be surfaced:
 * `applyGateBehavior` treats a throwing delegate as `fail-fast`, and a run that
 * dies because a card failed to send is strictly worse for the operator than a
 * run that reports "not approved". Both refuse to proceed; only one says why in
 * the loop that can act on it.
 */
export function makeImPlanApprovalDelegate(
  ctx: ImPlanApprovalContext
): (request: PlanApprovalRequest) => Promise<ApprovalDecision> {
  const enqueue = ctx.enqueue ?? enqueueOutbound
  const recordBinding = ctx.recordBinding ?? recordCallbackBinding
  const audit = ctx.audit ?? appendAudit

  return async (request: PlanApprovalRequest): Promise<ApprovalDecision> => {
    // If the session was resumed onto another private DM while the team planned,
    // route the plan approval card to the active private DM binding.
    let activeAdapterId = ctx.adapterId
    let activeConversationKey = ctx.conversationKey
    let activeConversationRef = ctx.conversationRef
    let activeDeliveryTarget = ctx.deliveryTarget
    if (ctx.sessionId) {
      try {
        const { getDb } = await import("@/lib/db/schema")
        const liveSession = await getDb().sessions.get(ctx.sessionId)
        const binding = liveSession?.platformBinding
        if (
          binding &&
          binding.scopeKind === "private" &&
          binding.conversationKey &&
          binding.conversationKey !== ctx.conversationKey
        ) {
          activeAdapterId = binding.adapterId
          activeConversationKey = binding.conversationKey
          activeConversationRef = binding.conversationRef
          activeDeliveryTarget = binding.deliveryTarget ?? activeDeliveryTarget
        }
      } catch {
        // Keep the initial channel binding when Dexie is unavailable in unit tests.
      }
    }

    // One registry key per REVISION: a re-plan is a new question, and reusing
    // the key would let a stale press answer the plan that replaced it.
    const requestId = `plan-approval:${ctx.runId}:${request.revision}`
    const bindingId = newIdempotencyKey().slice(0, 8)
    const surfaceId = `plan_approve:${activeConversationKey}:${bindingId}`
    const surface = buildPlanApprovalSurface({
      bindingId,
      objective: ctx.objective,
      planText: request.planText,
      ...(request.riskReason ? { riskReason: request.riskReason } : {}),
      ...(ctx.operatorOnly ? { operatorOnly: true } : {}),
      revision: request.revision,
    })

    const actorScope =
      ctx.operatorOnly || !ctx.initiatorUserId
        ? { mode: "operators" as const }
        : { mode: "initiator" as const, allowedUserIds: [ctx.initiatorUserId] }
    const buttons: Array<{
      actionId: string
      componentId: string
      decision: PlanApprovalDecision
    }> = [
      { actionId: PLAN_APPROVE_PREFIX + bindingId, componentId: "approve", decision: "approve" },
      { actionId: PLAN_REJECT_PREFIX + bindingId, componentId: "reject", decision: "reject" },
    ]

    let approvalJobId: string | undefined
    let expired = false
    const ttlMs =
      ctx.ttlMs !== undefined && ctx.ttlMs > 0 ? ctx.ttlMs : DEFAULT_PLAN_APPROVAL_TTL_MS
    const expiresAt = Date.now() + ttlMs
    // Suspend on the same registry the tool card uses, registered BEFORE the
    // card can be seen: a press that lands while the card is still being
    // enqueued must find its waiter, not be reported as stale and leave the
    // plan to expire. A TTL expiry resolves as a rejection, which lands in
    // the lead's re-planning loop rather than wedging the run open forever.
    rememberLivePlanApprovalPreview(ctx.runId, requestId, {
      objective: ctx.objective,
      planText: request.planText,
      revision: request.revision,
      ...(request.riskReason ? { riskReason: request.riskReason } : {}),
      ...(ctx.operatorOnly ? { operatorOnly: true } : {}),
    })
    const pending = awaitApproval(ctx.runId, requestId, {
      ttlMs,
      ...(request.signal ? { signal: request.signal } : {}),
      onExpire: () => {
        expired = true
        void audit({
          adapterId: activeAdapterId,
          kind: "plan_approve.expired",
          at: Date.now(),
          conversationKey: activeConversationKey,
          fields: { runId: ctx.runId, revision: request.revision },
        }).catch(() => undefined)
      },
    })
    if (request.signal?.aborted) {
      forgetLivePlanApprovalPreview(ctx.runId, requestId)
      const abortReason = request.signal.reason as
        { settledExternally?: boolean; outcome?: string } | undefined
      await pending
      return abortReason?.settledExternally && abortReason.outcome === "approve"
        ? { outcome: "approve" }
        : { outcome: "reject" }
    }
    try {
      await Promise.all(
        buttons.map((button) =>
          recordBinding({
            adapterId: activeAdapterId,
            actionId: button.actionId,
            surfaceId,
            componentId: button.componentId,
            conversationKey: activeConversationKey,
            kind: "plan_approve",
            payload: {
              runId: ctx.runId,
              teamId: ctx.teamId,
              requestId,
              decision: button.decision,
              revision: request.revision,
              objective: ctx.objective,
              ...(request.riskReason ? { riskReason: request.riskReason } : {}),
              ...(ctx.operatorOnly ? { operatorOnly: true } : {}),
            },
            actorScope,
            // Wire-level A2UI verbs, not decisions.
            allowedActions: [button.decision === "reject" ? "cancel" : "approve"],
            expiresAt,
          })
        )
      )
      const approvalJob = await enqueue({
        personalContext: { executionRunId: ctx.runId },
        adapterId: activeAdapterId,
        conversationKey: activeConversationKey,
        request: {
          conversationRef: activeConversationRef,
          ...(activeDeliveryTarget ? { deliveryTarget: activeDeliveryTarget } : {}),
          segments: [buildA2UISegment(surfaceId, surface)],
          metadata: { idempotencyKey: newIdempotencyKey() },
        },
        source: "ai-run",
        expiresAt,
        authorization: { kind: "system-notice", inboundConversationKey: activeConversationKey },
      })
      approvalJobId = approvalJob?.id
    } catch (error) {
      forgetLivePlanApprovalPreview(ctx.runId, requestId)
      // The card never went out: release the waiter so nothing is left
      // pending for a card nobody can press.
      resolveApproval(ctx.runId, requestId, {
        decision: "deny",
        message: "plan approval card could not be delivered",
      })
      await pending
      await audit({
        adapterId: activeAdapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: activeConversationKey,
        reason: "plan_approval_card_failed",
        message: error instanceof Error ? error.message : String(error),
        fields: { runId: ctx.runId },
      }).catch(() => undefined)
      return { outcome: "reject", feedback: "plan approval card could not be delivered" }
    }
    await audit({
      adapterId: activeAdapterId,
      kind: "plan_approve.requested",
      at: Date.now(),
      conversationKey: activeConversationKey,
      fields: { runId: ctx.runId, teamId: ctx.teamId, revision: request.revision },
    }).catch(() => undefined)

    const decision = await pending
    forgetLivePlanApprovalPreview(ctx.runId, requestId)
    // L06: Map external settlement (e.g. Desktop deny/approve) or run abort
    // to the true card state and consume sibling bindings so late IM presses
    // cannot flip the card opposite to the durable decision.
    const abortReason = request.signal?.aborted
      ? (request.signal.reason as
          { settledExternally?: boolean; status?: string; outcome?: string } | undefined)
      : undefined
    const cardState = abortReason?.settledExternally
      ? abortReason.status === "expired"
        ? "expired"
        : abortReason.outcome === "approve"
          ? "approved"
          : "denied"
      : request.signal?.aborted
        ? "cancelled"
        : expired
          ? "expired"
          : decision.decision === "allow"
            ? "approved"
            : "denied"
    void import("@/lib/db/schema")
      .then(({ getDb }) =>
        getDb()
          .connectorCallbackBindings.where("adapterId")
          .equals(activeAdapterId)
          .filter((row) => row.surfaceId === surfaceId && row.consumedAt === undefined)
          .modify({ consumedAt: Date.now() })
      )
      .catch(() => undefined)
    void settleApprovalCard({
      personalContext: personalSinkHost.personalSinkContextForRun(
        { executionRunId: ctx.runId },
        "legacy approval run unavailable"
      ),
      adapterId: activeAdapterId,
      conversationKey: activeConversationKey,
      conversationRef: activeConversationRef,
      surfaceId,
      jobId: approvalJobId,
      state: cardState,
    })
    return decision.decision === "allow"
      ? { outcome: "approve" }
      : {
          outcome: "reject",
          ...(decision.message ? { feedback: decision.message } : {}),
        }
  }
}

/**
 * Resolve a `plan_approve` button press. Called by the bus short-circuit.
 *
 * Returns whether a waiter was actually released so the caller can tell "the
 * lead is now re-planning" from "that card is stale" — the second is common
 * (a press on the previous revision) and must not be reported as success.
 */
export function applyPlanApprovalCallback(input: {
  runId: string
  requestId: string
  decision: PlanApprovalDecision
  /** Free-text revision instruction typed alongside a reject, if any. */
  feedback?: string
  resolve: (
    runId: string,
    requestId: string,
    decision: { decision: "allow" | "deny"; message?: string }
  ) => boolean
}): { approved: boolean; resolved: boolean } {
  const approved = input.decision === "approve"
  const resolved = input.resolve(input.runId, input.requestId, {
    decision: approved ? "allow" : "deny",
    ...(input.feedback ? { message: input.feedback } : {}),
  })
  return { approved, resolved }
}
