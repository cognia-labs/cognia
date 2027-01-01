/**
 * What a transcript list derives from its rows, kept apart from the text a
 * reply is streaming.
 *
 * The chat store hands the list a new array for every streamed frame, in which
 * one object changed: the reply being written. A memo keyed on that array
 * therefore re-reads the whole conversation per token. The tracker compares the
 * two arrays by identity, reads only the rows that were replaced, and keeps
 * `ids` and `structure` as they were unless one of those rows changed something
 * a derivation reads. Everything that is not "draw this reply's content" hangs
 * off those two.
 */

import type { UIMessage } from "ai"

import { assistantAgentKey } from "@/lib/chat/transcript-agents"

const NOTHING_HIDDEN: ReadonlySet<number> = new Set()

export interface TranscriptShape {
  /** The rows to draw, with their current content. New on every frame. */
  messages: UIMessage[]
  /** Row ids in order. The same array until a row is added, removed, moved or replaced. */
  ids: readonly string[]
  /**
   * The rows as of the last change to who wrote what: ids, roles, metadata, and
   * the text of user rows. The same array while replies only grow, so an
   * assistant row's `parts` here can be older than what is drawn. Never draw
   * from it.
   */
  structure: UIMessage[]
}

export interface TranscriptTracker {
  (input: UIMessage[]): TranscriptShape
}

function metadataOf(message: UIMessage): Record<string, unknown> | undefined {
  return (message as { metadata?: Record<string, unknown> }).metadata
}

function sameShallow(
  left: Record<string, unknown> | undefined,
  right: Record<string, unknown> | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.is(left[key], right[key]))
  )
}

/** Whether a replaced row still says the same thing to every derivation off `structure`. */
function sameStructure(left: UIMessage, right: UIMessage): boolean {
  if (left.id !== right.id || left.role !== right.role) return false
  const before = metadataOf(left)
  const after = metadataOf(right)
  // A person's row is read whole: its text labels the timeline, its metadata
  // carries refusals, labels and authorship.
  if (left.role !== "assistant") return left.parts === right.parts && sameShallow(before, after)
  // A reply rewrites its metadata while it streams (usage, block state), so
  // only the fields a derivation reads count.
  return (
    before?.createdAt === after?.createdAt &&
    before?.branchGroupId === after?.branchGroupId &&
    assistantAgentKey(left) === assistantAgentKey(right)
  )
}

function withoutHidden(messages: UIMessage[], hidden: ReadonlySet<number>): UIMessage[] {
  return hidden.size === 0 ? messages : messages.filter((_, index) => !hidden.has(index))
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

/**
 * A tracker for one list. It is a cache, not state: the answer for an array
 * holds whatever it was asked before, and only the identity of `ids` and
 * `structure` depends on the previous call.
 *
 * `hiddenRows` names the rows the list does not draw, by index. It reads the
 * structure, so it is asked again only when that changes.
 */
export function createTranscriptTracker(
  hiddenRows: (rows: UIMessage[]) => ReadonlySet<number> = () => NOTHING_HIDDEN
): TranscriptTracker {
  let last: { input: UIMessage[]; hidden: ReadonlySet<number>; shape: TranscriptShape } | null =
    null

  return (input) => {
    if (last?.input === input) return last.shape
    const previous = last
    let stable = previous !== null && previous.input.length === input.length
    for (let index = 0; stable && index < input.length; index++) {
      const before = previous!.input[index]!
      const after = input[index]!
      stable = before === after || sameStructure(before, after)
    }
    const hidden = stable ? previous!.hidden : hiddenRows(input)
    const messages = withoutHidden(input, hidden)
    let { ids, structure } = previous?.shape ?? { ids: [], structure: [] }
    if (!stable) {
      structure = messages
      const next = messages.map((message) => message.id)
      if (!previous || !sameIds(ids, next)) ids = next
    }
    last = { input, hidden, shape: { messages, ids, structure } }
    return last.shape
  }
}
