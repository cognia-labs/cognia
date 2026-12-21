// The main window's answer to the pet card (ADR-0273 §5, plan §4.2): what each
// bridge request does. Every read and write goes through the main window's own
// paths, injected here so the rules are testable without the chat runtime:
//
// - Requests naming the conversation must name the pet's current one, else
//   `conversation-changed` (no-pet when there is none).
// - A repeated `requestId` (the card retrying after a timeout) is answered
//   from the record of the first, so a retried clear or approval acts once.
//   A repeated send `clientRequestId` lands once the same way.
// - The card's presence lease holds the pet conversation open as a pane of
//   the chat store, so its permission requests reach the card instead of being
//   denied as "not open". The lease lapses without renewal and follows the pet
//   conversation when it changes.

import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  PendingApproval,
  SessionTimelinePage,
  SessionTimelineRequest,
  SessionTurnMessagesPage,
  SessionTurnMessagesRequest,
} from "@cognia/agent-config-types"
import { createLogger } from "@cognia/logging"

import type { PetCardAnswer } from "./bridge"
import {
  PET_CARD_PRESENCE_TTL_MS,
  type PetCardClearResult,
  type PetCardMedia,
  type PetCardOpenTarget,
  type PetCardPetChoice,
  type PetCardPickerOptions,
  type PetCardRequest,
  type PetCardSnapshot,
} from "./protocol"

const log = createLogger("pet")

/** How many answered requests (and sends) are remembered for retries. */
const RECORD_LIMIT = 128

/** What the chat runtime did with a send. */
export type PetCardSendOutcome = "accepted" | "busy" | "refused" | "unavailable"

export interface PetCardServiceDeps {
  /** The pet conversation now (the `pet.conversation` topic), or null. */
  conversationId(): string | null
  snapshot(): Promise<PetCardSnapshot>
  readTimeline(request: SessionTimelineRequest): Promise<SessionTimelinePage>
  readTurnMessages(request: SessionTurnMessagesRequest): Promise<SessionTurnMessagesPage>
  /** The media `hash` as the conversation references it, or null. */
  readMedia(
    conversationId: string,
    hash: string,
    variant: "thumbnail" | "canonical"
  ): Promise<PetCardMedia | null>
  send(conversationId: string, text: string): Promise<PetCardSendOutcome>
  /** Stop the running turn: `idle` when none runs, `unavailable` without a chat runtime. */
  stop(conversationId: string): Promise<"stopped" | "idle" | "unavailable">
  /** The still-answerable ask, or null when it was answered or its call ended. */
  pendingApproval(conversationId: string, approvalRequestId: string): PendingApproval | null
  /** False when no chat runtime is mounted; rejects when delivery failed. */
  answerApproval(
    approval: PendingApproval,
    decision: ApprovalDecision,
    options?: ApprovalResponseOptions
  ): Promise<boolean>
  /** Take down an interrupted ask; false when there is no such notice. */
  dismissApproval(conversationId: string, approvalRequestId: string): boolean
  markRead(conversationId: string, readThrough: number): Promise<void>
  clear(): Promise<PetCardClearResult | null>
  openInMain(target: PetCardOpenTarget): Promise<void>
  /** Record the answer to the shortcut offer; `take` opens where it is set. */
  answerShortcutOffer(take: boolean): Promise<void>
  pickerOptions(): Promise<PetCardPickerOptions>
  /** The new pet's conversation id, or null when the choice did not take. */
  choosePet(choice: PetCardPetChoice): Promise<string | null>
  holdPane(conversationId: string): void
  releasePane(conversationId: string): void
  setTimer(run: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
}

export interface PetCardService {
  handle(request: PetCardRequest): Promise<PetCardAnswer>
  /** The pet conversation changed: move the card's hold to the new one. */
  conversationChanged(conversationId: string | null): void
  /** Whether a live card holds the pet conversation open. */
  isHeld(): boolean
  dispose(): void
}

const ok = (value: unknown): PetCardAnswer => ({ ok: true, value })
const fail = (error: Exclude<PetCardAnswer, { ok: true }>["error"]): PetCardAnswer => ({
  ok: false,
  error,
})

function remember<V>(record: Map<string, V>, key: string, value: V): void {
  record.set(key, value)
  if (record.size > RECORD_LIMIT) {
    const oldest = record.keys().next().value
    if (oldest !== undefined) record.delete(oldest)
  }
}

/** The transcript protocol's code on a refused read, else null. */
function transcriptCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : null
}

const MUTATING: ReadonlySet<PetCardRequest["kind"]> = new Set([
  "send",
  "abort",
  "approve",
  "dismissApproval",
  "markRead",
  "clear",
  "choosePet",
  "answerShortcutOffer",
])

export function createPetCardService(deps: PetCardServiceDeps): PetCardService {
  const answered = new Map<string, Promise<PetCardAnswer>>()
  const sends = new Map<string, Promise<PetCardAnswer>>()
  let held: string | null = null
  let expiry: unknown = null
  let disposed = false

  const release = () => {
    if (expiry !== null) deps.clearTimer(expiry)
    expiry = null
    if (held !== null) deps.releasePane(held)
    held = null
  }

  const hold = (conversationId: string) => {
    if (held !== conversationId) {
      if (held !== null) deps.releasePane(held)
      deps.holdPane(conversationId)
      held = conversationId
    }
    if (expiry !== null) deps.clearTimer(expiry)
    expiry = deps.setTimer(() => {
      expiry = null
      if (held !== null) {
        log.info("pet card lease lapsed", { reason: "presence-expired" })
        deps.releasePane(held)
        held = null
      }
    }, PET_CARD_PRESENCE_TTL_MS)
  }

  /** The request's conversation is the pet's, or why not. */
  const scope = (conversationId: string): PetCardAnswer | null => {
    const current = deps.conversationId()
    if (current === null) return fail("no-pet")
    return current === conversationId ? null : fail("conversation-changed")
  }

  const transcriptRead = async (read: () => Promise<unknown>): Promise<PetCardAnswer> => {
    try {
      return ok(await read())
    } catch (error) {
      const code = transcriptCode(error)
      return code ? { ok: false, error: "transcript", code } : fail("failed")
    }
  }

  const run = async (request: PetCardRequest): Promise<PetCardAnswer> => {
    switch (request.kind) {
      case "snapshot":
        return ok(await deps.snapshot())
      case "pickerOptions":
        return ok(await deps.pickerOptions())
      case "presence": {
        if (request.leaving) {
          release()
          return ok({ held: false })
        }
        const current = deps.conversationId()
        if (current === null) {
          release()
          return ok({ held: false })
        }
        hold(current)
        return ok({ held: true })
      }
      case "timeline": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        return transcriptRead(() =>
          deps.readTimeline({
            sessionId: request.conversationId,
            direction: "backward",
            ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          })
        )
      }
      case "turnMessages": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        return transcriptRead(() =>
          deps.readTurnMessages({ ...request.request, sessionId: request.conversationId })
        )
      }
      case "media": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        const media = await deps.readMedia(request.conversationId, request.hash, request.variant)
        return media ? ok(media) : fail("not-found")
      }
      case "send": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        const key = `${request.conversationId}\u0000${request.clientRequestId}`
        const known = sends.get(key)
        if (known) return known
        const sent = deps
          .send(request.conversationId, request.text)
          .then((outcome): PetCardAnswer => {
            switch (outcome) {
              case "accepted":
                return ok({ accepted: true })
              case "busy":
                return fail("busy")
              case "unavailable":
                return fail("unavailable")
              default:
                return fail("failed")
            }
          })
        remember(sends, key, sent)
        // A refusal is not a landing: let the person's retry try again.
        void sent.then((answer) => {
          if (!answer.ok && sends.get(key) === sent) sends.delete(key)
        })
        return sent
      }
      case "abort": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        const stopped = await deps.stop(request.conversationId)
        if (stopped === "unavailable") return fail("unavailable")
        return ok({ stopped: stopped === "stopped" })
      }
      case "approve": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        const approval = deps.pendingApproval(request.conversationId, request.approvalRequestId)
        if (!approval) return fail("already-resolved")
        if (request.decision === "allow_always" && approval.suppressAlwaysAllowRule) {
          return fail("not-permitted")
        }
        const options: ApprovalResponseOptions = {
          ...(request.message !== undefined ? { message: request.message } : {}),
          ...(request.updatedInput !== undefined ? { updatedInput: request.updatedInput } : {}),
          ...(request.forRequest !== undefined ? { forRequest: request.forRequest } : {}),
        }
        const delivered = await deps.answerApproval(
          approval,
          request.decision,
          Object.keys(options).length > 0 ? options : undefined
        )
        return delivered ? ok({ answered: true }) : fail("unavailable")
      }
      case "dismissApproval": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        return deps.dismissApproval(request.conversationId, request.approvalRequestId)
          ? ok({ dismissed: true })
          : fail("already-resolved")
      }
      case "markRead": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        await deps.markRead(request.conversationId, request.readThrough)
        return ok({ read: true })
      }
      case "clear": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        const result = await deps.clear()
        return result ? ok(result) : fail("no-pet")
      }
      case "openInMain":
        await deps.openInMain(request.target)
        return ok({ opened: true })
      case "answerShortcutOffer":
        await deps.answerShortcutOffer(request.take)
        return ok({ answered: true })
      case "choosePet": {
        const conversationId = await deps.choosePet(request.choice)
        return conversationId ? ok({ conversationId }) : fail("failed")
      }
    }
  }

  return {
    handle(request) {
      if (disposed) return Promise.resolve(fail("unavailable"))
      if (MUTATING.has(request.kind)) {
        const known = answered.get(request.requestId)
        if (known) return known
      }
      const answer = run(request).catch((error: unknown): PetCardAnswer => {
        log.warn("pet card request failed", {
          kind: request.kind,
          error: error instanceof Error ? error.message : String(error),
        })
        return fail("failed")
      })
      if (MUTATING.has(request.kind)) remember(answered, request.requestId, answer)
      return answer
    },
    conversationChanged(conversationId) {
      if (held === null || held === conversationId) return
      if (conversationId === null) {
        release()
        return
      }
      // The card is still alive (its lease runs): hold the new conversation
      // for the rest of that lease instead of dropping the pane until the
      // next renewal.
      deps.releasePane(held)
      deps.holdPane(conversationId)
      held = conversationId
    },
    isHeld: () => held !== null,
    dispose() {
      disposed = true
      release()
      answered.clear()
      sends.clear()
    },
  }
}
