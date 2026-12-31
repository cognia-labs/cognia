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
  /** How many times the model answered, as the engine counted them. */
  turns?: number
}

/** Longest preview kept on the task row. */
export const RESULT_PREVIEW_MAX = 240

/** Longest reason kept with a verdict. */
export const RESULT_VERDICT_REASON_MAX = 2_000

const ATTEMPT_ERROR_CODES: Readonly<Record<string, string>> = {
  "turn-incomplete": "agent_turn_incomplete",
  "delivery-uncertain": "agent_delivery_uncertain",
  "result-not-saved": "agent_result_not_saved",
  "execution-timeout": "agent_execution_timeout",
  "scheduler-stopped": "agent_execution_interrupted",
  "owned-elsewhere": "agent_execution_interrupted",
  "interrupted-on-restart": "agent_execution_interrupted",
}

/** The code an attempt keeps for why its execution ended, from the Scheduler's reason. */
export function attemptErrorCode(terminalReason: string | undefined): string {
  return ATTEMPT_ERROR_CODES[terminalReason ?? ""] ?? "agent_execution_failed"
}

/**
 * What a person is told about an attempt that something else cut short, as
 * `agentTaskBoard.attemptError.*` names it. Any other failure is told in the
 * engine's own words.
 */
const ATTEMPT_ENDINGS = {
  agent_turn_incomplete: "turnIncomplete",
  agent_execution_timeout: "timedOut",
  agent_execution_interrupted: "interrupted",
  execution_missing: "interrupted",
  agent_delivery_uncertain: "deliveryUncertain",
  agent_stop_unconfirmed: "stopUnconfirmed",
  agent_result_not_saved: "resultNotSaved",
} as const

export type AttemptEnding = (typeof ATTEMPT_ENDINGS)[keyof typeof ATTEMPT_ENDINGS]

export function attemptEnding(errorCode: string | undefined): AttemptEnding | undefined {
  return ATTEMPT_ENDINGS[errorCode as keyof typeof ATTEMPT_ENDINGS]
}

/**
 * Whether an attempt left its work half done, so going on from it makes more
 * sense than starting over. One whose result could not be saved had finished.
 */
export function isUnfinished(errorCode: string | undefined): boolean {
  const ending = attemptEnding(errorCode)
  return ending !== undefined && ending !== "resultNotSaved"
}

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
  const turns = (output.last as { num_turns?: unknown } | null | undefined)?.num_turns
  return {
    ...(text ? { text } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(typeof turns === "number" ? { turns } : {}),
  }
}

/** One line for a folded card. */
export function resultPreviewOf(result: string | undefined): string | undefined {
  const text = readAttemptResult(result).text?.replace(/\s+/g, " ")
  if (!text) return undefined
  return text.length > RESULT_PREVIEW_MAX ? `${text.slice(0, RESULT_PREVIEW_MAX - 1)}…` : text
}
