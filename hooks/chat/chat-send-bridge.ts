"use client"

/**
 * Minimal bridge from non-hook UI (message parts, inline cards) back into the
 * chat hook's `send`. Mirrors `registerBackgroundReplaySend` in
 * `background-result-runtime.ts`: the controller registers its send once, and
 * any rendered surface can then inject an ordinary user message into a session
 * without threading a callback through the whole transcript tree.
 *
 * Delivery inherits `send`'s own routing — a running turn turns the message
 * into a live steer or a queued replay, an idle one starts a fresh turn. That
 * is exactly what answering a non-blocking agent question wants (Codex's
 * async-question model: the answer is an ordinary message, never a waiter
 * resolution).
 */

import type { SendContent } from "@cognia/agent-config-types"
import type { AutomatedTurnProducer } from "@cognia/agent-config-types/automated-turn"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import type { AgentChatSendCallOptions } from "./agent-chat-turn-helpers"

/**
 * What a send did with the input: it reached the transcript (`accepted`), the
 * conversation was stopping or preparing a turn and took no input (`busy`), or
 * the send refused it for any other reason (`refused`: a paused project, a
 * failed gate, an unusable input).
 */
export type ChatSendOutcome = "accepted" | "busy" | "refused"

/**
 * The chat hook's send, as registered. Settles with what happened to the input
 * (never rejects). `onInputAccepted` runs once, the moment a user or steer row
 * takes the input — for some lanes well before the promise settles, which may
 * wait for the turn itself. `attachmentManifest` describes the leading
 * attachment blocks of a structured `content` (`buildSendContent`).
 */
export type ChatSendBridge = (
  content: SendContent,
  sessionId: string,
  automatedTurn?: AutomatedTurnProducer,
  onInputAccepted?: () => void,
  attachmentManifest?: readonly AttachmentManifestEntry[],
  unattended?: UnattendedChatTurn
) => Promise<ChatSendOutcome>

/** What a turn nobody waits for runs with. See the send's own `unattended`. */
export type UnattendedChatTurn = NonNullable<AgentChatSendCallOptions["unattended"]> &
  Pick<AgentChatSendCallOptions, "modelOverride">

/** Whether a send's rejection is the turn lock's "busy" (`use-agent-chat-controller.ts`). */
export function isChatTurnBusyError(error: unknown): boolean {
  return error instanceof Error && error.message === "session_turn_busy"
}

let bridge: ChatSendBridge | undefined

/** Register the chat hook's send (returns an unregister for unmount). */
export function registerChatSendBridge(send: ChatSendBridge): () => void {
  bridge = send
  return () => {
    if (bridge === send) bridge = undefined
  }
}

/**
 * Send `text` into `sessionId` as an ordinary user message. Returns false when
 * no chat runtime is registered (hook not mounted) or the input is unusable —
 * callers can keep their affordance interactive rather than pretending an
 * answer was delivered.
 */
export function sendChatMessage(sessionId: string, text: string): boolean {
  if (!bridge || !sessionId || !text.trim()) return false
  void bridge(text, sessionId)
  return true
}

/**
 * Send `text` on behalf of an automation (the project coordinator). The user
 * row is stamped `metadata.automatedTurn`, so it is never read as the person's
 * instruction (ADR-0239). A surface a person acts through uses
 * {@link sendChatMessage}.
 */
export function sendAutomatedChatMessage(
  sessionId: string,
  text: string,
  producer: AutomatedTurnProducer
): boolean {
  if (!bridge || !sessionId || !text.trim()) return false
  void bridge(text, sessionId, producer)
  return true
}

/**
 * Like {@link sendAutomatedChatMessage}, for an automation that keeps its own
 * copy of the text until the chat takes it (a project thread's staged brief,
 * ADR-0204). Null when no chat runtime is registered or the input is
 * unusable. Otherwise settles true as soon as the input reaches the
 * transcript — from then on the turn owns it, with its own failure marks,
 * retry and queue — and false when the send refused it first (a paused
 * project, a busy session, a failed gate). It never waits for the turn to end.
 */
export function submitAutomatedChatMessage(
  sessionId: string,
  text: string,
  producer: AutomatedTurnProducer
): Promise<boolean> | null {
  const send = bridge
  if (!send || !sessionId || !text.trim()) return null
  return new Promise<boolean>((resolve) => {
    try {
      Promise.resolve(send(text, sessionId, producer, () => resolve(true))).then(
        (outcome) => resolve(outcome === "accepted"),
        () => resolve(false)
      )
    } catch {
      resolve(false)
    }
  })
}

function isEmptyContent(content: SendContent): boolean {
  return typeof content === "string" ? !content.trim() : content.length === 0
}

/**
 * Send `content` into `sessionId` as the person's own message from a surface
 * outside the chat runtime's tree that must report what happened (the pet
 * card, through the main window). Settles `accepted` as soon as the input
 * reaches the transcript, never waiting for the turn; `unavailable` when no
 * chat runtime is registered. Attachments go in as the composer builds them:
 * `content` and `attachmentManifest` from `buildSendContent`.
 */
export function submitChatMessage(
  sessionId: string,
  content: SendContent,
  attachmentManifest?: readonly AttachmentManifestEntry[]
): Promise<ChatSendOutcome | "unavailable"> {
  const send = bridge
  if (!send) return Promise.resolve("unavailable")
  if (!sessionId || isEmptyContent(content)) return Promise.resolve("refused")
  return new Promise<ChatSendOutcome>((resolve) => {
    try {
      const accepted = () => resolve("accepted")
      const settled = attachmentManifest?.length
        ? send(content, sessionId, undefined, accepted, attachmentManifest)
        : send(content, sessionId, undefined, accepted)
      Promise.resolve(settled).then(
        (outcome) => resolve(outcome),
        () => resolve("refused")
      )
    } catch {
      resolve("refused")
    }
  })
}

/**
 * Start a turn in `sessionId` on an automation's own account (the desktop pet
 * speaking first). Unlike {@link submitChatMessage} it never joins or queues
 * behind a turn that runs: that answers `busy`, and the caller decides when to
 * ask again.
 */
export function submitUnattendedChatTurn(
  sessionId: string,
  text: string,
  producer: AutomatedTurnProducer,
  turn: UnattendedChatTurn
): Promise<ChatSendOutcome | "unavailable"> {
  const send = bridge
  if (!send) return Promise.resolve("unavailable")
  if (!sessionId || !text.trim()) return Promise.resolve("refused")
  return new Promise<ChatSendOutcome>((resolve) => {
    try {
      Promise.resolve(
        send(text, sessionId, producer, () => resolve("accepted"), undefined, turn)
      ).then(resolve, () => resolve("refused"))
    } catch {
      resolve("refused")
    }
  })
}

/**
 * Re-run a session's last turn — the Retry on a transcript row whose turn never
 * ran (`components/chat/message-parts/turn-admission-badge.tsx`). A separate
 * registration because a retry is a regenerate, not a new message: the user's
 * message is already in the transcript and must not be appended again.
 */
export type ChatRetryBridge = (sessionId: string) => void

let retryBridge: ChatRetryBridge | undefined

export function registerChatRetryBridge(retry: ChatRetryBridge): () => void {
  retryBridge = retry
  return () => {
    if (retryBridge === retry) retryBridge = undefined
  }
}

/** Returns false when no chat runtime is mounted to run the retry. */
export function retryChatTurn(sessionId: string): boolean {
  if (!retryBridge || !sessionId) return false
  retryBridge(sessionId)
  return true
}

export function __resetChatSendBridgeForTesting(): void {
  bridge = undefined
  retryBridge = undefined
}
