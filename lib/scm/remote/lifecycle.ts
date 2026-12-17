/**
 * The changeset and integration-queue rules (ADR-0227) the remote Git host of
 * a lightweight SSH workspace enforces, read from the one source the Host's
 * Rust enforcement is pinned to: `protocol/scm-changeset-lifecycle.json`.
 *
 * Nothing here restates a rule. The tables and states come from the file;
 * the eligibility and check-gap procedures are the Rust ones
 * (`changeset_eligibility` in `changeset.rs`, `check_gaps` in
 * `integration.rs`), and the file's fixture cases are run by both this
 * module's suite and the crate's `lifecycle_contract` tests, so a change on
 * one side alone fails one of them.
 */

import LIFECYCLE from "@/protocol/scm-changeset-lifecycle.json"

import type {
  AgentChangeset,
  ChangesetCheck,
  ChangesetReviewVerdict,
  ChangesetState,
  EligibilityGap,
  IntegrationState,
} from "../types"

type Lifecycle = {
  changesetStates: ChangesetState[]
  changesetTransitions: Record<ChangesetState, ChangesetState[]>
  recapturableStates: ChangesetState[]
  reviewRecordableStates: ChangesetState[]
  stateAfterReview: Record<ChangesetReviewVerdict, ChangesetState>
  checkLogTailChars: number
  integration: {
    states: IntegrationState[]
    prepareChangesetStates: ChangesetState[]
    maxAttempts: number
    operationStates: Record<IntegrationOperation, IntegrationState[]>
  }
}

export type IntegrationOperation =
  "recordCheck" | "rebuild" | "drop" | "abort" | "publish" | "rollback"

const RULES = LIFECYCLE as unknown as Lifecycle

export const CHANGESET_STATES: readonly ChangesetState[] = RULES.changesetStates
export const INTEGRATION_STATES: readonly IntegrationState[] = RULES.integration.states
export const MAX_INTEGRATION_ATTEMPTS = RULES.integration.maxAttempts
export const CHECK_LOG_TAIL_CHARS = RULES.checkLogTailChars

/** Whether a changeset may move from `from` to `to` (`validate_changeset_transition`). */
export function changesetTransitionAllowed(from: ChangesetState, to: ChangesetState): boolean {
  return RULES.changesetTransitions[from]?.includes(to) ?? false
}

/** A changeset may be re-captured only from these states (`recapture_allowed`). */
export function recaptureAllowed(state: ChangesetState): boolean {
  return RULES.recapturableStates.includes(state)
}

/** A review may be recorded only in these states (`REVIEW_RECORDABLE_STATES`). */
export function reviewRecordable(state: ChangesetState): boolean {
  return RULES.reviewRecordableStates.includes(state)
}

/** Where a recorded review leaves its changeset (`state_after_review`). */
export function stateAfterReview(verdict: ChangesetReviewVerdict): ChangesetState {
  return RULES.stateAfterReview[verdict]
}

/** Whether `operation` may run on a run in `state` (the integration guards). */
export function integrationOperationAllowed(
  operation: IntegrationOperation,
  state: IntegrationState
): boolean {
  return RULES.integration.operationStates[operation].includes(state)
}

/** A changeset may be prepared into a run only from these states. */
export function preparableChangesetState(state: ChangesetState): boolean {
  return RULES.integration.prepareChangesetStates.includes(state)
}

/** Keep a check's last characters, as the Host does (`cap_check_log`). */
export function capCheckLog(check: ChangesetCheck): ChangesetCheck {
  const log = check.logTail
  if (log === null) return check
  const chars = [...log]
  if (chars.length <= CHECK_LOG_TAIL_CHARS) return check
  return { ...check, logTail: chars.slice(chars.length - CHECK_LOG_TAIL_CHARS).join("") }
}

/** What keeps a changeset out of an integration (`changeset_eligibility`). */
export function changesetEligibilityGaps(changeset: AgentChangeset): EligibilityGap[] {
  const gaps: EligibilityGap[] = []
  const review = changeset.review
  if (!review) {
    gaps.push({ kind: "missingReview" })
  } else {
    if (review.headSha !== changeset.headSha) gaps.push({ kind: "staleHead" })
    if (review.verdict !== "approve") gaps.push({ kind: "reviewNotApproved" })
    if (review.requiresHumanApproval || review.verdict === "unavailable") {
      const approval = changeset.approval
      if (!approval) {
        gaps.push({ kind: "missingHumanApproval" })
      } else if (approval.headSha !== changeset.headSha) {
        gaps.push({ kind: "staleHead" }, { kind: "missingHumanApproval" })
      }
    }
  }
  // Unlike `checkGaps`, a stale check that also failed owes both.
  for (const profile of changeset.requiredChecks) {
    const check = changeset.checks.find((candidate) => candidate.profileId === profile)
    if (!check) {
      gaps.push({ kind: "missingCheck", profile })
      continue
    }
    if (check.headSha !== changeset.headSha) gaps.push({ kind: "staleHead" })
    if (check.outcome !== "passed")
      gaps.push({ kind: "checkNotPassed", profile, outcome: check.outcome })
  }
  return gaps
}

/** What a candidate still owes before publish (`check_gaps`). */
export function checkGaps(
  checks: readonly ChangesetCheck[],
  sha: string,
  required: readonly string[]
): EligibilityGap[] {
  const gaps: EligibilityGap[] = []
  for (const profile of required) {
    const check = checks.find((candidate) => candidate.profileId === profile)
    if (!check) gaps.push({ kind: "missingCheck", profile })
    else if (check.headSha !== sha) gaps.push({ kind: "staleHead" })
    else if (check.outcome !== "passed")
      gaps.push({ kind: "checkNotPassed", profile, outcome: check.outcome })
  }
  return gaps
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareLists(a: readonly string[], b: readonly string[]): number {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const order = compareText(a[index], b[index])
    if (order !== 0) return order
  }
  return a.length - b.length
}

/**
 * The order an analysis composes changesets in (`dependency_order`): after
 * the changesets each depends on among those analyzed, ties by capture time
 * then id. Members of a cycle stay out of the order and are reported, each
 * cycle sorted. Pinned to the Rust procedure by the protocol's
 * `dependencyOrder` fixtures.
 */
export function dependencyOrder(
  changesets: readonly Pick<AgentChangeset, "changesetId" | "createdAt" | "dependsOn">[]
): { order: string[]; cycles: string[][] } {
  const ids = new Set(changesets.map((changeset) => changeset.changesetId))
  const ready: Array<[number, string]> = []
  const remaining = new Map<string, Set<string>>()
  const enqueue = (entry: [number, string]) => {
    ready.push(entry)
    ready.sort((a, b) => a[0] - b[0] || compareText(a[1], b[1]))
  }
  for (const changeset of changesets) {
    const dependencies = new Set(changeset.dependsOn.filter((id) => ids.has(id)))
    if (dependencies.size === 0) enqueue([changeset.createdAt, changeset.changesetId])
    remaining.set(changeset.changesetId, dependencies)
  }
  const order: string[] = []
  for (let next = ready.shift(); next; next = ready.shift()) {
    const id = next[1]
    order.push(id)
    for (const changeset of changesets) {
      const dependencies = remaining.get(changeset.changesetId)!
      if (dependencies.delete(id) && dependencies.size === 0) {
        enqueue([changeset.createdAt, changeset.changesetId])
      }
    }
  }
  const cycles: string[][] = []
  const seen = new Set<string>()
  const visit = (id: string, stack: string[]) => {
    const start = stack.indexOf(id)
    if (start >= 0) {
      const cycle = stack.slice(start).sort(compareText)
      if (!cycles.some((known) => compareLists(known, cycle) === 0)) cycles.push(cycle)
      return
    }
    if (seen.has(id)) return
    seen.add(id)
    stack.push(id)
    for (const dependency of [...(remaining.get(id) ?? [])].sort(compareText)) {
      visit(dependency, stack)
    }
    stack.pop()
  }
  for (const changeset of changesets) visit(changeset.changesetId, [])
  cycles.sort(compareLists)
  return { order, cycles }
}
