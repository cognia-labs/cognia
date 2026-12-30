/**
 * What a board task's attempt handed back. The executor stores its whole
 * output as JSON in `AgentTaskAttempt.result`; people read only the answer in
 * it, and the conversation it came from.
 */

export interface AttemptResult {
  /** The agent's answer. Absent when the turn ended without one. */
  text?: string
  /** The conversation the attempt ran in. */
  sessionId?: string
}

/** Longest preview kept on the task row. */
export const RESULT_PREVIEW_MAX = 240

/** Longest reason kept with a verdict. */
export const RESULT_VERDICT_REASON_MAX = 2_000

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

export function readAttemptResult(result: string | undefined): AttemptResult {
  const raw = nonEmpty(result)
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { text: raw }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { text: raw }
  const output = parsed as Record<string, unknown>
  const sessionId = nonEmpty(output.sessionId)
  // With neither an answer nor a conversation to open, the stored output is
  // all there is to show.
  const text = nonEmpty(output.text) ?? (sessionId ? undefined : raw)
  return { ...(text ? { text } : {}), ...(sessionId ? { sessionId } : {}) }
}

/** One line for a folded card. */
export function resultPreviewOf(result: string | undefined): string | undefined {
  const text = readAttemptResult(result).text?.replace(/\s+/g, " ")
  if (!text) return undefined
  return text.length > RESULT_PREVIEW_MAX ? `${text.slice(0, RESULT_PREVIEW_MAX - 1)}…` : text
}
