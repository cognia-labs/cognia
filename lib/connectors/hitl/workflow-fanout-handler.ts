/**
 * Bus-side dispatcher for `wf_fanout_approve` / `wf_fanout_cancel`
 * callback bindings.
 *
 * Mirrors `workflow-approval-handler.ts`: on Approve the handler writes
 * a `workflowFanoutSubscriptions` row + enqueues "✅ 已订阅"; on Cancel
 * it enqueues "⊘ 已取消" without writing anything. In both cases the
 * sibling binding is dropped so the user can't double-tap.
 *
 * The subscription and the note that this approval made it are one write.
 * Recovery after that only repeats the confirmation: what someone has since
 * done to the subscription stands.
 *
 * The persisted target must match both the binding and the verified click.
 * Stored payloads cannot grant authority to subscribe another conversation.
 */

import type { ConnectorCallbackBindingRow } from "@cognia/plugin-contract/types/connectors/interaction"
import type { PlatformKind } from "@cognia/plugin-contract/types/connectors/platform-kind"
import { getDb } from "@/lib/db/schema"
import {
  type ConversationDeliveryTarget,
  parseConversationKey,
} from "@cognia/plugin-contract/types/connectors/event"
import {
  createFanoutSubscription,
  findFanoutSubscription,
} from "@/lib/db/workflow-fanout-subscriptions"
import {
  consumeCallbackBindingAtomically,
  type CallbackAuthorizationMode,
} from "@/lib/connectors/callback-authorization"
import { pushOutboundText } from "./workflow-approval-handler"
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

  // Persist a durable `workflowDispatch` receipt before writing the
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

  const subscription = {
    workflowId: payload.workflowId,
    adapterId: payload.target.adapterId,
    conversationKey: payload.target.conversationKey,
    createdBy: payload.createdBy,
  }
  let subscribed = true
  if (receipt) {
    const accepted = receipt
    subscribed = await db.transaction(
      "rw",
      db.connectorCallbackBindings,
      db.workflowFanoutSubscriptions,
      async () => {
        const current = await findFanoutSubscription(subscription)
        if (accepted.status === "started") return current?.enabled === true
        const changedSince = current !== undefined && current.updatedAt > accepted.acceptedAt
        if (!changedSince) await createFanoutSubscription(subscription)
        await db.connectorCallbackBindings.update(binding.id, {
          workflowDispatch: { ...accepted, status: "started" },
        })
        return changedSince ? current.enabled : true
      }
    )
    receipt = { ...accepted, status: "started" }
  } else {
    await createFanoutSubscription(subscription)
  }
  if (subscribed)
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
