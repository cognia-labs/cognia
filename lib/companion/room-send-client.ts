/**
 * Companion side of `room_send` / `room_stop` (ADR-0177).
 *
 * A paired phone or web companion never orchestrates a team room. It asks
 * the host to, over the routing transport, and renders the member events the
 * host's sidecar streams back. Both commands are `target: execution` arms
 * bridged to the host's `lib/companion/desktop-write-source.ts`.
 *
 * `room_send` returns as soon as the host accepted the turn. A team turn can
 * run for minutes, far past the bridge's 30s request timeout, so the host
 * runs it detached and the companion learns the outcome from the events.
 */

import type { ChatTemplateRun } from "@/lib/chat/template/run"
import { transport } from "@/lib/tauri"
import { captureDispatchTransport } from "@/lib/execution/dispatch-transport"
import { detectHostProfile } from "@/lib/platform/capabilities"
import type { MessageReplyTo, SendContent, SendOptions } from "@cognia/agent-config-types"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import type { ContextRef } from "@/lib/chat/mentions/types"
import type { PromptPreambleSummary } from "@/lib/chat/prompt-preamble"
import type { RoomTurnRefusal } from "@/lib/chat/room/types"

export const ROOM_SEND_COMMAND = "room_send"
export const ROOM_STOP_COMMAND = "room_stop"
export const ROOM_TURN_SETTLED_CHANNEL = "room://turn-settled"
const replyChannels = ["claude://message", ROOM_TURN_SETTLED_CHANNEL]
const preparing = new Set<{ sessionId: string; cancel: () => void }>()

export interface RoomTurnSettlement {
  settlementId: string
  failed: boolean
}

export function onRoomTurnSettled(receive: (frame: RoomTurnSettlement) => void) {
  return transport.subscribe<RoomTurnSettlement>(ROOM_TURN_SETTLED_CHANNEL, (frame) => {
    if (
      frame &&
      typeof frame.settlementId === "string" &&
      frame.settlementId.length > 0 &&
      frame.settlementId.length <= 64 &&
      typeof frame.failed === "boolean"
    ) {
      receive({ settlementId: frame.settlementId, failed: frame.failed })
    }
  })
}

export interface RoomSendRequest {
  sessionId: string
  /** Absent for `regenerate`, whose content the host already holds. */
  content?: SendContent
  webSearchContext?: SendOptions["webSearchContext"]
  attachmentManifest?: readonly AttachmentManifestEntry[]
  /** Template provenance retained only on the user transcript row. */
  templateRun?: ChatTemplateRun
  /** Re-issue the room's last user turn instead of sending `content`. */
  regenerate?: boolean
  /** Replace this user message with `content` and re-run the turn below it. */
  editMessageId?: string
  /** The message this turn answers (ADR-0177), stamped on the user row by the host. */
  replyTo?: MessageReplyTo
  /** The members the composer picked to answer (ADR-0177), in pick order. */
  targetMemberIds?: string[]
  ephemeralSkillIds?: readonly string[]
  /**
   * The records this turn cites (ADR-0157): the sent context chips plus the
   * typed `@…` tokens. The envelope inside `content` carries the snapshot to
   * the model, but only this field lets the persisted row keep its citations —
   * without it the host's user row gets no `metadata.mentions` and no
   * backlink.
   */
  citations?: readonly ContextRef[]
  /** What the context envelope in `content` carries — sections and reference names, never bodies. */
  promptPreamble?: PromptPreambleSummary
}

export interface RoomSendResponse {
  accepted: boolean
  /** False when the Host stored the turn without starting a member. */
  replyExpected?: boolean
  settlementId?: string
  /**
   * For a regenerate or an edit: files the host could not send again with the
   * turn (a natively sent video, an image whose bytes are gone), by filename.
   * The host resends the rest; the companion names these to the user.
   */
  notResent?: string[]
}

/**
 * A host turns a room turn away (ADR-0252) by failing the request with this
 * prefix and the reason, because the bridge carries a failure's message
 * alone. The reason is a diagnostic code the companion shows as such.
 */
const ROOM_SEND_REFUSED = "room_send refused: "
const ROOM_TURN_REFUSALS: readonly RoomTurnRefusal[] = ["roomRunsOnServer", "teamSessionMissing"]

export function roomSendRefusalMessage(reason: RoomTurnRefusal): string {
  return `${ROOM_SEND_REFUSED}${reason}`
}

/** The refusal a failed `room_send` carries, or `null` for any other failure. */
export function roomSendRefusalOf(err: unknown): RoomTurnRefusal | null {
  const message =
    typeof err === "string"
      ? err
      : err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : ""
  const at = message.indexOf(ROOM_SEND_REFUSED)
  if (at < 0) return null
  const reason = message.slice(at + ROOM_SEND_REFUSED.length).trim()
  return ROOM_TURN_REFUSALS.find((known) => known === reason) ?? null
}

export type RoomSendResult = RoomSendResponse & { settlementUnavailable?: true }

export async function sendRoomTurn(request: RoomSendRequest): Promise<RoomSendResult> {
  const { target, sameHost } = captureDispatchTransport(detectHostProfile())
  if (target.whenSubscribed && !target.hasSubscribedChannels?.(replyChannels)) {
    let cancel!: () => void
    const stopped = new Promise<void>((resolve) => {
      cancel = resolve
    })
    const attempt = { sessionId: request.sessionId, cancel }
    preparing.add(attempt)
    try {
      await Promise.race([target.whenSubscribed(replyChannels, 5000), stopped])
      if (
        !preparing.has(attempt) ||
        !sameHost() ||
        target.hasSubscribedChannels?.(["claude://message"]) === false
      ) {
        return { accepted: false }
      }
    } finally {
      preparing.delete(attempt)
    }
  }
  const subscribed = target.hasSubscribedChannels?.(replyChannels)
  const result = await target.call<RoomSendResponse | null>(ROOM_SEND_COMMAND, {
    ...request,
    ...(request.attachmentManifest ? { attachmentManifest: [...request.attachmentManifest] } : {}),
  })
  if (
    result?.accepted &&
    result.settlementId &&
    (subscribed === false || target.hasSubscribedChannels?.(replyChannels) === false)
  ) {
    return { ...result, settlementUnavailable: true }
  }
  return result ?? { accepted: false }
}

/**
 * Stop the room, or with `characterId` (ADR-0177) one member of it
 * while the rest of the round goes on.
 */
export async function stopRoomTurn(sessionId: string, characterId?: string): Promise<void> {
  if (!characterId) {
    for (const attempt of preparing) {
      if (attempt.sessionId !== sessionId) continue
      preparing.delete(attempt)
      attempt.cancel()
    }
  }
  await transport.call<null>(ROOM_STOP_COMMAND, {
    sessionId,
    ...(characterId ? { characterId } : {}),
  })
}
