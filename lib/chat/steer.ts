/**
 * Steer-queue helpers.
 *
 * A "steer" is a follow-up the user typed *while a turn was still running*.
 * The pinned Anthropic sidecar supports acknowledged streaming-input steer.
 * This module handles the REQUIRED fallback: providers/phases that cannot
 * acknowledge live acceptance preserve the message and replay it as a fresh
 * turn once the running turn settles, framed as a course correction. This
 * mirrors the CLI's `frameSteer` (`cli/src/tui/runtime/driven-turns.ts`).
 */

import type { SendContent, SendContentBlock } from "@cognia/agent-config-types"

/** A queued steer's payload shape — framing text plus any non-text content
 * blocks (attachments) that must survive the replay. Structurally matches the
 * store's `SteerEntry` without importing it (keeps lib free of a store dep). */
export interface SteerPayload {
  text: string
  blocks?: SendContentBlock[]
  /** What the person asked for when they sent it; absent reads as `steer`. */
  intent?: FollowUpIntent
}

/**
 * What a person asked a message sent during a running turn to do.
 *
 *  • `steer` — join the running turn (a live input, where the runtime takes one).
 *  • `queue` — wait and run as its own next turn, with its own reply.
 */
export type FollowUpIntent = "steer" | "queue"

/**
 * Why a follow-up sent as a steer could not join the running turn and was
 * queued as its own next turn instead. Shown on its bubble.
 *
 *  • `runtime`     — the runtime running this turn takes no live input, or refused it.
 *  • `attachments` — the runtime takes live text only, and this follow-up carries files.
 *  • `notStarted`  — the turn was still waiting to start; there was no input to join.
 *  • `fusion`      — a Cascade or Panel run, which takes no steer (ADR-0188 D19).
 */
export type SteerFallbackReason = "runtime" | "attachments" | "notStarted" | "fusion"

/** Prefix that marks a replayed message as a course-correction to the model. */
export const STEER_PREFIX = "By the way (steering): "

/**
 * The IM steer prefixes: a typed reply that starts with one of these carries a
 * correction for the run its card controls (`steer:` / `调整：`). The
 * half-width colon too, because IM keyboards produce both and people type
 * both. Every steer text rule lives in this module (ADR-0252 §5).
 */
export const IM_STEER_PREFIX_EN = "steer:"
export const IM_STEER_PREFIX_ZH = "调整："
export const IM_STEER_PREFIX_ZH_ASCII = "调整:"

/** Wrap one steer message so the model reads it as a course-correction. */
export function frameSteer(text: string): string {
  return STEER_PREFIX + text.trim()
}

/**
 * Drop the model-facing framing from a steer payload for display. The prefix
 * exists so the *model* reads a follow-up as a course-correction; showing it
 * back to the user means their own transcript reads "By the way (steering):
 * …" in English regardless of locale. Rendering goes through here; the model
 * still receives the framed text.
 */
export function stripSteerPrefix(text: string): string {
  return text.startsWith(STEER_PREFIX) ? text.slice(STEER_PREFIX.length) : text
}

/**
 * Delivery state of a steer, as shown on its transcript bubble.
 *
 *  • `queued`   — held renderer-side; the model has not seen it. Either the
 *                 provider has no live-input lane, or this session's query had
 *                 already closed its input (see `scheduleSteerInputClose`).
 *  • `accepted` — the sidecar took it into the live streaming input. NOT the
 *                 same as "the model acted on it": the Agent SDK applies the
 *                 message at its next supported boundary and cannot mutate an
 *                 HTTP request already in flight (see `ipc.steerSession`).
 *  • `applied`  — the turn carrying it has settled, so it is now part of the
 *                 conversation the model reasons over.
 *  • `failed`   — never delivered and never will be by itself (the run ended
 *                 without draining, or the app restarted). Offers retry/discard.
 */
export type SteerState = "queued" | "accepted" | "applied" | "failed"

/**
 * `metadata.steer` on a user message that entered as a steer. Persisted with
 * the message, so a restart can tell a delivered follow-up from one that was
 * optimistically shown and never reached the model.
 */
export interface SteerMessageMeta {
  /** Matches the `SteerEntry.id` in the store's queue while still pending. */
  entryId: string
  state: SteerState
  /** Why delivery failed / fell back — surfaced in the bubble's tooltip. */
  reason?: string
  /**
   * The durable receipts a run holds this input as, when the run's engine
   * took it for a later boundary instead of a live turn (a Squad whose
   * teammates were between dispatches). The bubble then stays `queued`
   * outside the session queue — it cannot be edited or dropped here — until
   * its turn ends and the receipts are settled.
   */
  heldReceiptIds?: readonly string[]
  /** What the person asked for (absent on bubbles written before the choice existed: `steer`). */
  intent?: FollowUpIntent
  /** Set when a steer could not join the running turn and was queued as the next one. */
  fallback?: SteerFallbackReason
}

/**
 * A follow-up on screen that no model has read: still waiting for its turn
 * (or held by a run for a later boundary), or refused. Its own turn is what
 * sends it, so a turn before that one must not carry it in its history —
 * a person who cancels it while it waits would otherwise have sent it anyway.
 */
export function isUndeliveredSteer(message: { role: string; metadata?: unknown }): boolean {
  if (message.role !== "user") return false
  const state = steerMetaOf(message.metadata)?.state
  return state === "queued" || state === "failed"
}

/** Whether a run, not this session's queue, holds the input (`heldReceiptIds`). */
export function isHeldSteer(meta: SteerMessageMeta): boolean {
  return (meta.heldReceiptIds?.length ?? 0) > 0
}

/**
 * The state a steer bubble should actually render, reconciling its persisted
 * `metadata.steer.state` against live session facts.
 *
 * This is a derivation rather than a load-time rewrite because the queue itself
 * is memory-only: after a restart every pending entry is gone, so a message
 * persisted as `queued` would otherwise sit on "waiting" forever with nothing
 * left to deliver it. Deriving keeps that self-correcting and keeps the reload
 * path free of a mutation pass.
 *
 *  • `applied` / `failed` are terminal and pass through.
 *  • `accepted` while idle means the turn it rode in has ended (including via a
 *    restart) — the sidecar had taken it, so the model saw it.
 *  • `queued` only survives while the session is still busy AND the entry is
 *    still in the live queue, or a run holds it (`heldReceiptIds`, settled
 *    when that turn ends); anything else means no settle is coming.
 */
export function resolveSteerDisplayState(
  meta: SteerMessageMeta,
  ctx: { sessionBusy: boolean; stillQueued: boolean }
): SteerState {
  if (meta.state === "applied" || meta.state === "failed") return meta.state
  if (meta.state === "accepted") return ctx.sessionBusy ? "accepted" : "applied"
  return ctx.sessionBusy && (ctx.stillQueued || isHeldSteer(meta)) ? "queued" : "failed"
}

/** Read `metadata.steer` off a message's metadata bag, if it carries one. */
export function steerMetaOf(metadata: unknown): SteerMessageMeta | null {
  if (!metadata || typeof metadata !== "object") return null
  const steer = (metadata as { steer?: unknown }).steer
  if (!steer || typeof steer !== "object") return null
  const { entryId, state } = steer as Partial<SteerMessageMeta>
  if (typeof entryId !== "string" || typeof state !== "string") return null
  return steer as SteerMessageMeta
}

/**
 * Join queued steer entries (most-recent last) into one framed prompt. Blank
 * entries are dropped; an all-blank queue collapses to the bare prefix (callers
 * guard against draining an empty queue).
 *
 * @internal Test seam: exported for its unit tests, not for production callers.
 */
export function frameSteerQueue(entries: readonly string[]): string {
  const joined = entries
    .map((e) => e.trim())
    .filter((e) => e.length > 0)
    .join("\n\n")
  return frameSteer(joined)
}

/** Framing text of a send payload — the first text block (or the whole string). */
export function steerTextOf(content: SendContent, attachmentCount = 0): string {
  if (typeof content === "string") return content.trim()
  const block = content.find((b, index) => index >= attachmentCount && b.type === "text") as
    { text?: string } | undefined
  return (block?.text ?? "").trim()
}

/** Attachment blocks, including manifest-tagged extracted text, survive queue replay.
 * Other text belongs to the request; plain-string sends have no attachment blocks. */
export function steerBlocksOf(content: SendContent, attachmentCount = 0): SendContentBlock[] {
  if (typeof content === "string") return []
  return content.filter((b, index) => index < attachmentCount || b.type !== "text")
}

/**
 * Build the replay payload for a queued steer. Text from every entry is joined
 * into one framed steer; the non-text blocks of all entries (attachments) are
 * aggregated ahead of that text so the replayed turn keeps them. With no
 * attachments the payload stays a plain framed string (pre-attachment behavior).
 */
export function buildSteerPayload(entries: readonly SteerPayload[]): SendContent {
  const framed = frameSteerQueue(entries.map((e) => e.text))
  const allBlocks = entries.flatMap((e) => e.blocks ?? [])
  return allBlocks.length === 0 ? framed : [...allBlocks, { type: "text", text: framed }]
}

/**
 * The payload of one queued follow-up replayed as its own turn. A message the
 * person queued is an ordinary next message, so it goes out in their words; a
 * steer that could not join the turn it was written for keeps the framing
 * that tells the model it corrects the work just done.
 */
export function buildQueuedTurnPayload(entry: SteerPayload): SendContent {
  if (entry.intent !== "queue") return buildSteerPayload([entry])
  const text = entry.text.trim()
  const blocks = entry.blocks ?? []
  if (blocks.length === 0) return text
  return text ? [...blocks, { type: "text", text }] : [...blocks]
}

/**
 * Where the reply being written sits in a running conversation, or -1.
 *
 * Not simply the last row: a follow-up typed while the reply streams is shown
 * at once, below it, and so can a notice the run posts. Reading "the last row
 * is the assistant's" missed the reply as soon as one of those landed — it
 * became selectable half-written and lost its streaming state. So the walk
 * steps back over follow-up bubbles and over the rows `isAside` names (the
 * notices a list draws between messages), and the first assistant row it
 * reaches is the reply. Anything else — a message someone sent normally —
 * means the reply has not started yet.
 */
export function streamingReplyIndex<M extends { role: string; metadata?: unknown }>(
  messages: readonly M[],
  isAside: (message: M) => boolean = () => false
): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role === "assistant" && !isAside(message)) return index
    if (isAside(message)) continue
    if (message.role === "user" && steerMetaOf(message.metadata)) continue
    return -1
  }
  return -1
}
