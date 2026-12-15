import { ConnectorDeliveryDeniedError } from "@/lib/connectors/delivery-gateway"
/**
 * Bus-side dispatcher for `wf_fanout_approve` / `wf_fanout_cancel`
 * callback bindings.
 *
 * Mirrors `workflow-approval-handler.ts`: on Approve the handler writes
 * a `workflowFanoutSubscriptions` row + enqueues "✅ 已订阅"; on Cancel
 * it enqueues "⊘ 已取消" without writing anything. In both cases the
 * sibling binding is dropped so the user can't double-tap.
 *
 * The persisted target must match both the binding and the verified click.
 * Stored payloads cannot grant authority to subscribe another conversation.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import type { ConnectorCallbackBindingRow } from "@/types/connectors/interaction"
import type { PlatformKind } from "@/types/connectors/platform-kind"
import { getDb } from "@/lib/db/schema"
import { enqueueGoverned as enqueueOutbound } from "@/lib/connectors/delivery-gateway"
import { type ConversationDeliveryTarget, parseConversationKey } from "@/types/connectors/event"
import { createFanoutSubscription } from "@/lib/db/workflow-fanout-subscriptions"
import {
  consumeCallbackBindingAtomically,
  type CallbackAuthorizationMode,
} from "@/lib/connectors/callback-authorization"
import type { ApprovalCardState } from "./approval-card-state"

export interface HandleWorkflowFanoutInput {
  binding: ConnectorCallbackBindingRow
  cancelled: boolean
  adapterId: string
  platform: PlatformKind
  conversationKey?: string
  deliveryTarget?: ConversationDeliveryTarget
  originatingMessageId?: string
  onAccepted?: () => void
  signal?: AbortSignal
  authorizationMode?: CallbackAuthorizationMode
}

export interface HandleWorkflowFanoutResult {
  state: ApprovalCardState
}

interface FanoutPayload {
  workflowId: string
  workflowName?: string
  target: { adapterId: string; conversationKey: string }
  createdBy: string
}

function readPayload(binding: ConnectorCallbackBindingRow): FanoutPayload | null {
  const payload = binding.payload as Partial<FanoutPayload> | undefined
  if (!payload || typeof payload.workflowId !== "string") return null
  const target = payload.target
  if (
    !target ||
    typeof target.adapterId !== "string" ||
    typeof target.conversationKey !== "string"
  ) {
    return null
  }
  return {
    workflowId: payload.workflowId,
    workflowName: payload.workflowName,
    target,
    createdBy:
      typeof payload.createdBy === "string" && payload.createdBy.length > 0
        ? payload.createdBy
        : "claude-tool",
  }
}

async function deleteSiblingBindings(adapterId: string, surfaceId: string): Promise<void> {
  const rows = await getDb()
    .connectorCallbackBindings.where("adapterId")
    .equals(adapterId)
    .filter((b) => b.surfaceId === surfaceId)
    .primaryKeys()
  if (rows.length === 0) return
  await getDb().connectorCallbackBindings.bulkDelete(rows as string[])
}

async function pushOutboundText(args: {
  adapterId: string
  platform: PlatformKind
  conversationKey: string
  text: string
  deliveryTarget?: ConversationDeliveryTarget
  idempotencyKey: string
}): Promise<void> {
  await enqueueOutbound({
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
    adapterId: args.adapterId,
    conversationKey: args.conversationKey,
    request: {
      ...(args.deliveryTarget ? { deliveryTarget: args.deliveryTarget } : {}),
      conversationRef: args.deliveryTarget?.conversationRef ?? {
        platform: args.platform,
        adapterId: args.adapterId,
      },
      segments: [{ type: "text", text: args.text }],
      metadata: { idempotencyKey: args.idempotencyKey },
    },
    // Mirror workflow-approval-handler's source so both A2UI
    // approve/cancel confirmations land with the same inbox badge.
    source: "workflow",
    // A confirmation of the click, in the conversation it came from.
    authorization: { kind: "system-notice", inboundConversationKey: args.conversationKey },
  }).catch((error) => {
    if (!(error instanceof ConnectorDeliveryDeniedError) || error.reason !== "personal") throw error
  })
}

const inFlight = new Map<string, Promise<HandleWorkflowFanoutResult | undefined>>()

export async function handleWorkflowFanoutCallback(
  input: HandleWorkflowFanoutInput
): Promise<HandleWorkflowFanoutResult | undefined> {
  const key = `${input.adapterId}:${input.binding.surfaceId}`
  const existing = inFlight.get(key)
  if (existing) return existing
  const work = dispatchAcceptedFanout(input).finally(() => inFlight.delete(key))
  inFlight.set(key, work)
  return work
}

async function dispatchAcceptedFanout(
  input: HandleWorkflowFanoutInput
): Promise<HandleWorkflowFanoutResult | undefined> {
  const db = getDb()
  const persisted = await db.connectorCallbackBindings.get(input.binding.id)
  let binding = persisted ?? input.binding
  if (input.signal?.aborted) return undefined

  // Validate binding payload & destination BEFORE consuming/persisting receipts so
  // tampered or mismatched calls reject cleanly without mutating state.
  const initialPayload = readPayload(input.binding)
  if (!initialPayload) {
    if (persisted?.workflowDispatch) {
      await db.connectorCallbackBindings.update(binding.id, {
        workflowDispatch: { ...persisted.workflowDispatch, status: "settled" },
      })
    } else {
      await deleteSiblingBindings(input.adapterId, input.binding.surfaceId)
    }
    return { state: "failed" }
  }

  const initialConversationKey = input.conversationKey
  if (
    !initialConversationKey ||
    input.binding.adapterId !== input.adapterId ||
    input.binding.conversationKey !== initialConversationKey ||
    initialPayload.target.adapterId !== input.adapterId ||
    initialPayload.target.conversationKey !== initialConversationKey
  ) {
    throw new Error("Fan-out target does not match its bound conversation and click")
  }

  // A08: Persist a durable `workflowDispatch` receipt before writing the
  // subscription so a Host exit mid-dispatch recovers cleanly on restart,
  // matching `workflow-approval-handler.ts`.
  let receipt: ConnectorCallbackBindingRow["workflowDispatch"]
  if (persisted) {
    if (!binding.workflowDispatch) {
      if (binding.consumedAt !== undefined) return undefined
      if (input.authorizationMode && input.authorizationMode !== "enforce") {
        const id = binding.id
        const adapterId = binding.adapterId
        const surfaceId = binding.surfaceId
        const claimed = await db.transaction("rw", db.connectorCallbackBindings, async () => {
          const current = await db.connectorCallbackBindings.get(id)
          if (!current || current.workflowDispatch || current.consumedAt !== undefined) return false
          const siblings = await db.connectorCallbackBindings
            .where("adapterId")
            .equals(adapterId)
            .filter(
              (row) =>
                row.surfaceId === surfaceId &&
                (row.kind === "wf_fanout_approve" || row.kind === "wf_fanout_cancel")
            )
            .toArray()
          if (
            siblings.some(
              (row) => row.workflowDispatch !== undefined || row.consumedAt !== undefined
            )
          ) {
            return false
          }
          await db.connectorCallbackBindings.update(id, {
            workflowDispatch: {
              status: "pending",
              decision: input.cancelled ? "cancel" : "approve",
              acceptedAt: Date.now(),
              ...(input.deliveryTarget ? { deliveryTarget: input.deliveryTarget } : {}),
              ...(input.originatingMessageId
                ? { originatingMessageId: input.originatingMessageId }
                : {}),
            },
          })
          return true
        })
        if (!claimed) return undefined
      } else {
        await consumeCallbackBindingAtomically(binding, Date.now(), {
          decision: input.cancelled ? "cancel" : "approve",
          ...(input.deliveryTarget ? { deliveryTarget: input.deliveryTarget } : {}),
          ...(input.originatingMessageId
            ? { originatingMessageId: input.originatingMessageId }
            : {}),
        })
      }
      binding = (await db.connectorCallbackBindings.get(binding.id)) ?? binding
    }
    receipt = binding.workflowDispatch
    if (
      !receipt ||
      receipt.status === "settled" ||
      receipt.status === "card_pending" ||
      input.signal?.aborted
    )
      return undefined
    input.onAccepted?.()
    input = {
      ...input,
      binding,
      cancelled: receipt.decision === "cancel",
      deliveryTarget: receipt.deliveryTarget ?? input.deliveryTarget,
      originatingMessageId: receipt.originatingMessageId ?? input.originatingMessageId,
    }
  }

  const settle = async (cardState: "processed" | "denied" | "failed") => {
    if (persisted && receipt) {
      await db.connectorCallbackBindings.update(binding.id, {
        workflowDispatch: {
          ...receipt,
          status: receipt.originatingMessageId ? "card_pending" : "settled",
          cardState,
        },
      })
    } else {
      await deleteSiblingBindings(input.adapterId, input.binding.surfaceId)
    }
  }

  const payload = readPayload(input.binding)
  if (!payload) {
    await settle("failed")
    return { state: "failed" }
  }

  const conversationKey = input.conversationKey
  if (
    !conversationKey ||
    input.binding.adapterId !== input.adapterId ||
    input.binding.conversationKey !== conversationKey ||
    payload.target.adapterId !== input.adapterId ||
    payload.target.conversationKey !== conversationKey
  )
    throw new Error("Fan-out target does not match its bound conversation and click")

  let platform = input.platform
  try {
    platform = parseConversationKey(conversationKey).platform
  } catch {
    // fall back to bus-provided platform
  }

  if (input.cancelled) {
    await pushOutboundText({
      adapterId: input.adapterId,
      platform,
      conversationKey,
      ...(input.deliveryTarget ? { deliveryTarget: input.deliveryTarget } : {}),
      text: "⊘ 已取消订阅 / Workflow subscription cancelled",
      idempotencyKey: `wf-fanout-cancel:${input.binding.surfaceId}`,
    })
    await settle("denied")
    return { state: "denied" }
  }

  await createFanoutSubscription({
    workflowId: payload.workflowId,
    adapterId: payload.target.adapterId,
    conversationKey: payload.target.conversationKey,
    createdBy: payload.createdBy,
  })
  await pushOutboundText({
    adapterId: input.adapterId,
    platform,
    conversationKey,
    ...(input.deliveryTarget ? { deliveryTarget: input.deliveryTarget } : {}),
    text: "✅ 已订阅 Workflow 的运行进度到当前会话",
    idempotencyKey: `wf-fanout-ok:${input.binding.surfaceId}`,
  })
  await settle("processed")
  return { state: "processed" }
}
