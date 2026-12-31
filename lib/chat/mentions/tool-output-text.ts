/**
 * A tool call's OUTPUT as readable text.
 *
 * Deliberately not part of `lib/chat/search/project-text.ts`. That module drops
 * outputs on purpose — a single file read is tens of KB, and indexing them
 * would bury real prose under tool logs in a corpus that has to stay resident.
 * That trade-off is right for *search* and exactly wrong for *reference*: the
 * whole reason to point at one message from another conversation is usually the
 * thing the tool returned.
 *
 * So this is a second, narrower projection with the opposite bias — one part,
 * on demand, at pick time — rather than a widening of the first.
 *
 * Pure and DOM-free: the renderers in `components/chat/message-parts/` know how
 * to *draw* these shapes, not how to flatten them, and a reference has to be
 * text before it can be a prompt.
 */

import { formatErrorValue } from "@/lib/error/serialize-error"

/** Per-output ceiling. The staged snapshot has its own, much larger, cap. */
export const TOOL_OUTPUT_MAX_CHARS = 8_000

/** How deep to walk a structured output looking for text. */
const MAX_DEPTH = 4

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** A part carrying a tool call, whatever dialect it arrived in. */
export interface ToolOutputPartLike {
  type?: unknown
  state?: unknown
  output?: unknown
  errorText?: unknown
}

/**
 * True for the part types that carry a tool result.
 *
 * Two dialects, both live: `tool-<name>` (SDK-declared tools) and
 * `dynamic-tool` (imported transcripts, CLI sessions, MCP). Same test
 * `project-text.ts` uses, so the two projections agree on what a tool part is.
 */
export function isToolPart(part: { type?: unknown }): boolean {
  const type = part.type
  return type === "dynamic-tool" || (typeof type === "string" && type.startsWith("tool-"))
}

/**
 * Flatten one MCP-style content block.
 *
 * `{ type: "text", text }` is the overwhelmingly common one. An image block has
 * no text to give, and saying so beats emitting `[object Object]` or silently
 * contributing nothing — a reference that drops a screenshot without a word
 * reads to the model as a tool that returned nothing.
 */
function contentBlockText(block: unknown): string {
  if (typeof block === "string") return block
  if (!isObject(block)) return ""
  if (typeof block.text === "string") return block.text
  const type = typeof block.type === "string" ? block.type : "content"
  if (type === "image" || type === "audio" || type === "resource") return `[${type}]`
  return ""
}

/** Said where a value nests deeper than the walk reads. */
export const NESTED_OUTPUT_OMITTED = "[nested content omitted]"

/** `path: text`, or the text alone at the top; a multi-line value starts below. */
function labelled(path: string, text: string): string {
  if (!path) return text
  return text.includes("\n") ? `${path}:\n${text}` : `${path}: ${text}`
}

/**
 * Text inside an arbitrary output value, one line per value with the path that
 * reaches it.
 *
 * The path is the point: `{ success: false, amount: 21, days: 7 }` used to come
 * out as `false`, `21` and `7`, which a model cannot read back into "the
 * refund failed" — which number was the amount? So every value carries its
 * field path (`refund.amount: 21`, `items[0]: …`), null and empty values are
 * kept because they say something, and what lies deeper than the walk reads is
 * marked rather than dropped without a word.
 *
 * Depth-limited and cycle-safe. An output arrives as JSON but is handed over as
 * a live object callers may have decorated, so a cycle is guarded rather than
 * assumed away — only against the values on the current path, so one object
 * reached twice by two fields is read twice, not reported as a cycle.
 */
function walk(
  value: unknown,
  path: string,
  depth: number,
  ancestors: Set<object>,
  out: string[]
): void {
  if (typeof value === "string") {
    if (value) out.push(labelled(path, value))
    else if (path) out.push(labelled(path, '""'))
    return
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    out.push(labelled(path, String(value)))
    return
  }
  if (!isObject(value)) return
  if (ancestors.has(value)) {
    out.push(labelled(path, "[circular]"))
    return
  }
  if (depth > MAX_DEPTH) {
    out.push(labelled(path, NESTED_OUTPUT_OMITTED))
    return
  }
  if (path && Object.keys(value).length === 0) {
    // `matches: []` is an answer: there are none.
    out.push(labelled(path, Array.isArray(value) ? "[]" : "{}"))
    return
  }
  ancestors.add(value)
  if (Array.isArray(value)) {
    // An array is a list of siblings, not a nesting level — the same rule
    // `project-text.ts` applies, and for the same reason.
    for (const [index, entry] of value.entries())
      walk(entry, `${path}[${index}]`, depth, ancestors, out)
  } else if (Array.isArray(value.content)) {
    // `content` is the MCP result shape and by far the most common one, so it
    // is read as blocks rather than walked as an anonymous object — that is
    // what keeps an image block announced instead of dropped. A failed MCP
    // call says so: its blocks are the complaint, not a result.
    if (value.isError === true) out.push(labelled(path ? `${path}.isError` : "isError", "true"))
    for (const block of value.content) {
      const text = contentBlockText(block)
      if (text) out.push(text)
    }
  } else {
    for (const key of Object.keys(value))
      walk(value[key], path ? `${path}.${key}` : key, depth + 1, ancestors, out)
  }
  ancestors.delete(value)
}

const utf8 = new TextEncoder()

/** One tool part's result as text, and how much of it there was. */
export interface ToolOutputText {
  /** The result, cut at the caller's limit with a note saying so; `""` when there is none yet. */
  text: string
  /** UTF-8 bytes of the whole result's text, before any cut. */
  bytes: number
  /** Characters of the whole result's text, before any cut. */
  chars: number
  truncated: boolean
}

const NO_OUTPUT: ToolOutputText = { text: "", bytes: 0, chars: 0, truncated: false }

/**
 * The cut, said the same way for a result and for an error: how much is shown
 * of how much there was. A surrogate pair is never split.
 */
function clampOutput(full: string, maxChars: number): string {
  if (full.length <= maxChars) return full
  let end = maxChars
  const last = full.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${full.slice(0, end)}\n${TOOL_OUTPUT_CUT_LEAD}${end} of ${full.length} characters are shown]`
}

/** How the note on a cut tool output begins, for a reader that asks whether a body was cut. */
export const TOOL_OUTPUT_CUT_LEAD = "…[tool output truncated: the first "

/**
 * One tool part's result as text, with its full size.
 *
 * A failed call returns its error: "the command I ran and what it complained
 * about" is a thing people reference, and returning `""` for it would make a
 * referenced failure look like a call that never produced anything.
 *
 * `maxChars` defaults to the reference cap. Harness evolution (ADR-0237) reads
 * whole trajectories and passes a larger one: an editor diagnosing a failure
 * needs the observation, not its first screen.
 */
export function readToolOutput(
  part: ToolOutputPartLike,
  maxChars: number = TOOL_OUTPUT_MAX_CHARS
): ToolOutputText {
  let full: string
  if (part.state === "output-error") {
    const error = part.errorText
    // `JSON.stringify` of an absent error yields `""` — two quote characters,
    // which are truthy and would render as `Error: ""`. The emptiness test has
    // to happen before the encoding, not after it.
    if (error === undefined || error === null || error === "") return NO_OUTPUT
    const text = formatErrorValue(error, "")
    if (!text) return NO_OUTPUT
    full = `Error: ${text}`
  } else {
    if (part.output === undefined || part.output === null) return NO_OUTPUT
    const out: string[] = []
    walk(part.output, "", 0, new Set<object>(), out)
    full = out.join("\n").trim()
    if (!full) return NO_OUTPUT
  }
  return {
    text: clampOutput(full, maxChars),
    bytes: utf8.encode(full).length,
    chars: full.length,
    truncated: full.length > maxChars,
  }
}

/** One tool part's result as text, or `""` when it has none yet. See {@link readToolOutput}. */
export function projectToolOutputText(
  part: ToolOutputPartLike,
  maxChars: number = TOOL_OUTPUT_MAX_CHARS
): string {
  return readToolOutput(part, maxChars).text
}
