import type { EvalCandidateEvidence, EvalDecisionPolicy } from "./types"
export interface EvalAdaptiveCandidate {
  variantId: string
  repetitions: number
  constraintMargins: number[]
  rankingInterval: [number, number]
}

export interface EvalAdaptivePlanItem {
  variantId: string
  nextRepetition: 2 | 3
  reason: "constraint_boundary" | "ranking_boundary"
}

function overlaps(left: [number, number], right: [number, number]): boolean {
  return left[0] <= right[1] && right[0] <= left[1]
}

export function selectAdaptiveRepetitions(
  candidates: readonly EvalAdaptiveCandidate[],
  options: { boundaryMargin: number }
): EvalAdaptivePlanItem[] {
  return candidates.flatMap((candidate) => {
    if (candidate.repetitions >= 3) return []
    const nearConstraint = candidate.constraintMargins.some(
      (margin) => Math.abs(margin) <= options.boundaryMargin
    )
    const nearRanking = candidates.some(
      (other) =>
        other.variantId !== candidate.variantId &&
        overlaps(candidate.rankingInterval, other.rankingInterval)
    )
    if (!nearConstraint && !nearRanking) return []
    return [
      {
        variantId: candidate.variantId,
        nextRepetition: (candidate.repetitions + 1) as 2 | 3,
        reason: nearConstraint ? "constraint_boundary" : "ranking_boundary",
      },
    ]
  })
}

/** Schedule one stage from the evidence available after the previous stage. */
export function planEvalRepetition(
  evidence: readonly EvalCandidateEvidence[],
  policy: EvalDecisionPolicy,
  completedRepetition: number
) {
  return selectAdaptiveRepetitions(
    evidence.map((candidate) => ({
      variantId: candidate.variantId,
      repetitions: completedRepetition,
      constraintMargins: policy.constraints.map((constraint) => {
        const value = candidate.metrics[constraint.metric] ?? Number.NEGATIVE_INFINITY
        return constraint.operator === "gte" || constraint.operator === "gt"
          ? value - constraint.value
          : constraint.value - value
      }),
      rankingInterval: [
        candidate.intervals.quality?.low ?? candidate.metrics.quality ?? 0,
        candidate.intervals.quality?.high ?? candidate.metrics.quality ?? 0,
      ],
    })),
    { boundaryMargin: 0.03 }
  )
}
