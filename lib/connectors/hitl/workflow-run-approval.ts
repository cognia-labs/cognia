/**
 * Acceptance for a workflow-bound conversation — the missing third answer.
 *
 * `autonomy: "suggest"` (ADR-0117) says a human signs off before the assistant
 * acts. Each execution target honours that through the mechanism it actually
 * has:
 *
 *   - direct    → hold the PRODUCT: the reply lands here, so it becomes a
 *                 `connectorDrafts` row a person approves, edits, or discards.
 *   - team      → hold the PLAN: the product lands minutes later through the
 *                 presentation runner, where there is nothing left to hold, so
 *                 the sign-off moves to the plan gate (`plan-approval.ts`).
 *   - workflow  → hold the DISPATCH, which is this module.
 *
 * A workflow has no plan gate, and its product is delivered by its own nodes
 * rather than returning to the inbound handler — so by the time anything is
 * holdable the work has already shipped. The only point at which "a human signs
 * off before it acts" is still true is BEFORE the run starts. That is what this
 * holds.
 *
 * It is deliberately not a fourth approval system. The `wf_approve` / `wf_cancel`
 * binding kinds already exist for exactly this shape — an Approve/Cancel card
 * whose press starts (or drops) an IM-triggered workflow run — and they are
 * already routed by the bus short-circuit into
 * `lib/connectors/hitl/workflow-approval-handler.ts`. This module only records that pair
 * of bindings and delivers the card, so the acceptance path and the
 * `wf_run_workflow_by_name` plugin path converge on one dispatcher.
 *
 * Unlike the plan and tool cards, nothing here blocks: the pending decision
 * lives in a durable Dexie binding rather than an in-process promise, so the
 * inbound job completes immediately and the approval survives a reload. The
 * permission ceiling rides on the binding payload for the same reason — a
 * dispatch that resolved its ceiling at approval time would silently widen when
 * the thread's policy changed while the card sat unanswered.
 */

import type { AgentPermissionCeiling } from "@cognia/plugin-contract/types/agent/permission-ceiling"
import type {
  ConversationDeliveryTarget,
  ConversationReference,
} from "@cognia/plugin-contract/types/connectors/event"
import type { WorkflowTriggeredFrom } from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowDependencyBinding } from "@cognia/plugin-contract/types/workflow/deployment"
import type { A2UISegmentContent } from "@cognia/plugin-contract/types/connectors/segment"
import { appendAudit } from "@/lib/connectors/audit"
import { buildA2UISegment } from "@/lib/connectors/a2ui-bridge/a2ui-to-segments"
import {
  WF_APPROVE_PREFIX,
  WF_CANCEL_PREFIX,
} from "@/lib/ai/agent/execution/hitl/callback-prefixes"
import { buildApprovalSurface } from "@/lib/ai/agent/execution/hitl/workflow-approval-surface"
import { recordCallbackBinding } from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import { enqueueGoverned as enqueueOutbound } from "@/lib/connectors/delivery-gateway"
import { getDb } from "@/lib/db/schema"
import { newIdempotencyKey } from "@cognia/plugin-contract/types/connectors/outbound"
import type { PersonalSinkContext } from "@/lib/execution/personal-sink"

/** Surface-id namespace, shared with the `wf_run_workflow_by_name` card. */
export const WORKFLOW_HOLD_SURFACE_PREFIX = "wfsurf:"

/**
 * A held card outlives the turn that produced it, but not indefinitely: an
 * unanswered request to run something is stale long before the binding table's
 * 30-day default reaps it, and a month-old Approve button that still starts a
 * run is a trap rather than a courtesy.
 */
export const DEFAULT_WORKFLOW_HOLD_TTL_MS = 24 * 60 * 60 * 1_000

/** How much of the triggering message the card quotes back. */
const REQUEST_EXCERPT_LIMIT = 280

export interface HoldWorkflowDispatchInput {
  personalContext: PersonalSinkContext
  workflowId: string
  /** Surfaced to trigger-aware nodes as `$trigger.payload` once approved. */
  runParams: Record<string, unknown>
  /** IM origin metadata — identical to the one an immediate dispatch passes. */
  triggeredFrom: WorkflowTriggeredFrom
  /** The IM ceiling this dispatch must inherit; frozen onto the binding. */
  permissionCeiling?: AgentPermissionCeiling
  adapterId: string
  conversationKey: string
  conversationRef: ConversationReference
  deliveryTarget?: ConversationDeliveryTarget
  /** remoteUserId of the person whose message would have started the run. */
  initiatorUserId?: string
  /**
   * When true (Draft/suggest mode, F4), restrict workflow launch approval to
   * configured operators (`actorScope: { mode: "operators" }`) rather than
   * letting the external IM requester self-approve.
   */
  operatorOnly?: boolean
  /** The triggering message, quoted on the card so the ask is reviewable. */
  requestText?: string
  ttlMs?: number
  now?: number
  /** Plugin tools return the prepared surface through their existing reply path. */
  deliverCard?: boolean
  // Injectable for tests.
  enqueue?: typeof enqueueOutbound
  recordBinding?: typeof recordCallbackBinding
  audit?: typeof appendAudit
  readWorkflow?: (
    workflowId: string
  ) => Promise<{ name?: string; description?: string } | undefined>
  resolveDependency?: (workflowId: string) => Promise<WorkflowDependencyBinding>
}

export type HoldWorkflowDispatchResult =
  | { held: true; surfaceId: string; workflowName: string; surface: A2UISegmentContent }
  | { held: false; reason: "card_delivery_failed"; message: string }

async function readWorkflowRow(
  workflowId: string
): Promise<{ name?: string; description?: string } | undefined> {
  return getDb().workflowVersions.get(workflowId)
}

function excerpt(raw: string | undefined): string {
  const text = (raw ?? "").trim()
  if (text.length === 0) return ""
  return text.length > REQUEST_EXCERPT_LIMIT ? `${text.slice(0, REQUEST_EXCERPT_LIMIT)}…` : text
}

/**
 * Build the card's body text.
 *
 * It has to answer two questions a bare workflow name cannot: why is this
 * asking at all (the conversation is in suggest mode, not because anything went
 * wrong), and what exactly would run (the message that triggered it). A card
 * that only says "Approve?" makes the reader guess at both.
 */
export function buildWorkflowHoldSummary(input: {
  workflowDescription?: string
  requestText?: string
  operatorOnly?: boolean
}): string {
  const request = excerpt(input.requestText)
  const description = (input.workflowDescription ?? "").trim()
  return [
    "此会话为建议模式，工作流需批准后才会运行。 / This conversation is in suggest mode, so the workflow runs only after approval.",
    ...(input.operatorOnly
      ? [
          "仅操作员可批准启动工作流；外部提问方无法自行批准。 / Only an operator may approve starting this workflow; the external requester cannot self-approve.",
        ]
      : []),
    ...(description.length > 0 ? [description] : []),
    ...(request.length > 0 ? [`触发消息 / Request: ${request}`] : []),
  ].join("\n")
}

/**
 * Record the Approve/Cancel bindings and deliver the card. Starts nothing.
 *
 * Fail-closed: when the card cannot be delivered this returns `held: false` and
 * the caller must NOT fall through to a dispatch. The alternative — running the
 * workflow because the question could not be asked — is the exact gap this
 * closes, only louder.
 */
export async function holdWorkflowDispatchForApproval(
  input: HoldWorkflowDispatchInput
): Promise<HoldWorkflowDispatchResult> {
  const enqueue = input.enqueue ?? enqueueOutbound
  const recordBinding = input.recordBinding ?? recordCallbackBinding
  const audit = input.audit ?? appendAudit
  const readWorkflow = input.readWorkflow ?? readWorkflowRow
  const now = input.now ?? Date.now()

  let lockedDependency: WorkflowDependencyBinding
  try {
    const resolveDependency =
      input.resolveDependency ??
      (async (workflowId: string) => {
        const { createPublishedWorkflowDependencyBinding } =
          await import("@/lib/workflow/runtime/execution-authority")
        return createPublishedWorkflowDependencyBinding(workflowId)
      })
    lockedDependency = await resolveDependency(input.workflowId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await audit({
      adapterId: input.adapterId,
      kind: "adapter.error",
      at: now,
      conversationKey: input.conversationKey,
      reason: "workflow_hold_version_unavailable",
      message,
    }).catch(() => undefined)
    return { held: false, reason: "card_delivery_failed", message }
  }
  // The card describes the immutable publication it will execute, including
  // when the editable draft has already changed since the last publication.
  const row = await readWorkflow(lockedDependency.versionId).catch(() => undefined)
  const workflowName = row?.name?.trim() || input.workflowId
  const bindingId = newIdempotencyKey().slice(0, 8)
  const surfaceId = WORKFLOW_HOLD_SURFACE_PREFIX + bindingId
  const surface = buildApprovalSurface({
    bindingId,
    workflowName,
    summary: buildWorkflowHoldSummary({
      ...(row?.description ? { workflowDescription: row.description } : {}),
      ...(input.requestText ? { requestText: input.requestText } : {}),
      ...(input.operatorOnly ? { operatorOnly: true } : {}),
    }),
    meta: {
      suggestMode: true,
      ...(input.operatorOnly ? { operatorOnly: true } : {}),
      ...(row?.description ? { workflowDescription: row.description.trim() } : {}),
      ...(input.requestText ? { requestText: excerpt(input.requestText) } : {}),
    },
  })

  // Draft/suggest mode (`operatorOnly`) restricts workflow launch approval to
  // operators (`runOperatorUserIds` or local Inbox); otherwise the requester
  // (or an operator when no stable user id exists) may answer.
  const actorScope =
    input.operatorOnly || !input.initiatorUserId
      ? { mode: "operators" as const }
      : { mode: "initiator" as const, allowedUserIds: [input.initiatorUserId] }

  // The whole dispatch, frozen. `handleWorkflowApprovalCallback` re-reads this
  // and nothing else, so a conversation that is re-bound while the card waits
  // cannot redirect the run that was actually approved.
  const payload = {
    workflowId: input.workflowId,
    lockedDependency,
    workflowName,
    runParams: input.runParams,
    triggeredFrom: input.triggeredFrom,
    ...(input.permissionCeiling ? { permissionCeiling: input.permissionCeiling } : {}),
  }
  const expiresAt = now + (input.ttlMs ?? DEFAULT_WORKFLOW_HOLD_TTL_MS)

  try {
    await Promise.all(
      (
        [
          { actionId: WF_APPROVE_PREFIX + bindingId, componentId: "approve", kind: "wf_approve" },
          { actionId: WF_CANCEL_PREFIX + bindingId, componentId: "cancel", kind: "wf_cancel" },
        ] as const
      ).map((button) =>
        recordBinding({
          adapterId: input.adapterId,
          actionId: button.actionId,
          kind: button.kind,
          surfaceId,
          componentId: button.componentId,
          conversationKey: input.conversationKey,
          payload,
          actorScope,
          // Wire-level A2UI verbs, not decisions.
          allowedActions: ["approve", "cancel"],
          createdAt: now,
          expiresAt,
        })
      )
    )
    if (input.deliverCard !== false)
      await enqueue({
        // Preserve the Host producer binding: a plugin may request this card from a tainted run.
        personalContext: input.personalContext,
        adapterId: input.adapterId,
        conversationKey: input.conversationKey,
        request: {
          conversationRef: input.conversationRef,
          ...(input.deliveryTarget ? { deliveryTarget: input.deliveryTarget } : {}),
          ...(input.deliveryTarget?.address.topicId
            ? { threadId: input.deliveryTarget.address.topicId }
            : {}),
          segments: [buildA2UISegment(surfaceId, surface)],
          metadata: { idempotencyKey: newIdempotencyKey() },
        },
        source: "ai-run",
        expiresAt,
        authorization: { kind: "system-notice", inboundConversationKey: input.conversationKey },
      })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await audit({
      adapterId: input.adapterId,
      kind: "adapter.error",
      at: now,
      conversationKey: input.conversationKey,
      reason: "workflow_hold_card_failed",
      message,
      fields: { workflowId: input.workflowId, surfaceId },
    }).catch(() => undefined)
    return { held: false, reason: "card_delivery_failed", message }
  }

  return { held: true, surfaceId, workflowName, surface }
}
