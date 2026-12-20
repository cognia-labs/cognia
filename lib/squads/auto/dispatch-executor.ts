/**
 * Executor dispatcher (the "analyze → orchestrate" glue).
 *
 * `planAutoOrchestration` already classifies an objective into a
 * `TeamRoutingAssessment.recommendedPattern`, but every caller funnels the
 * proposal into a materialized Agent Team regardless. `chooseExecutor` closes
 * that gap: it maps the assessment (plus an explicit operator consensus signal)
 * to a higher-level {@link ExecutorKind} — the actual thing that should run.
 *
 * Design: infer ABOVE `TeamExecutionPattern`, never widen it. A Panel is not a
 * team shape (no roster/DAG/store team), and the pattern enum
 * is woven through exhaustive switches, `materialize`, and `isUltracodeActive`.
 * So this stays a pure mapping layer on top; the pattern enum is untouched.
 *
 * `assessRouting` cannot recommend a Panel (its LLM contract is pattern-only),
 * so it is opt-in via {@link PanelSignal}. Runs
 * after `assessRouting`, reusing the computed assessment — it never calls a
 * model.
 */

import type {
  TeamDispatchDecision,
  TeamExecutionPattern,
  TeamExecutorKind,
  TeamRoutingAssessment,
} from "@cognia/plugin-contract/types/agent/agent-team"

/**
 * The concrete executor a proposal should run through. Canonical definition
 * lives in `types/agent/agent-team.ts` (so `AgentTeam.dispatchDecision` can
 * persist it without `types/` importing `lib/`); re-exported here under the
 * original names so existing imports keep working.
 */
export type ExecutorKind = TeamExecutorKind

/**
 * The operator asked for a Panel: two models answer independently and a judge
 * writes one answer, for a question that wants cross-model agreement or
 * verification. It overrides the pattern-derived choice because
 * `assessRouting` cannot recommend a Panel on its own.
 */
export interface PanelSignal {
  panelNeeded?: boolean
}

export type DispatchDecision = TeamDispatchDecision

/** Map a `TeamExecutionPattern` to its executor kind (no consensus override). */
function patternToKind(pattern: TeamExecutionPattern): ExecutorKind {
  switch (pattern) {
    case "single_agent_recommended":
      return "single-send"
    case "ultracode_orchestration":
      return "team-ultracode"
    case "manager_worker":
    case "parallel_specialists":
      return "team-flat"
    case "background_handoff":
      return "background-handoff"
    case "external_handoff":
      return "external-handoff"
    default: {
      // Exhaustiveness guard — a new pattern must be mapped explicitly.
      const _never: never = pattern
      return "team-flat"
    }
  }
}

/**
 * Choose the executor for an assessed objective. A Panel request wins (the
 * router can't infer it); otherwise the recommended pattern maps 1:1 to a kind.
 */
export function chooseExecutor(
  assessment: TeamRoutingAssessment,
  signal?: PanelSignal
): DispatchDecision {
  const pattern = assessment.recommendedPattern
  const base = { fromPattern: pattern, confidence: assessment.confidence }

  if (signal?.panelNeeded) {
    return {
      ...base,
      kind: "panel",
      reason: "Operator asked for a Panel — two models answer and a judge writes one answer.",
    }
  }
  return { ...base, kind: patternToKind(pattern), reason: assessment.reason }
}
