/**
 * Find-in-conversation: every occurrence of a needle across the messages of one
 * conversation.
 *
 * Pure and DOM-free so it works identically on both message-list paths: the
 * virtualized one (where most rows have no DOM node to search) and the
 * document-flow one. An occurrence is named by its message and its offset in
 * that message's text, never by its position in a result list, so it stays the
 * same place while messages arrive, grow or leave around it.
 *
 * Text comes from `extractPlainText`, which is why a needle inside a code block
 * or an A2UI surface's plain-text mirror still matches: a `parts[].type ===
 * "text"` walk would silently miss both.
 */

import type { UIMessage } from "ai"
import { extractPlainText } from "@/lib/inbox/extract-plain-text"
import { stripPromptPreambleFromParts } from "@/lib/chat/prompt-preamble"

/** One occurrence: a stop of its own, several of which can be in one message. */
export interface MessageSearchHit {
  /** Message id: the `data-msg-id` anchor of the row it is in. */
  id: string
  /** Where the message was when the hit was found. Check the id before using it. */
  index: number
  /** Where the occurrence starts in {@link messageSearchText}. */
  offset: number
  /** Which occurrence within the message this is, from 0. */
  ordinal: number
  /** What was searched for, folded like the text it was found in. */
  needle: string
}

/** A message with at least one occurrence. */
interface MatchedMessage {
  id: string
  index: number
  offsets: readonly number[]
  /** Occurrences in the messages above it. */
  before: number
}

export interface MessageSearchResult {
  needle: string
  /** In conversation order. The same array until an occurrence comes, goes or moves. */
  matched: readonly MatchedMessage[]
  /** Occurrences in the whole conversation. */
  total: number
}

/**
 * Lower case that keeps every character where it is, so an offset into the
 * folded text is an offset into the text. A few letters grow when lower-cased
 * (`İ`); they stay as they are.
 */
export function foldCase(text: string): string {
  const lower = text.toLowerCase()
  if (lower.length === text.length) return lower
  let folded = ""
  for (const unit of text.split("")) {
    const small = unit.toLowerCase()
    folded += small.length === 1 ? small : unit
  }
  return folded
}

/**
 * Start offsets of every occurrence of `needle` in `haystack`, both already
 * lower-cased. Exported because the history-search snippet builder
 * (`lib/chat/search/snippet.ts`) needs the offsets, not just the count, and the
 * two must not disagree about overlapping matches.
 */
export function findOccurrences(haystack: string, needle: string): number[] {
  if (!needle) return []
  const at: number[] = []
  let from = 0
  for (;;) {
    const found = haystack.indexOf(needle, from)
    if (found === -1) return at
    at.push(found)
    // Advance by one, not by needle.length: overlapping matches ("aa" in
    // "aaa") are still two distinct places a reader would look.
    from = found + 1
  }
}

/**
 * Folded search text per message object. Messages are replaced, never edited in
 * place, so a streamed frame re-derives only the rows it changed.
 */
const searchTextCache = new WeakMap<UIMessage, string>()

/** What a message is searched in: its plain text, whitespace collapsed, case folded. */
export function messageSearchText(message: UIMessage): string {
  const cached = searchTextCache.get(message)
  if (cached !== undefined) return cached
  // Find-in-conversation matches what is shown in the bubble, which no longer
  // includes the composer's context envelope.
  const text = foldCase(extractPlainText(stripPromptPreambleFromParts(message.parts)))
  searchTextCache.set(message, text)
  return text
}

const NO_MATCHES: readonly MatchedMessage[] = []

/** The first matched message at or after `index`, as a position in `matched`. */
function matchedFrom(matched: readonly MatchedMessage[], index: number): number {
  let low = 0
  let high = matched.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (matched[middle]!.index < index) low = middle + 1
    else high = middle
  }
  return low
}

function sameMatches(left: readonly MatchedMessage[], right: readonly MatchedMessage[]): boolean {
  return (
    left.length === right.length &&
    left.every((row, at) => {
      const other = right[at]!
      return (
        row.id === other.id &&
        row.index === other.index &&
        row.offsets.length === other.offsets.length &&
        row.offsets.every((offset, n) => offset === other.offsets[n])
      )
    })
  )
}

/**
 * A search over one conversation. Searching again with the same query looks
 * only at the messages that were replaced or added since, so an open find bar
 * costs a streamed frame one message however long the history is.
 *
 * A blank query matches nothing, rather than everything, which would make "next
 * match" meaningless.
 */
export function createMessageSearch(): (
  messages: readonly UIMessage[],
  query: string
) => MessageSearchResult {
  let last: { messages: readonly UIMessage[]; result: MessageSearchResult } | null = null

  return (messages, query) => {
    const needle = foldCase(query.replace(/\s+/g, " ").trim())
    const known = last?.result.needle === needle ? last : null
    if (known?.messages === messages) return known.result
    if (!needle) {
      last = { messages, result: { needle, matched: NO_MATCHES, total: 0 } }
      return last.result
    }

    const previous = known?.messages ?? []
    const shorter = Math.min(previous.length, messages.length)
    let head = 0
    while (head < shorter && previous[head] === messages[head]) head++
    let tail = 0
    while (tail < shorter - head && previous.at(-1 - tail) === messages.at(-1 - tail)) tail++

    const changed: MatchedMessage[] = []
    for (let index = head; index < messages.length - tail; index++) {
      const offsets = findOccurrences(messageSearchText(messages[index]!), needle)
      if (offsets.length > 0) changed.push({ id: messages[index]!.id, index, offsets, before: 0 })
    }

    const before = known?.result.matched ?? NO_MATCHES
    const from = matchedFrom(before, head)
    const to = matchedFrom(before, previous.length - tail)
    const shift = messages.length - previous.length
    if (known && shift === 0 && sameMatches(before.slice(from, to), changed)) {
      last = { messages, result: known.result }
      return last.result
    }

    let total = 0
    const matched = [
      ...before.slice(0, from),
      ...changed,
      ...before.slice(to).map((row) => ({ ...row, index: row.index + shift })),
    ].map((row) => {
      const placed = { ...row, before: total }
      total += row.offsets.length
      return placed
    })
    last = { messages, result: { needle, matched, total } }
    return last.result
  }
}

function hitIn(result: MessageSearchResult, row: MatchedMessage, ordinal: number) {
  return {
    id: row.id,
    index: row.index,
    offset: row.offsets[ordinal]!,
    ordinal,
    needle: result.needle,
  }
}

/** The occurrence at `position`, counted from 0 over the whole conversation. */
export function hitAt(result: MessageSearchResult, position: number): MessageSearchHit | null {
  const row = result.matched.findLast((candidate) => candidate.before <= position)
  const ordinal = position - (row?.before ?? 0)
  return row && ordinal < row.offsets.length ? hitIn(result, row, ordinal) : null
}

/**
 * Where a reader standing on `hit` is in a newer result. The occurrence itself
 * while it is there; once it is gone, the nearest one, in the same message if
 * that still has any.
 */
export function locateHit(
  result: MessageSearchResult,
  hit: MessageSearchHit
): { hit: MessageSearchHit; position: number } | null {
  const at = (row: MatchedMessage, ordinal: number) => ({
    hit: hitIn(result, row, ordinal),
    position: row.before + ordinal,
  })
  const same = result.matched.find((row) => row.id === hit.id)
  if (same) {
    const distance = (offset: number) => Math.abs(offset - hit.offset)
    const nearest = same.offsets.reduce((best, offset) =>
      distance(offset) < distance(best) ? offset : best
    )
    return at(same, same.offsets.indexOf(nearest))
  }
  const below = result.matched[matchedFrom(result.matched, hit.index)]
  if (below) return at(below, 0)
  const above = result.matched.at(-1)
  return above ? at(above, above.offsets.length - 1) : null
}

/**
 * Step to the next/previous hit, wrapping at both ends. Unlike the timeline's
 * anchor stepping (which clamps), find-in-page conventionally cycles — you ask
 * for "next" until you've seen them all.
 */
export function stepHitIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return -1
  return (((current + delta) % total) + total) % total
}
