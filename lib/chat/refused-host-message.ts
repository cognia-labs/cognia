import type { HostStateAttachmentRef } from "@cognia/agent-config-types/host-state"
import type { TranscriptTimelineItem } from "@cognia/agent-config-types"

/** Device-local evidence of a refused intent, never a confirmed transcript row. */
export interface RefusedHostMessage {
  code: string
  at: number
  /** Original Host message id; the retained copy has a device-local id. */
  messageId?: string
  attachments: HostStateAttachmentRef[]
}

export function refusedHostMessageId(actionId: string): string {
  return `host-state-refused:${actionId}`
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object"
}

export function refusedHostMessageOf(message: unknown): RefusedHostMessage | null {
  if (!record(message) || message.role !== "user" || !record(message.metadata)) return null
  const hostState = message.metadata.hostState
  if (!record(hostState) || hostState.optimistic !== true || !record(hostState.refusal)) return null
  const { code, at } = hostState.refusal
  if (
    typeof code !== "string" ||
    code.length === 0 ||
    typeof at !== "number" ||
    !Number.isFinite(at) ||
    at < 0
  )
    return null
  const attachments = Array.isArray(hostState.attachmentRefs)
    ? hostState.attachmentRefs.filter(
        (value): value is HostStateAttachmentRef =>
          record(value) &&
          typeof value.name === "string" &&
          typeof value.mediaType === "string" &&
          typeof value.size === "number" &&
          Number.isFinite(value.size) &&
          value.size >= 0
      )
    : []
  return {
    code,
    at,
    attachments,
    ...(typeof hostState.refusal.messageId === "string"
      ? { messageId: hostState.refusal.messageId }
      : {}),
  }
}

/** A Host enqueue placeholder is still an intent; a real transcript row wins. */
export function isHostEnqueuePlaceholder(message: unknown, actionId: unknown): boolean {
  if (!record(message) || message.role !== "user" || !record(message.metadata)) return false
  const hostState = message.metadata.hostState
  return record(hostState) && typeof actionId === "string" && hostState.actionId === actionId
}

const NO_ROWS: ReadonlySet<number> = new Set()

/**
 * The rows a local transcript leaves out, by index: a refused message is shown
 * once, as the failed copy this device kept rather than the Host's queued
 * placeholder for it. When a real row took the original id after all, that row
 * is shown and the failed copy goes.
 */
export function refusedHostPlaceholderRows(
  messages: readonly { id: string; metadata?: unknown }[]
): ReadonlySet<number> {
  const copies = new Map<number, { originalId: string; actionId: unknown }>()
  const actionsByOriginal = new Map<string, unknown[]>()
  messages.forEach((message, index) => {
    const originalId = refusedHostMessageOf(message)?.messageId
    if (!originalId) return
    const { hostState } = message.metadata as { hostState: Record<string, unknown> }
    const { actionId } = hostState
    copies.set(index, { originalId, actionId })
    actionsByOriginal.set(originalId, [...(actionsByOriginal.get(originalId) ?? []), actionId])
  })
  if (copies.size === 0) return NO_ROWS

  const originals = new Map<string, unknown>()
  for (const message of messages) {
    if (actionsByOriginal.has(message.id) && !originals.has(message.id)) {
      originals.set(message.id, message)
    }
  }
  const hidden = new Set<number>()
  messages.forEach((message, index) => {
    const copy = copies.get(index)
    if (copy) {
      const original = originals.get(copy.originalId)
      if (original && !isHostEnqueuePlaceholder(original, copy.actionId)) hidden.add(index)
      return
    }
    const actions = actionsByOriginal.get(message.id)
    if (actions?.some((actionId) => isHostEnqueuePlaceholder(message, actionId))) hidden.add(index)
  })
  return hidden.size === 0 ? NO_ROWS : hidden
}

/** Legacy Host transcript readers can still return a queued placeholder. */
export function withoutRefusedHostMessages(
  items: TranscriptTimelineItem[],
  refusedIds: ReadonlySet<string>
): TranscriptTimelineItem[] {
  if (refusedIds.size === 0) return items
  return items.flatMap((item): TranscriptTimelineItem[] => {
    if (item.kind === "system") return [item]
    if (item.kind === "active-turn") {
      const messages = item.messages.filter((message) => !refusedIds.has(message.id))
      return messages.length > 0 ? [{ ...item, messages }] : []
    }
    const userMessages = item.userMessages.filter((message) => !refusedIds.has(message.id))
    if (userMessages.length === 0 && item.userMessages.length > 0) return []
    return [{ ...item, userMessages }]
  })
}
