/**
 * What a personal source's answer holds, or that it cannot be told.
 *
 * "Nothing there" ends reminders and can stop the schedule, so it is only read
 * from an answer that says so: a known list that is empty, or a sentence that
 * says no events, messages or tasks were found. An error written as ordinary
 * text, a shape this reader does not know, or no answer at all is `null`.
 */

import type { InvokeMcpToolResult } from "@/lib/mcp/invoke"

export type AnswerRow = Record<string, unknown>

export interface SourceAnswer {
  rows: AnswerRow[]
  /** The service holds more than this, or part of the answer could not be read. */
  partial: boolean
}

const LIST_KEYS = [
  "items",
  "events",
  "messages",
  "threads",
  "tasks",
  "value",
  "data",
  "list",
] as const

const NOTHING_FOUND =
  /^(?:there (?:are|were) )?(?:no|0) (?:(?:upcoming|matching|unread|new|open|pending|calendar) )*(?:events?|messages?|e-?mails?|threads?|tasks?|items?|results?)\b(?: (?:were |was )?(?:found|matched)\b[^:\n]*)?\.?$/i

function asRow(value: unknown): AnswerRow | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as AnswerRow)
    : undefined
}

/** Services report a failure inside an answer that otherwise looks like one. */
function saysFailed(answer: AnswerRow): boolean {
  return (
    Boolean(answer.error) ||
    answer.ok === false ||
    answer.success === false ||
    (typeof answer.code === "number" && answer.code !== 0)
  )
}

function saysMore(answer: AnswerRow): boolean {
  return (
    answer.has_more === true ||
    answer.hasMore === true ||
    Boolean(answer.nextPageToken ?? answer["@odata.nextLink"]) ||
    (Array.isArray(answer.partialFailures) && answer.partialFailures.length > 0)
  )
}

function fromList(list: readonly unknown[]): SourceAnswer | null {
  const rows = list.map(asRow).filter((row) => row !== undefined)
  if (list.length > 0 && rows.length === 0) return null
  return { rows, partial: rows.length < list.length }
}

// Word-bounded, so a package named `server-gmail-autoauth-mcp` or a file system's
// `EACCES: permission denied` does not read as a sign-in that expired (B5).
const SIGN_IN_FAILED =
  /\b(?:unauthorized|unauthenticated|auth(?:entication|orization)?\s*(?:failed|error|required|rejected|expired)|401|403|forbidden|invalid_grant|token\s*(?:expired|invalid|revoked|rejected)|expired\s*token|invalid\s*credential|missing\s*(?:scope|token|credential)|login\s*required|scope|permission\s*(?:denied|required|missing)\s*for\s*(?:scope|api|calendar|task|mail)|99991672|99991668)\b/i

/** Whether a service's own words say that its sign-in is missing or has expired. */
export function saysSignIn(message: string): boolean {
  return SIGN_IN_FAILED.test(message)
}

/** Everything a tool wrote as text. */
export function toolText(result: InvokeMcpToolResult | undefined): string {
  return (result?.content ?? [])
    .flatMap((block) => {
      const text = asRow(block)?.text
      return typeof text === "string" ? [text] : []
    })
    .join("\n")
}

/** Read an answer that came as data: the list itself, or an envelope around it. */
export function readAnswer(payload: unknown, depth = 0): SourceAnswer | null {
  if (Array.isArray(payload)) return fromList(payload)
  const answer = asRow(payload)
  if (!answer || saysFailed(answer)) return null
  for (const key of LIST_KEYS) {
    if (!(key in answer)) continue
    const held = answer[key]
    // An empty list of a Go service is written as `null`.
    const read =
      held === null
        ? { rows: [], partial: false }
        : Array.isArray(held)
          ? fromList(held)
          : depth < 2
            ? readAnswer(held, depth + 1)
            : null
    if (read) return { rows: read.rows, partial: read.partial || saysMore(answer) }
  }
  return null
}

function parseJson(text: string): unknown {
  if (!text.startsWith("{") && !text.startsWith("[")) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Read a tool's answer from all of its blocks. `readText` reads the text of a
 * server that does not answer in JSON; it gives `null` for text it does not
 * know.
 */
export function readToolAnswer(
  result: InvokeMcpToolResult | undefined,
  readText: (text: string) => AnswerRow[] | null = () => null
): SourceAnswer | null {
  if (!result || result.isError) return null
  if (result.structuredContent !== undefined) {
    const read = readAnswer(result.structuredContent)
    if (read) return read
  }
  const reads = result.content.map((block): SourceAnswer | null => {
    const text = asRow(block)?.text
    if (typeof text !== "string") return null
    const trimmed = text.trim()
    const data = parseJson(trimmed)
    if (data !== undefined) return readAnswer(data)
    if (NOTHING_FOUND.test(trimmed)) return { rows: [], partial: false }
    const rows = readText(trimmed)
    return rows && { rows, partial: false }
  })
  const known = reads.filter((read) => read !== null)
  if (known.length === 0) return null
  return {
    rows: known.flatMap((read) => read.rows),
    partial: known.length < reads.length || known.some((read) => read.partial),
  }
}
