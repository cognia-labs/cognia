/**
 * Why the rows of a transcript are no longer the ones drawn before, and where
 * that leaves the reader.
 *
 * What the list does with the scroll position depends on the reason, and a
 * length or a last id does not carry it: switching a question to its other
 * version changes the newest question without anything being sent, and the
 * older half of a conversation arriving makes the list longer without a new
 * message in it. So the reason is worked out from the rows themselves.
 */

import type { UIMessage } from "ai"

import { isAutomatedTurnMetadata } from "@cognia/agent-config-types/automated-turn"
import { resolveMessageSpeaker, type SpeakerSource } from "@/lib/chat/speaker"

export type TranscriptChange =
  /** The person using this device asked something: take them to the answer. */
  | "own-send"
  /** Rows after the last one: a reply, a notice, or someone else's message. */
  | "append"
  /** Older history arrived above. */
  | "prepend"
  /** Another version of a question or a reply is shown in its place. */
  | "branch-switch"
  /** Rows went away. */
  | "remove"
  /** Anything else: compaction, a Host id taking over a local one. */
  | "replace"

type Metadata = Record<string, unknown> | undefined

const metadataOf = (message: UIMessage | undefined): Metadata =>
  (message as { metadata?: Metadata } | undefined)?.metadata

/**
 * Whether the person using this device wrote this row. `ownAuthorId` is who
 * they are in a shared room, where every member's rows are signed.
 */
export function isOwnMessage(message: UIMessage, ownAuthorId?: string | null): boolean {
  if (message.role !== "user") return false
  const metadata = metadataOf(message)
  if (isAutomatedTurnMetadata(metadata) || metadata?.sessionPeerMessage) return false
  const speaker = resolveMessageSpeaker(message as SpeakerSource)
  return speaker === null || (ownAuthorId != null && speaker.id === ownAuthorId)
}

export interface TranscriptChangeContext {
  ownAuthorId?: string | null
  /**
   * Whether the conversation already held this message before the change, shown
   * or not. It tells the other version of a question from a question just sent.
   */
  wasStored: (messageId: string) => boolean
}

/** The reason `next` is drawn instead of `previous`, or null when the rows are the same. */
export function transcriptChange(
  previous: readonly UIMessage[],
  next: readonly UIMessage[],
  { ownAuthorId, wasStored }: TranscriptChangeContext
): TranscriptChange | null {
  const shorter = Math.min(previous.length, next.length)
  let head = 0
  while (head < shorter && previous[head]!.id === next[head]!.id) head++
  if (head === previous.length && head === next.length) return null
  let tail = 0
  while (tail < shorter - head && previous.at(-1 - tail)!.id === next.at(-1 - tail)!.id) tail++

  const gone = previous.slice(head, previous.length - tail)
  const came = next.slice(head, next.length - tail)
  if (came.length === 0) return "remove"
  if (gone.length === 0 && head === 0 && previous.length > 0) return "prepend"

  const question = came.findLast((message) => message.role === "user")
  // Nothing of the person's comes after it: a question further down is newer.
  const isNewest = !next.slice(next.length - tail).some((message) => message.role === "user")
  if (question && isNewest && isOwnMessage(question, ownAuthorId) && !wasStored(question.id)) {
    const renamed =
      gone.length === came.length &&
      metadataOf(question)?.branchGroupId === undefined &&
      gone.some((message) => message.role === "user" && sameText(message, question))
    if (!renamed) return "own-send"
  }
  if (gone.length === 0) return tail === 0 ? "append" : "replace"
  const group = metadataOf(came[0])?.branchGroupId
  return group !== undefined && metadataOf(gone[0])?.branchGroupId === group
    ? "branch-switch"
    : "replace"
}

function sameText(left: UIMessage, right: UIMessage): boolean {
  const text = (message: UIMessage) =>
    message.parts.map((part) => (part.type === "text" ? part.text : part.type)).join("\n")
  return text(left) === text(right)
}

/** A drawn row, measured from the top of the viewport. */
export interface PlacedRow {
  id: string
  top: number
  bottom: number
}

/** An edge of a row, and where in the viewport it has to stay. */
export interface ReadingAnchor {
  id: string
  edge: "top" | "bottom"
  at: number
}

/**
 * What to hold in place when a branch switch replaces rows on screen.
 * `visible` are the rows in the viewport before the switch, top first.
 *
 * A row that is still there and tops the viewport simply stays. Otherwise the
 * top row was replaced, and the row now in its slot takes its place: by its
 * start while that was on screen, by the rows that did survive below it, and
 * otherwise by its end, which is where the version arrows are.
 */
export function anchorAfterSwitch(
  visible: readonly PlacedRow[],
  previousIds: readonly string[],
  nextIds: readonly string[],
  viewportHeight: number
): ReadingAnchor | null {
  const first = visible[0]
  if (!first) return null
  const kept = new Set(nextIds)
  const survivor = visible.find((row) => kept.has(row.id))
  const slot = nextIds[previousIds.indexOf(first.id)]
  if (survivor !== first && slot !== undefined && first.top >= 0) {
    return { id: slot, edge: "top", at: first.top }
  }
  if (survivor) return { id: survivor.id, edge: "top", at: survivor.top }
  if (slot === undefined) return null
  return first.bottom <= viewportHeight
    ? { id: slot, edge: "bottom", at: first.bottom }
    : { id: slot, edge: "top", at: first.top }
}
