/**
 * Folding a finished assistant turn down to its conclusion.
 *
 * Once a turn completes, the reader mostly wants what it concluded, not the
 * route it took there. This module decides, from the parts alone, which parts
 * are the *process* (reasoning, tool calls, the narration between them) and
 * which stay on screen. The renderer folds the process into one
 * "Worked for 13m 8s" row that expands back to the ordinary grouped view.
 *
 * What stays visible:
 * - the conclusion: the last run of prose in the message;
 * - every part that is a deliverable or asks something of the reader
 *   (artifacts, files, sources, approvals gates, questions, dispatch banners),
 *   and every tool call whose card is one (`isResult`: a generated video, a
 *   proposal to answer). Hiding those behind a disclosure would hide the
 *   result itself.
 *
 * A turn with nothing to fold (no reasoning, no tool call) or with a tool call
 * still waiting on input or approval is not folded at all.
 */

import { isToolPartType, isTransparentPart } from "./agent-flow-grouping"
import { taskCallRefused } from "./session-tasks"

/** Part types that are process, wherever they sit in the message. */
const PROCESS_PART_TYPES: ReadonlySet<string> = new Set([
  "reasoning",
  "data-tool-summary",
  "data-commentary",
  "hook-notice",
])

/** Tool states that mean the turn still needs something before it is over. */
const PENDING_TOOL_STATES: ReadonlySet<string> = new Set([
  "input-streaming",
  "input-available",
  "approval-requested",
])

export interface TurnFold {
  /** Indices (into the parts array) that render inside the fold. */
  folded: ReadonlySet<number>
  /** Tool calls inside the fold. */
  toolCount: number
  /** Tool calls inside the fold that ended in an error or changed nothing. */
  failedCount: number
  /** Reasoning blocks inside the fold. */
  reasoningCount: number
}

type FoldablePart = { type?: string; state?: string; text?: string }

/** Whether a tool call is the turn's result rather than a step towards it. */
type IsResult<P> = (part: P) => boolean

const NO_RESULTS = () => false

function isProcessPart<P extends FoldablePart>(part: P, isResult: IsResult<P>): boolean {
  const type = part?.type
  if (!type) return false
  return isToolPartType(type) ? !isResult(part) : PROCESS_PART_TYPES.has(type)
}

/**
 * Whether a tool call did not do what it was called for: it ended in an error,
 * or it is a task update the host refused, which some hosts answer in prose
 * with no error flag.
 */
export function toolCallFailed(part: { type?: string; state?: string; output?: unknown }): boolean {
  return part.state === "output-error" || taskCallRefused(part)
}

function isProseText(part: FoldablePart): boolean {
  return part?.type === "text" && !isTransparentPart(part)
}

/**
 * Split a finished turn into the folded process and what stays visible, or
 * `null` when the turn should render unfolded.
 */
export function foldTurnParts<P extends FoldablePart>(
  parts: readonly P[],
  isResult: IsResult<P> = NO_RESULTS
): TurnFold | null {
  for (const part of parts) {
    if (isToolPartType(part?.type) && part.state && PENDING_TOOL_STATES.has(part.state)) return null
  }
  return foldParts(parts, () => true, isResult)
}

/**
 * The fold of a turn that is still being written: every process part
 * that has settled goes into the fold as it settles, so the turn has its
 * final shape before it ends.
 *
 * The rules are the finished fold's, applied to settled parts only. What has
 * not settled stays on screen where it is: the running tool or the reasoning
 * still streaming, and a tool waiting on input or approval. The last run of
 * prose so far is the conclusion so far, exactly as the finished fold keeps
 * the last run. Once every part has settled the two folds are the same, so
 * nothing moves when the turn ends. `null` while nothing has settled yet.
 */
export function foldStreamingTurnParts<P extends FoldablePart>(
  parts: readonly P[],
  isResult: IsResult<P> = NO_RESULTS
): TurnFold | null {
  return foldParts(
    parts,
    (part, index) => isSettledProcessPart(part, index < parts.length - 1),
    isResult
  )
}

/**
 * Whether a process part is finished. A tool is, once it has an outcome; a
 * reasoning block, once it is marked done or anything follows it (the stream
 * marks it done only when the whole assistant message arrives). The data
 * parts arrive whole.
 */
function isSettledProcessPart(part: FoldablePart, followed: boolean): boolean {
  if (isToolPartType(part.type)) {
    return (
      !part.state || (!PENDING_TOOL_STATES.has(part.state) && part.state !== "approval-responded")
    )
  }
  if (part.type === "reasoning") return followed || part.state !== "streaming"
  return true
}

function foldParts<P extends FoldablePart>(
  parts: readonly P[],
  settled: (part: P, index: number) => boolean,
  isResult: IsResult<P>
): TurnFold | null {
  let toolCount = 0
  let failedCount = 0
  let reasoningCount = 0
  const folded = new Set<number>()
  parts.forEach((part, index) => {
    if (!isProcessPart(part, isResult) || !settled(part, index)) return
    folded.add(index)
    if (isToolPartType(part.type)) {
      toolCount += 1
      if (toolCallFailed(part)) failedCount += 1
    } else if (part.type === "reasoning") {
      reasoningCount += 1
    }
  })
  if (toolCount === 0 && reasoningCount === 0) return null

  // The conclusion: the last run of prose, walking back over parts that render
  // nothing. A non-prose part ends the run.
  const conclusion = new Set<number>()
  let last = -1
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (isProseText(parts[index])) {
      last = index
      break
    }
  }
  if (last !== -1) {
    for (let index = last; index >= 0; index -= 1) {
      const part = parts[index]
      if (isProseText(part)) conclusion.add(index)
      else if (!isTransparentPart(part)) break
    }
  }

  parts.forEach((part, index) => {
    if (isProseText(part) && !conclusion.has(index)) folded.add(index)
  })
  return { folded, toolCount, failedCount, reasoningCount }
}

/**
 * Compact duration for the fold header: `45s`, `13m 8s`, `1h 2m`.
 *
 * Unlike the live run clock (`formatRunElapsed`), nothing here ticks, so the
 * seconds are not zero-padded and an hour drops its seconds.
 */
export function formatWorkedDuration(ms: number): string {
  const totalSec = Math.max(1, Math.round((Number.isFinite(ms) ? ms : 0) / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const totalMin = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (totalMin < 60) return sec === 0 ? `${totalMin}m` : `${totalMin}m ${sec}s`
  const hours = Math.floor(totalMin / 60)
  const min = totalMin % 60
  return min === 0 ? `${hours}h` : `${hours}h ${min}m`
}
