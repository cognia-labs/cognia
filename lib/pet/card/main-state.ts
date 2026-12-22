// What the main window tells the card about the pet conversation, derived from
// the chat runtime's per-session slice and the `sessionState` unread pointer.
// Pure, so the shapes the card receives are pinned by tests; the host
// (`components/pet/pet-card-host.tsx`) feeds it live values.

import type { UIMessage } from "ai"
import type { PendingApproval } from "@cognia/agent-config-types"

import { runningTurnTail } from "./live-tail"
import {
  petCardRunStatus,
  type PetCardConversationState,
  type PetCardImageInput,
  type PetCardQueuedInput,
} from "./protocol"

/** The slice fields the card's state reads (`stores/chat/chat-store.ts`). */
export interface PetCardSliceView {
  status: "idle" | "streaming" | "awaiting_approval" | "error"
  errorMessage: string | null
  pendingApprovals: readonly PendingApproval[]
  steerQueue: readonly { id: string; text: string }[]
  messages: readonly UIMessage[]
}

/** The `sessionState` fields the card's unread reads. */
export interface PetCardUnreadView {
  unreadCount?: number
  updatedAt?: number
  lastReadAt?: number
}

export function petCardStateOf(input: {
  conversationId: string
  slice: PetCardSliceView | undefined
  unread: PetCardUnreadView | undefined
  revision: number
  imageInput?: PetCardImageInput | null
}): PetCardConversationState {
  const { conversationId, slice, unread, revision, imageInput } = input
  const status = petCardRunStatus(slice?.status)
  const queued: PetCardQueuedInput[] = (slice?.steerQueue ?? []).map((entry) => ({
    id: entry.id,
    text: entry.text,
  }))
  return {
    conversationId,
    status,
    errorMessage: status === "error" ? (slice?.errorMessage ?? null) : null,
    queued,
    unread: {
      count: Math.max(0, unread?.unreadCount ?? 0),
      // The watermark a read reports back (`markSessionReadOnHost`): a read
      // taken at it never clears a message that arrived after it.
      readThrough: unread?.updatedAt ?? unread?.lastReadAt ?? 0,
    },
    revision,
    ...(imageInput ? { imageInput } : {}),
  }
}

/** The asks the card shows: every one still pending, and the interrupted notices. */
export function petCardApprovalsOf(slice: PetCardSliceView | undefined): PendingApproval[] {
  return (slice?.pendingApprovals ?? []).slice()
}

/** The running turn's messages, or none while the conversation is idle. */
export function petCardLiveTailOf(slice: PetCardSliceView | undefined): UIMessage[] {
  if (!slice) return []
  if (slice.status !== "streaming" && slice.status !== "awaiting_approval") return []
  return runningTurnTail(slice.messages)
}

export function samePetCardState(
  a: PetCardConversationState | null,
  b: PetCardConversationState | null
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.conversationId === b.conversationId &&
    a.status === b.status &&
    a.errorMessage === b.errorMessage &&
    a.revision === b.revision &&
    JSON.stringify(a.imageInput) === JSON.stringify(b.imageInput) &&
    a.unread.count === b.unread.count &&
    a.unread.readThrough === b.unread.readThrough &&
    a.queued.length === b.queued.length &&
    a.queued.every(
      (entry, index) => entry.id === b.queued[index]?.id && entry.text === b.queued[index]?.text
    )
  )
}

export function samePetCardApprovals(
  a: readonly PendingApproval[],
  b: readonly PendingApproval[]
): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index]
      return (
        other !== undefined && entry.requestId === other.requestId && entry.status === other.status
      )
    })
  )
}
