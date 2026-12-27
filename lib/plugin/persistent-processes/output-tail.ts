/**
 * Follows the end of a process's output. The whole log can be many megabytes,
 * so a view starts near the end and drops what has scrolled far away.
 */

import type { PersistentProcessOutput } from "@cognia/plugin-contract/types/plugin/index"

import { readPersistentProcessOutput } from "./client"

/** Bytes that a view shows when it opens. */
const TAIL_BYTES = 32 * 1024
/** Characters that a view keeps. */
const KEPT_CHARS = 64 * 1024

export interface OutputTail {
  text: string
  /** Older output exists or existed that the text does not show. */
  cut: boolean
  nextOffset: number
}

type Read = (
  instanceId: string,
  options: { fromOffset?: number; maxBytes?: number }
) => Promise<PersistentProcessOutput>

/** From the first whole line on, unless there is only one. */
function fromNextLine(text: string): string {
  const end = text.indexOf("\n")
  return end >= 0 && end < text.length - 1 ? text.slice(end + 1) : text
}

/** Read what was written since `tail`, or the end of the output without one. */
export async function readOutputTail(
  instanceId: string,
  tail: OutputTail | undefined,
  read: Read = readPersistentProcessOutput
): Promise<OutputTail> {
  let next = tail
  if (!next) {
    // An offset behind the end is answered with the end.
    const { nextOffset: end } = await read(instanceId, {
      fromOffset: Number.MAX_SAFE_INTEGER,
      maxBytes: 1,
    })
    next = { text: "", cut: end > TAIL_BYTES, nextOffset: Math.max(0, end - TAIL_BYTES) }
  }
  let { text, cut, nextOffset } = next
  const opening = !tail && cut
  let hasMore = true
  while (hasMore) {
    const page = await read(instanceId, { fromOffset: nextOffset })
    // The output between the two was cut off before it could be read.
    if (page.fromOffset > nextOffset) cut = true
    text += page.text
    hasMore = page.hasMore && page.nextOffset > nextOffset
    nextOffset = page.nextOffset
    if (text.length > KEPT_CHARS) {
      text = fromNextLine(text.slice(-KEPT_CHARS))
      cut = true
    }
  }
  if (opening) text = fromNextLine(text)
  if (tail && text === tail.text && cut === tail.cut && nextOffset === tail.nextOffset) return tail
  return { text, cut, nextOffset }
}
