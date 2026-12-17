/**
 * The TypeScript half of the lifecycle parity: the same fixture cases the
 * crate's `lifecycle_contract` tests run against the Rust rules
 * (`crates/cognia-task-workspace/src/{changeset,integration}.rs`) run here
 * against the remote host's rules. A rule changed on one side only fails one
 * of the two suites.
 */

import LIFECYCLE from "@/protocol/scm-changeset-lifecycle.json"
import { isSensitiveResourcePath } from "@/lib/task-workspace/run-changes"

import type {
  AgentChangeset,
  ChangesetCheck,
  ChangesetReviewVerdict,
  ChangesetState,
  EligibilityGap,
  IntegrationState,
} from "../types"
import {
  CHANGESET_STATES,
  CHECK_LOG_TAIL_CHARS,
  INTEGRATION_STATES,
  MAX_INTEGRATION_ATTEMPTS,
  capCheckLog,
  changesetEligibilityGaps,
  changesetTransitionAllowed,
  checkGaps,
  dependencyOrder,
  integrationOperationAllowed,
  preparableChangesetState,
  recaptureAllowed,
  reviewRecordable,
  stateAfterReview,
  type IntegrationOperation,
} from "./lifecycle"

// The TypeScript unions must list exactly the protocol's states.
const ALL_CHANGESET_STATES: Record<ChangesetState, true> = {
  draft: true,
  ready: true,
  approved: true,
  changesRequested: true,
  queued: true,
  integrating: true,
  merged: true,
  conflicted: true,
  failed: true,
  rolledBack: true,
  abandoned: true,
}
const ALL_INTEGRATION_STATES: Record<IntegrationState, true> = {
  planned: true,
  preparing: true,
  prepared: true,
  publishing: true,
  published: true,
  stale: true,
  conflicted: true,
  failed: true,
  aborted: true,
  interrupted: true,
  rolledBack: true,
}

describe("the remote lifecycle reads the protocol", () => {
  it("names every state of the TypeScript unions, once", () => {
    expect([...CHANGESET_STATES].sort()).toEqual(Object.keys(ALL_CHANGESET_STATES).sort())
    expect([...INTEGRATION_STATES].sort()).toEqual(Object.keys(ALL_INTEGRATION_STATES).sort())
  })

  it("allows exactly the protocol's transitions", () => {
    const table = LIFECYCLE.changesetTransitions as Record<string, string[]>
    for (const from of CHANGESET_STATES) {
      for (const to of CHANGESET_STATES) {
        expect([from, to, changesetTransitionAllowed(from, to)]).toEqual([
          from,
          to,
          table[from].includes(to),
        ])
      }
    }
    // Spot checks that pin the table's meaning, not only its echo.
    expect(changesetTransitionAllowed("approved", "merged")).toBe(true)
    expect(changesetTransitionAllowed("merged", "draft")).toBe(false)
    expect(changesetTransitionAllowed("abandoned", "draft")).toBe(false)
  })

  it("re-captures, records reviews and maps verdicts as the protocol says", () => {
    for (const state of CHANGESET_STATES) {
      expect(recaptureAllowed(state)).toBe(LIFECYCLE.recapturableStates.includes(state))
      expect(reviewRecordable(state)).toBe(LIFECYCLE.reviewRecordableStates.includes(state))
      expect(preparableChangesetState(state)).toBe(
        LIFECYCLE.integration.prepareChangesetStates.includes(state)
      )
    }
    for (const [verdict, state] of Object.entries(LIFECYCLE.stateAfterReview)) {
      expect(stateAfterReview(verdict as ChangesetReviewVerdict)).toBe(state)
    }
    expect(MAX_INTEGRATION_ATTEMPTS).toBe(3)
  })

  it("guards integration operations by the protocol's states", () => {
    const operations = LIFECYCLE.integration.operationStates as Record<string, string[]>
    for (const [operation, states] of Object.entries(operations)) {
      for (const state of INTEGRATION_STATES) {
        expect(integrationOperationAllowed(operation as IntegrationOperation, state)).toBe(
          states.includes(state)
        )
      }
    }
  })

  it("runs every eligibility fixture the Rust suite runs", () => {
    const { base, cases } = LIFECYCLE.eligibility
    expect(cases.length).toBeGreaterThan(0)
    for (const fixture of cases) {
      const changeset = { ...base, ...fixture.patch } as unknown as AgentChangeset
      expect([fixture.name, changesetEligibilityGaps(changeset)]).toEqual([
        fixture.name,
        fixture.gaps as EligibilityGap[],
      ])
    }
  })

  it("runs every check-gap fixture the Rust suite runs", () => {
    for (const fixture of LIFECYCLE.checkGaps.cases) {
      expect([
        fixture.name,
        checkGaps(fixture.checks as ChangesetCheck[], fixture.sha, fixture.required),
      ]).toEqual([fixture.name, fixture.gaps as EligibilityGap[]])
    }
  })

  it("runs every dependency-order fixture the Rust suite runs", () => {
    for (const fixture of LIFECYCLE.dependencyOrder.cases) {
      expect([fixture.name, dependencyOrder(fixture.changesets)]).toEqual([
        fixture.name,
        { order: fixture.order, cycles: fixture.cycles },
      ])
    }
  })

  it("judges credential-shaped paths as the Rust capture does", () => {
    for (const fixture of LIFECYCLE.sensitivePaths.cases) {
      expect([fixture.path, isSensitiveResourcePath(fixture.path)]).toEqual([
        fixture.path,
        fixture.sensitive,
      ])
    }
  })

  it("keeps a check log's last characters", () => {
    const check: ChangesetCheck = {
      headSha: "h",
      profileId: "unit",
      outcome: "failed",
      tier: null,
      reportDigest: null,
      logTail: `${"a".repeat(10)}${"b".repeat(CHECK_LOG_TAIL_CHARS)}`,
      ranAt: 1,
    }
    expect(capCheckLog(check).logTail).toBe("b".repeat(CHECK_LOG_TAIL_CHARS))
    expect(capCheckLog({ ...check, logTail: "short" }).logTail).toBe("short")
    expect(capCheckLog({ ...check, logTail: null }).logTail).toBeNull()
  })
})
