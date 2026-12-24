/**
 * Autonomous progress ledger (Magentic-One style). The existing
 * `replan-checkpoint` is the *task ledger* — the lead revising the plan between
 * waves. This module adds the missing *progress ledger*: a cheap deterministic
 * per-wave check for whether the team is actually advancing, plus (on sustained
 * stall) an LLM judgment that can escalate beyond a plain re-plan.
 *
 * Layer 1 (deterministic, every wave, no LLM): {@link assessProgressDeterministic}
 * asks whether the wave added work the run did not have: an answer nobody gave
 * before, a diff or a commit. A finished task alone is not progress, because a
 * re-plan gives the same attempt a new task id every wave. This is the signal
 * the pool does NOT provide (it tracks availability/failure-class).
 *
 * Layer 2 (LLM, only once the stall counter crosses the threshold):
 * {@link judgeProgress} — see below.
 */
import { z } from "zod"
import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentTeamEvidence } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { TeamRunContext } from "../team-run-context"
import { readDependencyResultsForRun } from "../memory/shared-memory-orchestrator"
import { dispatchStructured } from "../teammate/structured-dispatch"
import { resolvePrompt, resolvePromptAsync } from "@/lib/prompts/resolve"
import {
  PROGRESS_LEDGER_JUDGE_PROMPT,
  PROGRESS_LEDGER_SCHEMA_HINT_PROMPT,
  teamPromptContext,
} from "../team-prompts"

export interface LedgerSnapshot {
  /** Number of tasks completed so far this run. Reported, never judged. */
  completedCount: number
  /** Every distinct piece of work the run has produced ({@link resultLandmark}). */
  landmarks: ReadonlySet<string>
}

/** One answer as a landmark: the same words are the same answer. Empty text is none. */
export function resultLandmark(text: string): string | undefined {
  const normalized = text.trim().replace(/\s+/g, " ").toLowerCase()
  return normalized ? `result:${normalized}` : undefined
}

/** A change to the workspace as a landmark, even when its task answered nothing. */
export function evidenceLandmark(
  evidence: Pick<AgentTeamEvidence, "kind" | "title" | "contentHash">
): string | undefined {
  if (evidence.kind === "commit") return `commit:${evidence.title}`
  if (evidence.kind === "diff" && evidence.contentHash) return `diff:${evidence.contentHash}`
  return undefined
}

export interface ProgressAssessment {
  /** True when this wave produced nothing the run did not already have. */
  stalled: boolean
  /** Consecutive stalled waves, including this one (0 when progress was made). */
  stallCount: number
  /** Convenience inverse of `stalled` for the first wave / progress waves. */
  madeProgress: boolean
  /** One-line, surfaced in the activity panel. */
  reason: string
}

/**
 * Compare the current wave's snapshot against the previous one. Progress is a
 * landmark no earlier wave had; anything else is a stall and bumps the counter. The first wave (no prior snapshot) is always treated as progress.
 */
export function assessProgressDeterministic(
  prev: LedgerSnapshot | undefined,
  curr: LedgerSnapshot,
  prevStallCount: number
): ProgressAssessment {
  if (!prev) {
    return { stalled: false, stallCount: 0, madeProgress: true, reason: "first wave (baseline)" }
  }
  const newCompleted = curr.completedCount - prev.completedCount
  const newLandmarks = [...curr.landmarks].filter((landmark) => !prev.landmarks.has(landmark))
  if (newLandmarks.length > 0) {
    return {
      stalled: false,
      stallCount: 0,
      madeProgress: true,
      reason: `progress: +${newCompleted} task(s), ${newLandmarks.length} new result(s) or change(s)`,
    }
  }
  return {
    stalled: true,
    stallCount: prevStallCount + 1,
    madeProgress: false,
    reason: `stall: +${newCompleted} task(s), nothing the run did not already have`,
  }
}

/** The LLM judge's verdict on a stalled run. */
const progressLedgerVerdictSchema = z.object({
  /** Whether the original objective already appears satisfied (stop early). */
  isSatisfied: z.boolean(),
  /** Whether the team is making meaningful progress at all. */
  isProgressing: z.boolean(),
  /** Whether the team appears stuck repeating itself. */
  isLooping: z.boolean(),
  /** One-line diagnosis, surfaced in the activity panel + notifier. */
  diagnosis: z.string().min(1),
  /**
   * How to break the stall. `continue`/`replan` fall through to the lead
   * re-plan checkpoint; `consensus`/`delegate` escalate autonomously (gated by
   * the team's `allowAutonomous*` flags).
   */
  recommendedAction: z.enum(["continue", "replan", "consensus", "delegate"]),
  /** Optional teammate id / task hint for delegate/consensus targeting. */
  target: z.string().optional(),
})

export type ProgressLedgerVerdict = z.infer<typeof progressLedgerVerdictSchema>

/** Deterministic fail-open verdict: defer to the lead re-plan, never escalate. */
function failOpenVerdict(diagnosis: string): ProgressLedgerVerdict {
  return {
    isSatisfied: false,
    isProgressing: false,
    isLooping: false,
    diagnosis,
    recommendedAction: "replan",
  }
}

export interface JudgeProgressDeps {
  teamCtx: TeamRunContext
  /** Every task completed so far this run (for the accumulated-results view). */
  doneTaskIds: string[]
  /** The remaining planned tasks. */
  remaining: AgentTeamTask[]
  /** Consecutive stalled waves that triggered this judgment. */
  stallCount: number
  signal?: AbortSignal
  /** Injectable for tests; defaults to a `dispatchStructured` lead call. */
  dispatch?: (input: {
    teamCtx: TeamRunContext
    prompt: string
    signal?: AbortSignal
  }) => Promise<ProgressLedgerVerdict>
}

/** The judge's request, resolved once for this judgment (ADR-0236). */
async function buildJudgePrompt(deps: JudgeProgressDeps): Promise<string> {
  const { teamCtx, doneTaskIds, remaining, stallCount } = deps
  const objective = teamCtx.team.task ?? teamCtx.team.description ?? teamCtx.team.name
  const results = await readDependencyResultsForRun(teamCtx, doneTaskIds)
  const resultLines =
    results.length > 0
      ? results.map((r) => `- ${r.taskTitle ?? r.taskId}: ${r.value.slice(0, 400)}`).join("\n")
      : "(no captured output)"
  const remainingLines =
    remaining.length > 0
      ? remaining.map((t) => `- [${t.id}] ${t.title}: ${t.description}`).join("\n")
      : "(none)"
  return (
    await resolvePromptAsync(PROGRESS_LEDGER_JUDGE_PROMPT, {
      context: teamPromptContext(teamCtx.team),
      values: {
        teamName: teamCtx.team.name,
        objective,
        stallCount: String(stallCount),
        results: resultLines,
        remaining: remainingLines,
      },
    })
  ).text
}

/**
 * Ask the lead to diagnose a sustained stall and recommend how to break it.
 * Fail-open: any dispatch failure resolves to a non-escalating "replan" verdict
 * so an LLM hiccup never autonomously opens a consensus / delegation.
 */
export async function judgeProgress(deps: JudgeProgressDeps): Promise<ProgressLedgerVerdict> {
  const dispatch =
    deps.dispatch ??
    (async ({ teamCtx, prompt, signal }) => {
      const r = await dispatchStructured(
        teamCtx,
        {
          taskId: `progress-ledger:${teamCtx.runId}`,
          phase: "review",
          prompt,
          ...(signal ? { signal } : {}),
        },
        progressLedgerVerdictSchema,
        { schemaHint: resolvePrompt(PROGRESS_LEDGER_SCHEMA_HINT_PROMPT).text }
      )
      return r.value
    })

  try {
    const prompt = await buildJudgePrompt(deps)
    deps.signal?.throwIfAborted()
    return await dispatch({
      teamCtx: deps.teamCtx,
      prompt,
      ...(deps.signal ? { signal: deps.signal } : {}),
    })
  } catch {
    return failOpenVerdict("Progress judge unavailable — deferring to lead re-plan.")
  }
}
