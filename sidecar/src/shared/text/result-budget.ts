// The size limit on what one tool result may put in front of the model.
//
// `maxToolResultTokens` is a hint in tokens, and every place that applies it
// counts four UTF-8 bytes as one: ToolSearch, the JSON result archive, and the
// two caps built on this module. Bytes rather than characters because that
// stays close for both scripts. English runs near four characters a token, and
// a Chinese character is three bytes, 0.75 tokens, against the 0.6 to 1.2 that
// current tokenizers charge; four characters a token let Chinese text through
// at two to four times its limit.
//
// A cap may run again on a result it already cut (every compaction does). So
// the lines it adds are recognized and left out of the count: the same limit
// again changes nothing, and a smaller one cuts the body further instead of
// stacking a second header on the first.

import { capStructuredToolText, leadingRecoverableRef, splitToolHeader } from "./recoverable-ref.ts"
import { headBytes } from "./truncate.ts"

const BYTES_PER_TOKEN = 4
const CUT_MARKER = "\n... (tool result truncated to fit the context window)"
/** A share of the budget smaller than this is not worth a block's own cut. */
const SMALLEST_SHARE = 256

/** The byte limit a `maxToolResultTokens` setting stands for, or null when it sets none. */
export function resultByteLimit(maxToolResultTokens: unknown): number | null {
  return typeof maxToolResultTokens === "number" &&
    Number.isFinite(maxToolResultTokens) &&
    maxToolResultTokens > 0
    ? Math.floor(maxToolResultTokens * BYTES_PER_TOKEN)
    : null
}

/** A result text as its recovery handle and its own content, without what an earlier cap added. */
function split(text: string): { ref: string | null; body: string; bytes: number } {
  const ref = leadingRecoverableRef(text)
  const { body: marked } = splitToolHeader(ref ? text.replace(ref, "").trimStart() : text)
  const body = marked.endsWith(CUT_MARKER) ? marked.slice(0, -CUT_MARKER.length) : marked
  return { ref, body, bytes: Buffer.byteLength(body) + (ref ? Buffer.byteLength(ref) : 0) }
}

/**
 * One result text cut to `maxBytes`, or the same string when it fits. A cut
 * text opens with its recovery handle, if it states one, then with `header`.
 */
export function capResultText(text: string, maxBytes: number, header = ""): string {
  const structured = capStructuredToolText(text, maxBytes)
  if (structured) {
    if (!structured.truncated) return text
    const { body } = splitToolHeader(structured.text)
    return header ? `${header}\n${body}` : body
  }
  const { ref, body, bytes } = split(text)
  if (bytes <= maxBytes) return text
  const room = Math.max(0, maxBytes - (ref ? Buffer.byteLength(ref) : 0))
  return [ref, header, headBytes(body, room) + CUT_MARKER].filter(Boolean).join("\n")
}

/**
 * How much of one budget each text may use. Short texts keep all they need and
 * the long ones share the rest. With too many for a useful share each, they
 * are served in order and null marks the ones left without.
 */
function shareBudget(sizes: readonly number[], total: number): (number | null)[] {
  const limits: (number | null)[] = sizes.map(() => null)
  const ascending = sizes.map((_, at) => at).sort((a, b) => sizes[a]! - sizes[b]! || a - b)
  let left = total
  for (const [done, at] of ascending.entries()) {
    const share = Math.floor(left / (sizes.length - done))
    if (sizes[at]! > share && share < SMALLEST_SHARE && sizes.length > 1) {
      left = total
      return sizes.map((size) => {
        if (size > 0 && left === 0) return null
        const limit = Math.min(size, left)
        left -= limit
        return limit
      })
    }
    limits[at] = Math.min(sizes[at]!, share)
    left -= limits[at]!
  }
  return limits
}

interface TextBlock {
  type?: unknown
  text?: unknown
}

/**
 * The text blocks of one result cut to a single `maxBytes` between them, or
 * the same array when they fit. Other blocks are never touched: a cut base64
 * image is no image.
 */
export function capResultBlocks(
  blocks: readonly (TextBlock | null | undefined)[],
  maxBytes: number,
  header = ""
): readonly (TextBlock | null | undefined)[] {
  const texts = blocks.map((block) =>
    block?.type === "text" && typeof block.text === "string" ? block.text : null
  )
  const sizes = texts.flatMap((text) => (text === null ? [] : [split(text).bytes]))
  if (sizes.reduce((sum, size) => sum + size, 0) <= maxBytes) return blocks
  const limits = shareBudget(sizes, maxBytes)
  let changed = false
  let dropped = false
  let at = 0
  const out = blocks.flatMap((block, index) => {
    const text = texts[index]
    if (typeof text !== "string") return [block]
    const limit = limits[at++]!
    // A block with no share left still keeps what leads back to its content.
    if (limit === null && !leadingRecoverableRef(text) && !capStructuredToolText(text, 0)) {
      dropped = true
      return []
    }
    const capped = capResultText(text, limit ?? 0, header)
    if (capped === text) return [block]
    changed = true
    return [{ ...block, text: capped }]
  })
  if (dropped && !texts.includes(CUT_MARKER)) out.push({ type: "text", text: CUT_MARKER })
  return changed || dropped ? out : blocks
}
