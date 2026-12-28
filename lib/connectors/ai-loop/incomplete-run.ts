/**
 * What to tell a conversation about an AI turn that ended before it was done.
 *
 * Such a turn still returns the text it had produced: a ceiling the caller set,
 * a reply cut at the token limit and a refusal are answers of a kind, not
 * errors. Delivered as they are, they read as the whole answer, so every path
 * that sends one into a conversation adds {@link IncompleteRunStop.note} and
 * records the run as unfinished. Bilingual, because a group has no one locale.
 */

import type { RunAndCaptureResult } from "@/lib/ai/agent/execution/capture-types"
import { capturedTurnUnfinished } from "@/lib/ai/agent/execution/capture-types"

export interface IncompleteRunStop {
  /** Stable name for audit rows and run output. */
  reason: "max_turns" | "max_budget" | "max_tokens" | "context_window" | "refusal" | "incomplete"
  summary: string
  note: string
}

const TURN_LIMIT: IncompleteRunStop = {
  reason: "max_turns",
  summary: "Stopped at the turn limit",
  note: "（已达到轮数上限，回复可能不完整。/ Stopped at the turn limit; this reply may be incomplete.）",
}

const STOPS: Readonly<Record<string, IncompleteRunStop>> = {
  error_max_turns: TURN_LIMIT,
  max_turns: TURN_LIMIT,
  error_max_budget_usd: {
    reason: "max_budget",
    summary: "Stopped at the budget limit",
    note: "（已达到预算上限，回复可能不完整。/ Stopped at the budget limit; this reply may be incomplete.）",
  },
  max_tokens: {
    reason: "max_tokens",
    summary: "The reply was cut at the length limit",
    note: "（回复已达到长度上限，后面的内容被截断。/ This reply was cut off at the length limit.）",
  },
  model_context_window_exceeded: {
    reason: "context_window",
    summary: "The conversation no longer fits the model",
    note: "（对话内容超出模型可处理的长度，回复可能不完整。/ The conversation no longer fits the model; this reply may be incomplete.）",
  },
  refusal: {
    reason: "refusal",
    summary: "The model declined to finish the reply",
    note: "（模型拒绝继续回答，回复可能不完整。/ The model declined to finish; this reply may be incomplete.）",
  },
}

const STOPPED_EARLY: IncompleteRunStop = {
  reason: "incomplete",
  summary: "Stopped before finishing",
  note: "（运行未正常结束，回复可能不完整。/ The run stopped before finishing; this reply may be incomplete.）",
}

/** The stop report for a captured turn, or `null` when it finished normally. */
export function incompleteRunStop(
  captured: Pick<RunAndCaptureResult, "turnOutcome" | "resultSubtype">
): IncompleteRunStop | null {
  const unfinished = capturedTurnUnfinished(captured)
  return unfinished ? (STOPS[unfinished] ?? STOPPED_EARLY) : null
}

/** `text` with the note that it is not the whole answer; `text` itself for a finished turn. */
export function withIncompleteNote(text: string, stop: IncompleteRunStop | null): string {
  if (!stop) return text
  return text.trim() ? `${text}\n\n${stop.note}` : stop.note
}
