/**
 * A long result in brief, for the tasks that build on it (ADR-0278).
 *
 * Every task that depends on a result used to get all of it, and each of its
 * model calls carried it again, whether or not the task needed more than the
 * conclusion. The brief is cut from the result itself (its headings, how it
 * begins and how it ends), so no model call is spent on writing it and nothing
 * in it can be wrong. The rest is read with `team_read_memory` when needed.
 */

/** Characters `team_read_memory` hands out of one value at a time. */
export const RESULT_PAGE_CHARS = 8_000
const BEGINNING_CHARS = 1_000
const ENDING_CHARS = 600
const MAX_HEADINGS = 20
/**
 * From here on a result is worth cutting. Reading the rest takes another model
 * call, so a brief has to leave out more than such a call costs.
 */
const LONG_RESULT_CHARS = 6_000

const isLowSurrogate = (text: string, at: number): boolean => {
  const code = text.charCodeAt(at)
  return code >= 0xdc00 && code <= 0xdfff
}
/** The nearest place at or before `at` that splits no character in two. */
const whole = (text: string, at: number): number => (isLowSurrogate(text, at) ? at - 1 : at)

export interface TextPage {
  text: string
  /** The length of the whole. */
  size: number
  /** Where to read on. Absent when this page reaches the end. */
  next?: number
}

export function readPage(text: string, from = 0, chars = RESULT_PAGE_CHARS): TextPage {
  const start = whole(text, Math.min(Math.max(0, Math.trunc(from) || 0), text.length))
  const end = start + chars >= text.length ? text.length : whole(text, start + chars)
  return {
    text: text.slice(start, end),
    size: text.length,
    ...(end < text.length ? { next: end } : {}),
  }
}

/** The headings outside code blocks, each with where it stands. */
function headingsOf(text: string): string[] {
  const headings: string[] = []
  let fenced = false
  let at = 0
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    else if (!fenced && /^#{1,4}\s+\S/.test(line)) headings.push(`- ${line.trim()} (from ${at})`)
    at += line.length + 1
  }
  return headings
}

/** `result` in brief, or `undefined` when it is short enough to be given whole. */
export function briefResult(key: string, result: string): string | undefined {
  if (result.length < LONG_RESULT_CHARS) return undefined
  const beginning = readPage(result, 0, BEGINNING_CHARS)
  const ending = readPage(result, result.length - ENDING_CHARS, ENDING_CHARS)
  const headings = headingsOf(result)
  return [
    `(Shown in part: ${result.length} characters in all. When your task needs more of it, read it with team_read_memory: keys ["${key}"] and "from" the character to start at. Never guess what was left out.)`,
    ...(headings.length > 0
      ? [
          "Its sections:",
          ...headings.slice(0, MAX_HEADINGS),
          ...(headings.length > MAX_HEADINGS
            ? [`- and ${headings.length - MAX_HEADINGS} more`]
            : []),
        ]
      : []),
    "How it begins:",
    beginning.text.trimEnd(),
    "[…]",
    "How it ends:",
    ending.text.trimStart(),
  ].join("\n")
}
