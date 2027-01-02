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
// - Files the card hands over (`uploads.ts`) are held no longer than that
//   lease and that conversation, and let go once a send carried them.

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
import type { SessionMessageLocation } from "@/lib/chat/transcript/source"

import type { PetDeliverySource } from "@cognia/plugin-contract/types/pet/index"
import type { PetTopicStanding } from "@/types/pet/push"
import type { PetCardAnswer } from "./bridge"
import {
  PET_CARD_PRESENCE_TTL_MS,
  type PetCardAttachmentState,
  type PetCardClearResult,
  type PetCardMedia,
  type PetCardOpenTarget,
  type PetCardPetChoice,
  type PetCardPickerOptions,
  type PetCardRequest,
  type PetCardSnapshot,
} from "./protocol"
import { LiveVoiceCallError } from "@/lib/runtime/live-voice-call"
import type { PetCardCalls } from "./call-host"
import { dictationFailureCode, type PetCardDictations } from "./dictation-host"
import { createPetCardUploads, type PetCardPreparation, type PetCardUploadedFile } from "./uploads"

const log = createLogger("pet")

/** How many answered requests (and sends) are remembered for retries. */
const RECORD_LIMIT = 128

/** What the chat runtime did with a send. */
export type PetCardSendOutcome =
  | "accepted"
  | "busy"
  | "refused"
  | "unavailable"
  /** An attachment turned out unusable when the message was built. */
  | "attachment-rejected"
  /** The attachments' estimated tokens are over the ceiling and were not confirmed. */
  | { largeTokens: number }

/** What the card asks to send: words, files the pipeline prepared, or both. */
export interface PetCardOutgoing<P> {
  text: string
  attachments: readonly P[]
  confirmedLarge: boolean
}

/** `P` is what the main window's attachment pipeline makes of one file. */
export interface PetCardServiceDeps<P = unknown> {
  /** The pet conversation now (the `pet.conversation` topic), or null. */
  conversationId(): string | null
  snapshot(): Promise<PetCardSnapshot>
  readTimeline(request: SessionTimelineRequest): Promise<SessionTimelinePage>
  takeMessageTarget(conversationId: string): string | null
  locateMessage(request: { sessionId: string; messageId: string }): Promise<SessionMessageLocation>
  readTurnMessages(request: SessionTurnMessagesRequest): Promise<SessionTurnMessagesPage>
  /** The media `hash` as the conversation references it, or null. */
  readMedia(
    conversationId: string,
    hash: string,
    variant: "thumbnail" | "canonical"
  ): Promise<PetCardMedia | null>
  send(conversationId: string, message: PetCardOutgoing<P>): Promise<PetCardSendOutcome>
  prepareAttachment(
    file: PetCardUploadedFile,
    signal: AbortSignal,
    onProgress: (fraction: number) => void
  ): Promise<PetCardPreparation<P>>
  dictations: PetCardDictations
  /** Punctuate and tidy a transcript; rejects with a `reason` when it cannot. */
  formatDictation(conversationId: string, text: string): Promise<string>
  /** Tell the card an upload moved on. */
  attachmentChanged(uploadId: string, state: PetCardAttachmentState): void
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
  openSource(source: PetDeliverySource): Promise<void>
  stopSource(source: PetDeliverySource): Promise<void>
  calls: PetCardCalls
  /** The pet's own words for who it is, for the call's instructions. */
  persona(): Promise<string | undefined>
  /** Open a tray row in the main window; false when it is gone. */
  openActivity(rowId: string): Promise<boolean>
  clearActivity(rowIds: readonly string[]): Promise<void>
  topicStanding(topic: string): Promise<PetTopicStanding>
  answerTopic(topic: string, watch: boolean): Promise<PetTopicStanding>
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
const fail = (
  error: Exclude<PetCardAnswer, { ok: true }>["error"],
  code?: string
): PetCardAnswer => ({ ok: false, error, ...(code !== undefined ? { code } : {}) })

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
  "takeMessageTarget",
  "clear",
  "choosePet",
  "answerShortcutOffer",
  "dictationStart",
  "dictationStop",
  "callPrepare",
  "callTool",
])

export function createPetCardService<P>(deps: PetCardServiceDeps<P>): PetCardService {
  const uploads = createPetCardUploads<P>({
    prepare: (file, signal, onProgress) => deps.prepareAttachment(file, signal, onProgress),
    onChange: (uploadId, state) => deps.attachmentChanged(uploadId, state),
  })
  const answered = new Map<string, Promise<PetCardAnswer>>()
  const sends = new Map<string, Promise<PetCardAnswer>>()
  let held: string | null = null
  let expiry: unknown = null
  let disposed = false

  /** What the card handed over is held no longer than the card is there for it. */
  const letGo = () => {
    uploads.clear()
    deps.dictations.cancel()
    deps.calls.drop()
  }

  const release = () => {
    if (expiry !== null) deps.clearTimer(expiry)
    expiry = null
    if (held !== null) deps.releasePane(held)
    held = null
    letGo()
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
      letGo()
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

  const dictated = async (work: () => Promise<string>): Promise<PetCardAnswer> => {
    try {
      return ok({ text: await work() })
    } catch (error) {
      return fail("dictation", dictationFailureCode(error))
    }
  }

  const called = async (work: () => Promise<unknown>): Promise<PetCardAnswer> => {
    try {
      return ok(await work())
    } catch (error) {
      if (error instanceof LiveVoiceCallError) return fail("call", error.code)
      throw error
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
      case "takeMessageTarget": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        return ok({ messageId: deps.takeMessageTarget(request.conversationId) })
      }
      case "locateMessage": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        return transcriptRead(() =>
          deps.locateMessage({ sessionId: request.conversationId, messageId: request.messageId })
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
        const uploadIds = request.attachments ?? []
        const collected = uploads.collect(uploadIds)
        if (!collected.ok) return fail(collected.error)
        const sent = deps
          .send(request.conversationId, {
            text: request.text,
            attachments: collected.items,
            confirmedLarge: request.confirmedLarge === true,
          })
          .then((outcome): PetCardAnswer => {
            if (typeof outcome === "object") {
              return fail("attachments-large", String(Math.ceil(outcome.largeTokens)))
            }
            switch (outcome) {
              case "accepted":
                for (const uploadId of uploadIds) uploads.discard(uploadId)
                return ok({ accepted: true })
              case "attachment-rejected":
                return fail("attachment-rejected")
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
      case "attachmentChunk": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        const { uploadId, name, mediaType, size, index, bytes } = request
        const state = uploads.receive({ uploadId, name, mediaType, size, index, bytes })
        return state ? ok({ state }) : fail("attachment-missing")
      }
      case "attachmentDiscard":
        uploads.discard(request.uploadId)
        return ok({ discarded: true })
      case "dictationStart": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        deps.dictations.start(request.dictationId)
        return ok({ started: true })
      }
      case "dictationAudio":
        return deps.dictations.audio(request.dictationId, request.sampleRate, request.samples)
          ? ok({ taken: true })
          : fail("not-found")
      case "dictationStop":
        return dictated(() => deps.dictations.stop(request.dictationId))
      case "dictationCancel":
        deps.dictations.cancel(request.dictationId)
        return ok({ cancelled: true })
      case "dictationFormat": {
        const refused = scope(request.conversationId)
        if (refused) return refused
        return dictated(() => deps.formatDictation(request.conversationId, request.text))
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
      case "deliverySource":
        await (request.action === "open" ? deps.openSource : deps.stopSource)(request.from)
        return ok({ done: true })
      case "callPrepare": {
        const { conversationId, callId } = request
        const refused = scope(conversationId)
        if (refused) return refused
        return called(async () => {
          const persona = await deps.persona()
          return deps.calls.prepare(callId, {
            sessionId: conversationId,
            ...(persona ? { persona } : {}),
          })
        })
      }
      case "callSession":
        return called(() => deps.calls.openSession(request.callId, request.session))
      case "callDecide":
        return called(() => deps.calls.decideTool(request.callId, request.tool))
      case "callTool":
        return called(() => deps.calls.runTool(request.callId, request.toolCallId))
      case "callCancelTool":
        await deps.calls.cancelTool(request.callId, request.toolCallId)
        return ok({ cancelled: true })
      case "callHandOver":
        return called(() => deps.calls.decideHandOver(request.callId, request.request))
      case "callSave":
        return called(async () => {
          await deps.calls.save(request.callId, request.transcript)
          return { saved: true }
        })
      case "callReport":
        await deps.calls.report(request.callId, request.report)
        return ok({ taken: true })
      case "callEnd":
        return called(async () => {
          await deps.calls.end(request.callId, request.transcript)
          return { ended: true }
        })
      case "openActivity":
        return (await deps.openActivity(request.rowId)) ? ok({ opened: true }) : fail("not-found")
      case "clearActivity":
        await deps.clearActivity(request.rowIds)
        return ok({ cleared: true })
      case "watchTopic":
        return ok({
          standing:
            request.watch === undefined
              ? await deps.topicStanding(request.topic)
              : await deps.answerTopic(request.topic, request.watch),
        })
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
      // A file was picked for the conversation the card was showing.
      letGo()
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
