import type { AgentTaskStatus } from "@/types/agent/agent-task"
import {
  allowedAgentTaskMoves,
  deriveDependencyStatus,
  guardAgentTaskMove,
  isAgentTaskVerdictMove,
  type AgentTaskMoveDenial,
} from "./state-machine"

describe("single-Agent task state machine", () => {
  it("keeps dependency blocking machine-owned", () => {
    expect(guardAgentTaskMove("pending", "blocked")).toEqual({
      allowed: false,
      reason: "dependency-owned",
    })
    expect(guardAgentTaskMove("blocked", "pending")).toEqual({
      allowed: false,
      reason: "dependency-owned",
    })
  })

  it("allows only explicit human-owned board moves", () => {
    expect(allowedAgentTaskMoves("pending")).toEqual(["cancelled"])
    expect(allowedAgentTaskMoves("in_progress")).toEqual(["paused", "cancelled"])
    expect(allowedAgentTaskMoves("blocked")).toEqual(["cancelled"])
    expect(allowedAgentTaskMoves("failed")).toEqual(["pending", "cancelled"])
    expect(allowedAgentTaskMoves("paused")).toEqual(["pending", "cancelled"])
    expect(allowedAgentTaskMoves("completed")).toEqual([])
  })

  it("leaves review only through a verdict on the attempt (ADR-0288)", () => {
    expect(allowedAgentTaskMoves("review")).toEqual([])
    for (const to of ["completed", "failed"] as const) {
      expect(guardAgentTaskMove("review", to)).toEqual({
        allowed: false,
        reason: "verdict-required",
      })
      expect(isAgentTaskVerdictMove("review", to)).toBe(true)
    }
    expect(isAgentTaskVerdictMove("review", "cancelled")).toBe(false)
    expect(isAgentTaskVerdictMove("in_progress", "completed")).toBe(false)
  })

  it("derives blocked and unblocked states from dependency completion", () => {
    expect(deriveDependencyStatus("pending", ["completed", "in_progress"])).toBe("blocked")
    expect(deriveDependencyStatus("blocked", ["completed", "completed"])).toBe("pending")
    expect(deriveDependencyStatus("in_progress", ["failed"])).toBe("in_progress")
  })
})

/**
 * The full transition table. Rows are `from`, columns follow `ALL`; "ok" is
 * allowed, anything else is the denial reason.
 */
describe("guardAgentTaskMove transition table", () => {
  const ALL: AgentTaskStatus[] = [
    "pending",
    "blocked",
    "in_progress",
    "review",
    "paused",
    "completed",
    "failed",
    "cancelled",
  ]
  type Cell = "ok" | AgentTaskMoveDenial
  const D = "dependency-owned"
  const R = "runtime-owned"
  const V = "verdict-required"
  const I = "illegal-transition"
  const TABLE: Record<AgentTaskStatus, Cell[]> = {
    pending: ["ok", D, R, R, I, I, I, "ok"],
    blocked: [D, "ok", D, D, D, D, D, "ok"],
    in_progress: [I, D, "ok", R, "ok", I, I, "ok"],
    review: [I, D, R, "ok", I, V, V, I],
    paused: ["ok", D, R, R, "ok", I, I, "ok"],
    completed: [I, D, R, R, I, "ok", I, I],
    failed: ["ok", D, R, R, I, I, "ok", "ok"],
    cancelled: [I, D, R, R, I, I, I, "ok"],
  }

  it.each(ALL)("matches the row for %s", (from) => {
    const row = ALL.map((to) => {
      const verdict = guardAgentTaskMove(from, to)
      return verdict.allowed ? "ok" : verdict.reason
    })
    expect(row).toEqual(TABLE[from])
  })

  it("lists exactly the allowed targets other than the own column", () => {
    for (const from of ALL) {
      expect(allowedAgentTaskMoves(from)).toEqual(
        ALL.filter((to, index) => to !== from && TABLE[from][index] === "ok")
      )
    }
  })
})
