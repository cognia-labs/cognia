"use client"

/**
 * Shared steer-queue runtime state for the chat send hooks.
 *
 * A steer is a follow-up the user typed while a turn was still running. There
 * are two delivery lanes, and this module owns the bookkeeping for both:
 *
 *  • **live** — the Anthropic sidecar accepts a message into the running
 *    query's streaming input (`lib/ai/agent/execution/sidecar-client.ts` `steerSession`). The turn is
 *    never restarted and nothing is discarded.
 *  • **queued** — every other provider/phase (and Anthropic once that query
 *    closed its input) holds the message here and replays it as a fresh,
 *    framed turn when the running turn settles. A same-session send during a
 *    live turn would otherwise make the sidecar close-and-restart it
 *    (host `restartReason`), silently dropping its context.
 *
 * `useAgentChat` (direct sessions) and the room runner (team sessions,
 * `lib/chat/room/`) enforce the same rule, so the module-scope pieces — the
 * arm-set, the drain, and the message-state transitions — live here and are
 * shared by both. No React: it sits below the UI layer so the runner, which
 * the headless Node backend also runs, need not import a hook (ADR-0252 §6).
 */

import { useChatStore, type ChatStatus, type SteerEntry } from "@/stores/chat"
import {
  buildQueuedTurnPayload,
  isHeldSteer,
  steerMetaOf,
  stripSteerPrefix,
  type SteerFallbackReason,
  type SteerMessageMeta,
  type SteerState,
} from "@/lib/chat/steer"
import { branchMeta, continuationOwnerOf, visibleThread } from "@/lib/chat/branch-visibility"
import { persistMessages } from "@/lib/db/messages"
import type { MessageReplyTo, SendContent, SendOptions } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"
import {
  promptPreambleOfParts,
  splitPromptPreamble,
  type PromptPreambleSummary,
} from "@/lib/chat/prompt-preamble"
import {
  carryEnvelope,
  composerRestoreFromMessage,
  isEmptyComposerRestore,
  mergeComposerRestores,
  type ComposerRestorePayload,
} from "@/lib/chat/composer-restore"
import { dispatchComposerAppend } from "@/lib/chat/composer-append"
import { mergeContextRefs } from "@/lib/chat/mentions/merge-refs"
import { LOCAL_PERSON_RUN, type LocalPersonRun } from "@/lib/execution/acting-authority"
import {
  derivedBriefProducer,
  frameDerivedBrief,
  mergeSteerWebSearchContexts,
  takeBoundaryBatch,
  type DerivedSteerSource,
  type SteerDrainReferences,
} from "@/lib/execution/steer-queue"
import type { AutomatedTurnProducer } from "@cognia/agent-config-types/automated-turn"
import { automatedTurnMetadata } from "@cognia/agent-config-types/automated-turn"
import {
  isSteerTaken,
  registerSessionSteerLane,
  settleHeldSteer,
  type SteerOutcome,
} from "@/lib/execution/steer"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"

const localPersonSteers = new Set<string>()
export function recordLocalPersonSteer(
  sessionId: string,
  entryId: string,
  authorization: LocalPersonRun | undefined
): void {
  if (authorization !== LOCAL_PERSON_RUN) return
  localPersonSteers.add(JSON.stringify([sessionId, entryId]))
  if (localPersonSteers.size > 4096)
    localPersonSteers.delete(localPersonSteers.values().next().value!)
}

/** Sessions whose imminent settle must drain the steer queue even if the turn
 * ended via interrupt/error (set by `interruptAndSteer`). A natural clean end
 * always drains regardless of this set. */
export const steerArmed = new Set<string>()

/** Attach a live-accepted follow-up's sources to the turn that is already running. */
export function mergeSteerWebSearchIntoLastSend(
  sessionId: string,
  webSearchContext: SendOptions["webSearchContext"]
): void {
  if (!webSearchContext) return
  const store = useChatStore.getState()
  const last = store.lastSendBySession[sessionId]
  if (!last) return
  store.setLastSend(sessionId, {
    ...last,
    options: {
      ...last.options,
      webSearchContext: mergeSteerWebSearchContexts([
        last.options.webSearchContext,
        webSearchContext,
      ]),
    },
  })
}

/** Live status for a session (its slice, falling back to the active mirror). */
export function sessionStatusOf(sessionId: string): ChatStatus {
  const s = useChatStore.getState()
  return s.sessions[sessionId]?.status ?? (sessionId === s.activeSessionId ? s.status : "idle")
}

/** Navigation tabs, embedded panes and headless background holds (ADR-0204)
 * all receive live state. Pane and hold lifetimes do not change the navigation
 * tab strip or the focused session. */
export function isSessionOpen(sessionId: string): boolean {
  const state = useChatStore.getState()
  return (
    state.openSessionIds.includes(sessionId) ||
    Boolean(state.paneIdsBySession?.[sessionId]?.length) ||
    Boolean(state.backgroundHolds?.[sessionId]?.length)
  )
}

/**
 * Open only through a headless hold — no tab, pane or focus shows it. Such a
 * session's user is somewhere else, so its waits are measured in hours, not
 * the minutes a visible prompt gets.
 */
export function isHeldInBackgroundOnly(sessionId: string): boolean {
  const state = useChatStore.getState()
  return (
    Boolean(state.backgroundHolds?.[sessionId]?.length) &&
    !state.openSessionIds.includes(sessionId) &&
    !state.paneIdsBySession?.[sessionId]?.length &&
    state.activeSessionId !== sessionId
  )
}

/** Every session {@link isSessionOpen} would accept, from one store snapshot. */
export function liveSessionIds(
  state: Pick<
    ReturnType<typeof useChatStore.getState>,
    "openSessionIds" | "paneIdsBySession" | "backgroundHolds"
  >
): Set<string> {
  return new Set([
    ...state.openSessionIds,
    ...Object.keys(state.paneIdsBySession ?? {}),
    ...Object.keys(state.backgroundHolds ?? {}),
  ])
}

/**
 * Rewrite the `metadata.steer` of every message the predicate selects, then
 * persist. The persist matters: a steer's delivery state is the only record
 * distinguishing "the model saw this" from "this was shown optimistically and
 * never arrived", and the turn's own `persistMessages` may already have run by
 * the time a state flips. Best-effort — a persist failure leaves the store
 * correct for this session and is re-derived as `failed` on the next load.
 */
function patchSteerMessages(
  sessionId: string,
  select: (meta: NonNullable<ReturnType<typeof steerMetaOf>>) => boolean,
  patch: {
    state?: SteerState
    reason?: string
    heldReceiptIds?: readonly string[]
    fallback?: SteerFallbackReason
  }
): void {
  const store = useChatStore.getState()
  const messages = store.sessions[sessionId]?.messages
  if (!messages || messages.length === 0) return

  let changed = false
  const next = messages.map((message) => {
    const meta = steerMetaOf(message.metadata)
    if (!meta || !select(meta)) return message
    const state = patch.state ?? meta.state
    if (
      meta.state === state &&
      !patch.heldReceiptIds &&
      (!patch.fallback || meta.fallback === patch.fallback)
    )
      return message
    changed = true
    return {
      ...message,
      metadata: {
        ...((message.metadata as Record<string, unknown> | undefined) ?? {}),
        steer: {
          ...meta,
          state,
          ...(patch.reason ? { reason: patch.reason } : {}),
          ...(patch.heldReceiptIds ? { heldReceiptIds: [...patch.heldReceiptIds] } : {}),
          ...(patch.fallback ? { fallback: patch.fallback } : {}),
        },
      },
    } as UIMessage
  })
  if (!changed) return

  store.replaceSessionMessages(sessionId, next)
  void persistMessages(sessionId, next).catch((err) =>
    console.error("steer state persist failed", err)
  )
}

/**
 * Which external agent is driving each session's *live* turn.
 *
 * The composer's `useAgentRuntimeStore` cannot answer this: it is one global
 * selection meaning "what the next turn I start will use". In split view a
 * follow-up typed into a background pane would consult the focused pane's
 * choice — steering the wrong agent, or missing the live lane entirely and
 * queueing a message that could have been delivered. A turn records its own
 * lane when it dispatches and clears it when it settles, so the steer path asks
 * what *this* session is actually running.
 */
const externalLaneBySession = new Map<string, string>()

/** Record (or clear, with `null`) the external agent driving this session. */
export function setSessionExternalLane(sessionId: string, externalAgentId: string | null): void {
  if (externalAgentId) externalLaneBySession.set(sessionId, externalAgentId)
  else externalLaneBySession.delete(sessionId)
}

/** The external agent driving this session's live turn, if any. */
export function sessionExternalLane(sessionId: string): string | null {
  return externalLaneBySession.get(sessionId) ?? null
}

/**
 * Show the optimistic follow-up bubble and write it to Dexie in one step.
 *
 * The write is the point. `replaceSessionMessages` is store-only, and a steer
 * that never leaves `queued` never reaches `patchSteerMessages` either — so a
 * follow-up typed mid-turn and killed by a restart vanished outright, which is
 * precisely the case the feature promises to keep and mark "Not delivered".
 * Best-effort, like every other steer persist: the store stays correct for this
 * session either way.
 */
export function appendSteerMessage(sessionId: string, message: UIMessage): void {
  const store = useChatStore.getState()
  const messages = store.sessions[sessionId]?.messages ?? []
  const next = [...messages, onShownVersion(sessionId, messages, message)]
  store.replaceSessionMessages(sessionId, next)
  void persistMessages(sessionId, next).catch((err) =>
    console.error("steer message persist failed", err)
  )
}

/** `message` as the next one of the version of the thread on screen. */
function onShownVersion(
  sessionId: string,
  before: readonly UIMessage[],
  message: UIMessage
): UIMessage {
  const picks = useChatStore.getState().sessions[sessionId]?.activeBranchByGroup ?? {}
  const owner = continuationOwnerOf(visibleThread(before, picks))
  const { branchOwnerId: previous, ...metadata } = branchMeta(message)
  if (previous === owner) return message
  return {
    ...message,
    metadata: { ...metadata, ...(owner !== undefined ? { branchOwnerId: owner } : {}) },
  } as UIMessage
}

/**
 * A follow-up sent as a steer could not join the running turn and waits as the
 * next one instead: record why on its bubble, which says so (audit F05).
 */
export function markSteerFallback(
  sessionId: string,
  entryId: string,
  fallback: SteerFallbackReason
): void {
  patchSteerMessages(sessionId, (meta) => meta.entryId === entryId, { fallback })
}

/** Move one steer message to a new delivery state (by its queue entry id). */
export function setSteerMessageState(
  sessionId: string,
  entryId: string,
  state: SteerState,
  reason?: string
): void {
  patchSteerMessages(sessionId, (meta) => meta.entryId === entryId, { state, reason })
}

/**
 * A run's engine took this follow-up for a later boundary, not a live turn
 * (`steerRun` answered `queued` with durable receipts): the bubble stays
 * `queued`, carries the receipts, and is settled when its turn ends. No copy
 * goes into the session queue — the run already holds one, and a replay
 * would hand it the same message twice.
 */
export function holdSteerMessage(
  sessionId: string,
  entryId: string,
  receiptIds: readonly string[]
): void {
  patchSteerMessages(sessionId, (meta) => meta.entryId === entryId, {
    state: "queued",
    heldReceiptIds: receiptIds,
  })
}

/**
 * Record on a person's follow-up bubble what the live lane did with it.
 * Returns whether the input was taken: delivered into a running turn
 * (`accepted`), or held by a run for its next boundary (`queued` with the
 * run's receipts, settled when the turn ends). Anything else was not taken,
 * and the caller keeps it in the session queue.
 */
export function recordSteerOutcome(
  sessionId: string,
  entryId: string,
  outcome: SteerOutcome,
  webSearchContext?: SendOptions["webSearchContext"]
): boolean {
  if (outcome.status === "delivered") {
    mergeSteerWebSearchIntoLastSend(sessionId, webSearchContext)
    setSteerMessageState(sessionId, entryId, "accepted")
    return true
  }
  if (outcome.status === "queued" && isSteerTaken(outcome)) {
    mergeSteerWebSearchIntoLastSend(sessionId, webSearchContext)
    holdSteerMessage(sessionId, entryId, outcome.receiptIds)
    return true
  }
  return false
}

/**
 * The turn a held follow-up waited for is over: ask the run what became of
 * it. Applied when a turn took it; failed (with Put back) when none did — the
 * run withdraws its receipts first, so a later dispatch cannot apply what the
 * bubble calls failed. Left as it is when no settler can answer here.
 */
export async function settleHeldSteers(sessionId: string): Promise<void> {
  const held = (useChatStore.getState().sessions[sessionId]?.messages ?? []).flatMap((message) => {
    const meta = steerMetaOf(message.metadata)
    return meta && meta.state === "queued" && isHeldSteer(meta) ? [meta] : []
  })
  for (const meta of held) {
    const settlement = await settleHeldSteer(meta.heldReceiptIds ?? [])
    if (settlement === "unknown") continue
    patchSteerMessages(sessionId, (candidate) => candidate.entryId === meta.entryId, {
      state: settlement === "applied" ? "applied" : "failed",
    })
  }
}

/**
 * A turn settled: everything the sidecar had *accepted* into that turn's live
 * input is now genuinely part of the conversation. Promotes only `accepted` —
 * a message still `queued` was never handed over and must keep waiting. A
 * follow-up a run held for this turn is settled with that run.
 */
export function promoteAcceptedSteers(sessionId: string): void {
  patchSteerMessages(sessionId, (meta) => meta.state === "accepted", { state: "applied" })
  void settleHeldSteers(sessionId)
}

/**
 * The run ended without draining and no settle is coming (errored / interrupted
 * / the app restarted). Anything still pending will never arrive on its own, so
 * mark it `failed` — the bubble then offers retry / discard. A follow-up a run
 * held may already have reached a teammate, so it is settled with the run
 * instead of failed blind.
 */
export function markPendingSteersFailed(sessionId: string, reason?: string): void {
  // The run is gone, and with it any live lane it held.
  setSessionExternalLane(sessionId, null)
  patchSteerMessages(
    sessionId,
    (meta) => (meta.state === "queued" && !isHeldSteer(meta)) || meta.state === "accepted",
    {
      state: "failed",
      ...(reason ? { reason } : {}),
    }
  )
  void settleHeldSteers(sessionId)
}

/** Replace the first text part of a message, leaving every other part alone. */
function withText(message: UIMessage, text: string): UIMessage {
  let replaced = false
  const parts = message.parts.map((part) => {
    if (replaced || part.type !== "text") return part
    replaced = true
    return { ...part, text }
  })
  return { ...message, parts: replaced ? parts : [...parts, { type: "text", text }] } as UIMessage
}

/**
 * Rewrite a still-undelivered steer. The queue entry is what will actually be
 * sent and the bubble is what the user reads, so both move together or the
 * transcript starts lying about what was requested.
 */
export function editPendingSteer(sessionId: string, entryId: string, text: string): boolean {
  const store = useChatStore.getState()
  // An editor opened while the entry was queued can commit after a drain has
  // already sent it. Rewriting the bubble then would show words the model was
  // never given, so a stale edit changes nothing.
  if (!pendingSteerEntry(sessionId, entryId)) return false
  const messages = store.sessions[sessionId]?.messages
  // The edit draft is the typed text alone (the bubble strips the composer's
  // context envelope), so the envelope is put back in front of the edit here.
  // Replacing the whole first part with the draft silently dropped every
  // reference the follow-up was sent with — from the bubble AND from the replay.
  const original = messages?.find((message) => steerMetaOf(message.metadata)?.entryId === entryId)
  const preamble = original ? promptPreambleOfParts(original.parts) : null
  const full = preamble ? `${preamble}\n\n${text}` : text
  store.updateSteerEntry(sessionId, entryId, full)
  if (!messages) return true
  const next = messages.map((message) =>
    steerMetaOf(message.metadata)?.entryId === entryId ? withText(message, full) : message
  )
  store.replaceSessionMessages(sessionId, next)
  void persistMessages(sessionId, next).catch((err) =>
    console.error("steer edit persist failed", err)
  )
  return true
}

function pendingSteerEntry(sessionId: string, entryId: string): SteerEntry | undefined {
  return useChatStore
    .getState()
    .sessions[sessionId]?.steerQueue.find((entry) => entry.id === entryId)
}

export type PendingSteerEditOutcome = "edited" | "discarded" | "stale"

/**
 * Commit an inline edit of a queued follow-up — the one entry point both the
 * bubble and the Run Panel editors share.
 *
 * Clearing the words drops the follow-up only when nothing else is left of it.
 * An entry carrying a screenshot or a file is still a message without its
 * caption, the same way the composer sends one; discarding it took the files
 * with it. An entry a drain already took is left alone (`stale`).
 */
export function commitPendingSteerEdit(
  sessionId: string,
  entryId: string,
  text: string
): PendingSteerEditOutcome {
  const entry = pendingSteerEntry(sessionId, entryId)
  if (!entry) return "stale"
  const next = text.trim()
  if (!next && !entry.blocks?.length && !entry.attachmentManifest?.length) {
    discardPendingSteer(sessionId, entryId)
    return "discarded"
  }
  return editPendingSteer(sessionId, entryId, next) ? "edited" : "stale"
}

/**
 * Drop a still-undelivered steer entirely — queue entry and bubble. Used by the
 * bubble's remove control and by discarding a run's stuck queue.
 */
export function discardPendingSteer(sessionId: string, entryId: string): void {
  const store = useChatStore.getState()
  store.removeSteerEntry(sessionId, entryId)
  const messages = store.sessions[sessionId]?.messages
  if (!messages) return
  const next = messages.filter((message) => steerMetaOf(message.metadata)?.entryId !== entryId)
  if (next.length === messages.length) return
  store.replaceSessionMessages(sessionId, next)
  void persistMessages(sessionId, next, {
    deleteIds: messages
      .filter((message) => steerMetaOf(message.metadata)?.entryId === entryId)
      .map((message) => message.id),
  }).catch((err) => console.error("steer discard persist failed", err))
}

/** The composer-restore payload of one queued follow-up, from whatever survives of it. */
async function restorePayloadOf(
  sessionId: string,
  entryId: string,
  bubble: UIMessage | undefined,
  entry: SteerEntry | undefined
): Promise<ComposerRestorePayload | null> {
  if (bubble) return composerRestoreFromMessage(sessionId, bubble, { replyTo: entry?.replyTo })
  if (!entry) return null
  // No bubble (it was never appended, or the transcript was rewritten under
  // it): the in-memory entry still holds the words and the originals.
  const files = (entry.attachmentManifest ?? []).flatMap((item) =>
    item.original
      ? [new File([item.original], item.filename, { type: item.mediaType || item.original.type })]
      : []
  )
  const missing = (entry.attachmentManifest ?? [])
    .filter((item) => !item.original)
    .map((item) => item.filename)
  // The envelope goes back with the words, owning the citations whose
  // material it holds; dropped, those citations went out without it.
  const { preamble, body } = splitPromptPreamble(entry.text)
  return {
    text: stripSteerPrefix(body).trim(),
    files,
    ...carryEnvelope({
      preamble,
      summary: entry.promptPreamble,
      desktopElements: [],
      citations: entry.citations ?? [],
    }),
    ...(entry.replyTo ? { replyTo: entry.replyTo } : {}),
    missing,
  }
}

export interface SteerPutBack {
  /** How many follow-ups went back. */
  count: number
  /**
   * Undo it: take the follow-ups out of the composer and queue them again, each
   * as it was, in the same order. The caller starts the first one. Resolves
   * false, with nothing changed, once the person edited or sent what came back.
   * Absent when they could not be queued as they were (a follow-up from before
   * a reload has no entry left).
   */
  requeue?: () => Promise<boolean>
}

/**
 * Put undelivered follow-ups back into this conversation's composer — the
 * words, the screenshots and files, the citations, the reply target and the
 * context envelope — and drop their bubbles, in one transcript write.
 *
 * `entries` are the queue entries being returned (already removed from the
 * queue by a Stop, or still in it); their order is the send order. Bubbles of
 * ids without an entry — a follow-up from before a reload — are restored from
 * the bubble alone.
 *
 * When no composer is mounted for the conversation nothing is discarded: the
 * bubbles stay, read "Not delivered", and keep their own Put back.
 */
export async function putBackPendingSteers(
  sessionId: string,
  entryIds: readonly string[],
  entries: readonly SteerEntry[] = []
): Promise<SteerPutBack> {
  if (entryIds.length === 0) return { count: 0 }
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const bubbles = new Map<string, UIMessage>()
  for (const message of useChatStore.getState().sessions[sessionId]?.messages ?? []) {
    const id = steerMetaOf(message.metadata)?.entryId
    if (id) bubbles.set(id, message)
  }
  const payloads: ComposerRestorePayload[] = []
  const restored: string[] = []
  for (const entryId of entryIds) {
    const payload = await restorePayloadOf(
      sessionId,
      entryId,
      bubbles.get(entryId),
      byId.get(entryId)
    )
    if (!payload) continue
    payloads.push(payload)
    restored.push(entryId)
  }
  if (restored.length === 0) return { count: 0 }
  const merged = mergeComposerRestores(payloads)
  const composer: { takeBack?: () => Promise<boolean> } = {}
  if (!isEmptyComposerRestore(merged)) {
    const claimed = dispatchComposerAppend({
      sessionId,
      text: merged.text,
      files: merged.files,
      citations: merged.citations,
      ...(merged.replyTo ? { replyTo: merged.replyTo } : {}),
      carried: merged.carried,
      missing: merged.missing,
      onTakeBack: (takeBack) => {
        composer.takeBack = takeBack
      },
    })
    if (!claimed) {
      // Nobody to hand them to: keep them where the user can still find them.
      for (const entryId of restored) {
        if (byId.has(entryId)) setSteerMessageState(sessionId, entryId, "failed")
      }
      return { count: 0 }
    }
  }
  reportQueueSettled(
    "put_back",
    merged.citations.length +
      merged.carried.reduce((count, carried) => count + (carried.citations?.length ?? 0), 0)
  )
  const drop = new Set(restored)
  const store = useChatStore.getState()
  for (const entryId of restored) store.removeSteerEntry(sessionId, entryId)
  const messages = store.sessions[sessionId]?.messages
  if (messages) {
    const next = messages.filter(
      (message) => !drop.has(steerMetaOf(message.metadata)?.entryId ?? "")
    )
    if (next.length !== messages.length) {
      store.replaceSessionMessages(sessionId, next)
      void persistMessages(sessionId, next, {
        deleteIds: messages
          .filter((message) => drop.has(steerMetaOf(message.metadata)?.entryId ?? ""))
          .map((message) => message.id),
      }).catch((err) => console.error("steer put-back persist failed", err))
    }
  }
  const count = restored.length
  const queued = restored.flatMap((entryId) => {
    const entry = byId.get(entryId)
    const bubble = bubbles.get(entryId)
    return entry && bubble ? [{ entry, bubble }] : []
  })
  const { takeBack } = composer
  if (!takeBack || queued.length < count) return { count }
  return {
    count,
    requeue: async () => {
      if (!(await takeBack())) return false
      requeueSteers(sessionId, queued)
      return true
    },
  }
}

/**
 * Queue follow-ups a Stop put back once more, bubbles and entries, in order.
 * The bubbles get fresh ids: the rows they had were deleted, and a deleted
 * row's id must not come back.
 */
function requeueSteers(
  sessionId: string,
  queued: readonly { entry: SteerEntry; bubble: UIMessage }[]
): void {
  const store = useChatStore.getState()
  const next = [
    ...(store.sessions[sessionId]?.messages ?? []),
    ...queued.map(({ entry, bubble }) => {
      const { reason: _reason, ...meta } = steerMetaOf(bubble.metadata) ?? { entryId: entry.id }
      return {
        ...bubble,
        id: crypto.randomUUID(),
        metadata: {
          ...((bubble.metadata as Record<string, unknown> | undefined) ?? {}),
          steer: { ...meta, state: "queued" },
        },
      } as UIMessage
    }),
  ]
  store.replaceSessionMessages(sessionId, next)
  for (const { entry } of queued) store.enqueueSteer(sessionId, entry)
  void persistMessages(sessionId, next).catch((err) =>
    console.error("steer requeue persist failed", err)
  )
}

function mergeSteerReferences(
  queue: readonly SteerEntry[],
  sessionId: string
): SteerDrainReferences | undefined {
  const localAuthorization = queue.every((entry) =>
    localPersonSteers.has(JSON.stringify([sessionId, entry.id]))
  )
    ? LOCAL_PERSON_RUN
    : undefined
  const queuedTimes = queue
    .map((entry) => entry.queuedAtPerfMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
  const submittedAt = queuedTimes.length > 0 ? Math.min(...queuedTimes) : undefined
  for (const entry of queue) localPersonSteers.delete(JSON.stringify([sessionId, entry.id]))
  const citations = mergeContextRefs(
    [],
    queue.flatMap((entry) => entry.citations ?? [])
  )
  const summaries = queue.flatMap((entry) => (entry.promptPreamble ? [entry.promptPreamble] : []))
  // Who a team room follow-up was addressed to. A person's entry drains as a
  // turn of its own, so this is that entry's pick.
  const targetMemberIds = [...new Set(queue.flatMap((entry) => entry.targetMemberIds ?? []))]
  const ephemeralSkillIds = queue[0]?.origin === "derived" ? undefined : queue[0]?.ephemeralSkillIds
  const attachmentManifest = queue.some((entry) => entry.attachmentManifest?.length)
    ? queue.flatMap((entry) => {
        const cloned = new Map<AttachmentManifestEntry, AttachmentManifestEntry>()
        return (entry.blocks ?? []).map((block, index): AttachmentManifestEntry => {
          const known = entry.attachmentManifest?.[index]
          if (known) {
            const cached = cloned.get(known)
            if (cached) return cached
            const { original: _original, ...metadata } = known
            cloned.set(known, metadata)
            return metadata
          }
          return {
            filename: "attachment",
            mediaType: block.type === "text" ? "text/plain" : block.source.media_type,
            kind: block.type === "image" ? "image" : "document",
          }
        })
      })
    : undefined
  if (
    !localAuthorization &&
    submittedAt === undefined &&
    citations.length === 0 &&
    summaries.length === 0 &&
    !attachmentManifest?.length &&
    targetMemberIds.length === 0 &&
    !ephemeralSkillIds?.length
  )
    return undefined
  const promptPreamble: PromptPreambleSummary | undefined = summaries.length
    ? {
        sections: [...new Set(summaries.flatMap((summary) => summary.sections))],
        references: summaries.flatMap((summary) => summary.references),
      }
    : undefined
  return {
    ...(localAuthorization ? { localAuthorization } : {}),
    ...(submittedAt !== undefined ? { submittedAt } : {}),
    ...(attachmentManifest?.length ? { attachmentManifest } : {}),
    ...(citations.length ? { citations } : {}),
    ...(promptPreamble ? { promptPreamble } : {}),
    ...(targetMemberIds.length ? { targetMemberIds } : {}),
    ...(ephemeralSkillIds?.length ? { ephemeralSkillIds } : {}),
  }
}

/**
 * Move a queued follow-up's bubble to the end of the transcript, as the turn
 * it starts now. It was shown where it was typed — in the middle of the turn
 * running then, ahead of other follow-ups still waiting — but its reply comes
 * after everything, and the replay answers the LAST user message (`steerDrain`
 * reuses it as the turn's anchor). It gets a fresh id so its stored position
 * follows too: a row's `createdAt` is fixed by its id. It continues the version
 * of the thread on screen now, which may not be the one it was typed under.
 */
function moveSteerBubbleToTail(sessionId: string, entryId: string): void {
  const store = useChatStore.getState()
  const messages = store.sessions[sessionId]?.messages
  if (!messages) return
  const at = messages.findIndex((message) => steerMetaOf(message.metadata)?.entryId === entryId)
  if (at < 0) return
  const original = messages[at]!
  const before = [...messages.slice(0, at), ...messages.slice(at + 1)]
  const placed = onShownVersion(sessionId, before, original)
  const last = at === messages.length - 1
  if (last && placed === original) return
  const next = [...before, last ? placed : { ...placed, id: crypto.randomUUID() }]
  store.replaceSessionMessages(sessionId, next)
  void persistMessages(sessionId, next, last ? {} : { deleteIds: [original.id] }).catch((err) =>
    console.error("steer move persist failed", err)
  )
}

/**
 * Replay the next queued input as a fresh turn. No-op when the queue is
 * empty. Called only once the turn has settled (idle/error), so `send`'s
 * busy-gate sees a non-streaming session and won't re-enqueue it.
 *
 * A person's follow-up is never coalesced (ADR-0252 §5, audit F05): each
 * boundary takes ONE, which runs as its own turn with its own reply target,
 * and the next waits for the boundary after it. A message the person queued
 * goes out in their words; a steer the running turn could not take keeps its
 * framing (`buildQueuedTurnPayload`). Derived inputs, with no person waiting,
 * drain together as one brief. `replay` is the hook-specific re-send (direct
 * or team) bound to the session, and MUST pass `steerDrain` so it does not
 * append the user message a second time: each entry is already on screen
 * from its optimistic append.
 */
export function maybeDrainSteer(
  sessionId: string,
  replay: (
    content: SendContent,
    webSearchContext?: SendOptions["webSearchContext"],
    replyTo?: MessageReplyTo,
    references?: SteerDrainReferences,
    drainedEntryIds?: readonly string[]
  ) => void | Promise<boolean>,
  awaitAdmission = false
): boolean {
  steerArmed.delete(sessionId)
  // The turn is over, so its lane is too. The replay below re-enters `send`,
  // which records the new turn's lane for itself.
  setSessionExternalLane(sessionId, null)
  // A live-accepted steer rode along inside the turn that just ended.
  promoteAcceptedSteers(sessionId)
  // People first (ADR-0252 §5): a boundary takes every person's follow-up,
  // and the derived entries wait for the boundary after that turn. With no
  // person waiting it takes the derived ones, as one brief.
  const taken = takeBoundaryBatch(useChatStore.getState().sessions[sessionId]?.steerQueue ?? [])
  if (!taken) return false
  const queue = taken.batch
  for (const entry of queue) useChatStore.getState().removeSteerEntry(sessionId, entry.id)
  if (taken.origin === "person") moveSteerBubbleToTail(sessionId, queue[0]!.id)
  // The replay turn carries these entries to the model, so they are applied as
  // of now. Flip before dispatching: `replay` is synchronous into `send`, which
  // persists the transcript, and a later flip would race that write.
  const drained = new Set(queue.map((entry) => entry.id))
  if (!awaitAdmission) {
    patchSteerMessages(sessionId, (meta) => drained.has(meta.entryId), { state: "applied" })
  }
  // A person's entry is its own turn, so it answers its own reply target.
  const payload =
    taken.origin === "derived" ? derivedBriefPayload(queue) : buildQueuedTurnPayload(queue[0]!)
  const webSearchContext = mergeSteerWebSearchContexts(queue.map((entry) => entry.webSearchContext))
  const replyTo =
    taken.origin === "person" ? queue.find((entry) => entry.replyTo)?.replyTo : undefined
  const merged = mergeSteerReferences(queue, sessionId)
  // A derived brief is an automation's turn, never the person's instruction.
  const references: SteerDrainReferences | undefined =
    taken.origin === "derived" ? { ...merged, automatedTurn: derivedBriefProducer(queue) } : merged
  // The drained entries' rows are on screen already and are this turn's
  // message: a room's member must not read them again in its record.
  const outcome = replay(payload, webSearchContext, replyTo, references, [...drained])
  const referenceCount = queue.reduce((count, entry) => count + (entry.citations?.length ?? 0), 0)
  if (awaitAdmission) {
    const settle = (accepted: boolean) => {
      reportQueueSettled(accepted ? "delivered" : "failed", referenceCount)
      patchSteerMessages(sessionId, (meta) => drained.has(meta.entryId), {
        state: accepted ? "applied" : "failed",
      })
    }
    void Promise.resolve(outcome).then(
      (accepted) => settle(accepted === true),
      () => settle(false)
    )
    return true
  }
  // Flipped early above, but the queue is already gone: a replay the send path
  // refuses (a budget, a cap, a missing provider) would otherwise leave every
  // drained follow-up reading delivered with nothing left to deliver it. A
  // refusal turns them back into failed bubbles, which keep their Put back.
  if (outcome === undefined) {
    reportQueueSettled("delivered", referenceCount)
    return true
  }
  void Promise.resolve(outcome).then(
    (accepted) => {
      reportQueueSettled(accepted === false ? "failed" : "delivered", referenceCount)
      if (accepted === false) markDrainedFailed(sessionId, drained)
    },
    () => {
      reportQueueSettled("failed", referenceCount)
      markDrainedFailed(sessionId, drained)
    }
  )
  return true
}

/**
 * Report how a queued follow-up that carried references left the queue: the
 * part of "were they delivered" the send-time event cannot see, since a queued
 * turn reaches the model (or does not) later. Counts only. Loaded on demand:
 * the headless Node backend runs this module too.
 */
function reportQueueSettled(
  outcome: "delivered" | "put_back" | "failed",
  referenceCount: number
): void {
  if (referenceCount === 0) return
  void import("@/lib/telemetry/events/track-event")
    .then(({ trackEvent }) =>
      trackEvent("chat.reference.queue_settled", { outcome, referenceCount })
    )
    .catch(() => undefined)
}

/** The replay payload of a derived batch: one brief, attachments ahead of it. */
function derivedBriefPayload(entries: readonly SteerEntry[]): SendContent {
  const brief = frameDerivedBrief(
    entries.map((entry) => ({
      ...(entry.derivedSource ? { source: entry.derivedSource } : {}),
      text: entry.text,
    }))
  )
  const blocks = entries.flatMap((entry) => entry.blocks ?? [])
  return blocks.length === 0 ? brief : [...blocks, { type: "text", text: brief }]
}

/**
 * Hold a derived input for this session's next turn boundary (ADR-0252 §5).
 *
 * Shown at once as an automated row in the transcript, the same way a queued
 * follow-up is, so the person sees what is waiting; stamped with its producer
 * so it is never read as the person's instruction (ADR-0239). A newer input
 * with the same `dedupeKey` replaces the older one, bubble and entry. Returns
 * the entry id.
 */
export function queueDerivedSteer(
  sessionId: string,
  input: {
    text: string
    source: DerivedSteerSource
    producer: AutomatedTurnProducer
    dedupeKey?: string
  }
): string {
  const store = useChatStore.getState()
  if (input.dedupeKey) {
    const superseded = (store.sessions[sessionId]?.steerQueue ?? []).filter(
      (entry) => entry.origin === "derived" && entry.dedupeKey === input.dedupeKey
    )
    for (const entry of superseded) discardPendingSteer(sessionId, entry.id)
  }
  const entryId = crypto.randomUUID()
  const steer: SteerMessageMeta = { entryId, state: "queued" }
  appendSteerMessage(sessionId, {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text: input.text }],
    metadata: { steer, ...automatedTurnMetadata(input.producer) },
  } as UIMessage)
  useChatStore.getState().enqueueSteer(sessionId, {
    id: entryId,
    text: input.text,
    origin: "derived",
    derivedSource: input.source,
    automatedTurn: input.producer,
    ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
  })
  return entryId
}

function markDrainedFailed(sessionId: string, drained: ReadonlySet<string>): void {
  patchSteerMessages(sessionId, (meta) => drained.has(meta.entryId), { state: "failed" })
}

/**
 * Register this renderer's chat lane with the one steer entry (ADR-0252 §5):
 * it says whether a turn runs in a conversation this renderer drives, and it
 * holds derived inputs in the conversation's queue for the turn boundary,
 * where the settle drains them as one brief after any person's follow-up. A
 * conversation this renderer does not have open is unknown to it.
 */
export function installChatSessionSteerLane(): () => void {
  return registerSessionSteerLane({
    busy: (sessionId) => {
      if (!isSessionOpen(sessionId)) return undefined
      const status = sessionStatusOf(sessionId)
      return status === "streaming" || status === "awaiting_approval"
    },
    queueDerived: (sessionId, input) => queueDerivedSteer(sessionId, input),
  })
}
