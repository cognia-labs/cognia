/** @jest-environment jsdom */
import { renderHook, waitFor } from "@testing-library/react"

import { liveAttentionCount, projectAttention } from "@/lib/attention/project"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"
import {
  listPendingSquadReviews,
  projectPendingSquadReviews,
  squadRunIdFromExecutionRunId,
  usePendingSquadReviews,
} from "./use-pending-squad-reviews"

function interrupt(over: Partial<ExecutionRunInterrupt>): ExecutionRunInterrupt {
  return {
    id: `i-${Math.random()}`,
    runId: "execution:team:run_a",
    type: "plan_approval",
    status: "pending",
    title: "plan",
    expiresAt: 10_000,
    createdAt: 1_000,
    reviewKind: "plan",
    ...over,
  }
}

describe("projectPendingSquadReviews", () => {
  it("keeps only pending Squad reviews whose run names a team, newest first", () => {
    const teamIdByRunId = new Map([
      ["run_a", "team-a"],
      ["run_b", "team-b"],
    ])
    const rows = projectPendingSquadReviews(
      [
        interrupt({ id: "old", createdAt: 1 }),
        interrupt({
          id: "new",
          createdAt: 5,
          runId: "execution:team:run_b",
          reviewKind: "replan",
          planChange: {
            id: "c",
            byId: "w1",
            byName: "Ann",
            reason: "",
            add: [],
            drop: [],
            beyond: [],
          },
        }),
        interrupt({ id: "settled", status: "approved" }),
        interrupt({ id: "tool", reviewKind: undefined, type: "tool_approval" }),
        interrupt({ id: "orphan", runId: "execution:team:run_zzz" }),
        interrupt({ id: "not-a-team", runId: "execution:bot:run_a" }),
      ],
      teamIdByRunId,
      2_000
    )
    expect(rows.map((row) => row.interruptId)).toEqual(["new", "old"])
    expect(rows[0]).toMatchObject({
      teamId: "team-b",
      runId: "run_b",
      executionRunId: "execution:team:run_b",
      kind: "replan",
      askedBy: "Ann",
      status: "open",
    })
    expect(rows[1]).not.toHaveProperty("askedBy")
  })

  it.each([
    ["before the deadline", "plan_approval", 9_999, 1],
    ["at the deadline", "plan_approval", 10_000, 0],
    ["a budget question past it", "squad_budget", 20_000, 0],
    ["a handoff past its due time", "human_handoff", 20_000, 1],
    ["a delivery decision past its due time", "delivery_decision", 20_000, 1],
  ] as const)("counts what the attention list counts: %s (O12)", (_case, type, now, expected) => {
    const row = interrupt({ type })
    const reviews = projectPendingSquadReviews([row], new Map([["run_a", "team-a"]]), now)
    const attention = projectAttention(
      {
        chatSessions: {},
        gates: [],
        fleet: { sessions: [], generatedAt: 0 },
        runInterrupts: [row],
      },
      now
    )
    expect(reviews).toHaveLength(expected)
    expect(liveAttentionCount(attention)).toBe(expected)
  })

  it("parses the Squad run id out of the execution run id", () => {
    expect(squadRunIdFromExecutionRunId("execution:team:run_team_1")).toBe("run_team_1")
    expect(squadRunIdFromExecutionRunId("execution:bot:x")).toBeUndefined()
  })
})

describe("listPendingSquadReviews", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it("joins pending interrupts to their Squad through the durable run record", async () => {
    await getDb().agentTeamRuns.add({
      id: "run_a",
      teamId: "team-a",
      objective: "o",
      status: "needs_input",
      priority: 0,
      decisionVersion: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    const expiresAt = Date.now() + 60_000
    await getDb().executionRunInterrupts.bulkAdd([
      interrupt({ id: "i1", expiresAt }),
      interrupt({ id: "i2", status: "denied", expiresAt }),
    ])
    const rows = await listPendingSquadReviews()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ interruptId: "i1", teamId: "team-a", kind: "plan" })
  })

  it("drops a review when its deadline passes, before anything cleans the row up (O12)", async () => {
    await getDb().agentTeamRuns.add({
      id: "run_a",
      teamId: "team-a",
      objective: "o",
      status: "needs_input",
      priority: 0,
      decisionVersion: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    await getDb().executionRunInterrupts.add(
      interrupt({ id: "lapsing", expiresAt: Date.now() + 400 })
    )
    const { result } = renderHook(() => usePendingSquadReviews())
    await waitFor(() => expect(result.current).toHaveLength(1))
    await waitFor(() => expect(result.current).toHaveLength(0))
    // The record stays as it is: it is history, not something to answer.
    expect(await getDb().executionRunInterrupts.get("lapsing")).toMatchObject({ status: "pending" })
  })

  it("returns nothing when no review is pending", async () => {
    expect(await listPendingSquadReviews()).toEqual([])
  })
})
