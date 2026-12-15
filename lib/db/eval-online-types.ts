/**
 * Row shapes for the online-evaluation tables (Dexie v211).
 *
 * Split from the accessors because `lib/db/schema.ts` needs these types to
 * declare the tables and must not pull in the CRUD module — the same split the
 * collab mirrors use.
 */

import type {
  EvalObservationV1,
  JudgeSamplingDecision,
  OnlineEvalPolicyV1,
} from "@cognia/eval-core"

/** The scoring definition is frozen with the evidence, so editing or deleting
 * a policy cannot change the meaning of its earlier observations. */
export interface EvalObservationRow extends EvalObservationV1 {
  policySnapshot?: Pick<
    OnlineEvalPolicyV1,
    | "id"
    | "versionId"
    | "name"
    | "judge"
    | "deterministicEvaluatorVersionIds"
    | "judgeEvaluatorVersionIds"
  >
}

/** A stored policy, plus the workspace scoping Dexie indexes on. */
export interface EvalOnlinePolicyRow extends OnlineEvalPolicyV1 {
  /** Denormalized from `selector` so `[workspaceId+enabled]` can be an index. */
  workspaceId: string
  /** Dexie cannot index a boolean; 1/0 mirrors `enabled`. */
  enabledFlag: 0 | 1
}

/**
 * Why a row settled `skipped`: one of the judge-sampling decisions, or a trace
 * that never became evaluable. Kept distinct so a quiet policy says which
 * control — or which missing data — silenced it (audit A12).
 */
export type OnlineEvalSkipReason =
  | JudgeSamplingDecision
  /** No span of the trace was ever readable from `agentTraces`. */
  | "skipped-trace-missing"
  /** The trace never settled: its root, or a span under it, stayed `pending`. */
  | "skipped-trace-incomplete"

export type EvalOnlineQueueState =
  | "queued"
  | "running"
  | "done"
  | "failed"
  /** Deliberately terminal: the budget said no, and that is a RESULT, not a retry. */
  | "skipped"

/** Metadata only. The verdict itself belongs in the encrypted observation table. */
export interface OnlineJudgeSettlement {
  reservedAt: number
  reservedUsd: number
  actualUsd: number
  judged: boolean
  graded: boolean
  partialFailure: boolean
  measured: boolean
  needsReview: boolean
  state: "done" | "failed"
}

export interface EvalOnlineQueueRow {
  pendingSettlement?: OnlineJudgeSettlement
  negativeFeedbackAt?: number
  id: string
  policyId: string
  policyVersionId: string
  traceId: string
  /**
   * `${policyVersionId}::${traceId}` — the idempotency key. A trace re-offered
   * by a retry or a second transport must not be scored, or charged, twice.
   */
  dedupeKey: string
  state: EvalOnlineQueueState
  /** Set when `state` is `skipped`, so a quiet policy says which control silenced it. */
  skipReason?: OnlineEvalSkipReason
  judgeDecision?: JudgeSamplingDecision
  judgeCostUsd?: number
  judgeStartedAt?: number
  needsReview?: boolean
  /** USD reserved before dispatch and released on settle. */
  reservedUsd: number
  /**
   * When the reservation in {@link reservedUsd} was taken. It names the budget
   * DAY the reservation sits on: settling against the day the call ended
   * instead stranded the reservation on the previous day whenever a call
   * straddled UTC midnight (audit A14).
   */
  reservedAt?: number
  /**
   * A `queued` row is not claimable before this — set when the trace was not
   * yet evaluable, so a row waiting for its spans does not starve the rows
   * behind it.
   */
  retryAt?: number
  attempts: number
  error?: string
  enqueuedAt: number
  updatedAt: number
}

/**
 * Per-policy, per-day spend. A separate row rather than a counter on the policy
 * so the ledger is auditable and a policy edit cannot erase the day's spend.
 */
export interface EvalOnlineBudgetRow {
  /** `${policyId}::${day}`. */
  id: string
  policyId: string
  /** UTC `YYYY-MM-DD`. */
  day: string
  spentUsd: number
  /** Currently-held reservations, released as tasks settle. */
  reservedUsd: number
  judgedCount: number
  dispatchedCount?: number
  updatedAt: number
}

/** UTC day key. Local time would make a cap mean different things per device. */
export function budgetDayKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10)
}

export function budgetRowId(policyId: string, day: string): string {
  return `${policyId}::${day}`
}

export function queueDedupeKey(policyVersionId: string, traceId: string): string {
  return `${policyVersionId}::${traceId}`
}
