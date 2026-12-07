/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { getDb } from "./schema"
import {
  deleteSessionPrObservation,
  getSessionPrObservation,
  listSessionPrObservations,
  listSessionPrObservationsByProject,
  recordSessionPrObservation,
  setSessionPrFeedback,
  type SessionPrObservationRow,
} from "./session-pr-observations"

const row = (sessionId: string, projectId = "p1"): SessionPrObservationRow => ({
  id: sessionId,
  sessionId,
  projectId,
  prUrl: `https://github.com/o/n/pull/${sessionId.length}`,
  branch: `thread/${sessionId}`,
  repo: "o/n",
  facts: {} as SessionPrObservationRow["facts"],
  derivedStatus: "pr_open",
  lastNudgeSignature: {} as SessionPrObservationRow["lastNudgeSignature"],
  observedAt: 1,
  updatedAt: 1,
})

beforeEach(async () => {
  await getDb().sessionPrObservations.clear()
})

describe("session PR observations", () => {
  it("records, reads, lists by workspace and deletes", async () => {
    await recordSessionPrObservation(row("t1"))
    await recordSessionPrObservation(row("t2"))
    await recordSessionPrObservation(row("t3", "p2"))
    await recordSessionPrObservation({ ...row("t1"), derivedStatus: "approved" })

    expect((await getSessionPrObservation("t1"))?.derivedStatus).toBe("approved")
    expect((await listSessionPrObservationsByProject("p1")).map((r) => r.id).sort()).toEqual([
      "t1",
      "t2",
    ])
    await deleteSessionPrObservation("t1")
    expect(await getSessionPrObservation("t1")).toBeUndefined()
  })

  it("lists every row and holds, replaces and clears pending feedback", async () => {
    await recordSessionPrObservation(row("t1"))
    await recordSessionPrObservation(row("t2", "p2"))
    expect((await listSessionPrObservations()).map((r) => r.id).sort()).toEqual(["t1", "t2"])

    const feedback = { key: "ci:u", category: "ci" as const, message: "CI failed", at: 2 }
    await setSessionPrFeedback("t1", feedback)
    expect((await getSessionPrObservation("t1"))?.pendingFeedback).toEqual(feedback)
    await setSessionPrFeedback("t1", { ...feedback, key: "review:u", category: "review", at: 3 })
    expect((await getSessionPrObservation("t1"))?.pendingFeedback?.category).toBe("review")
    await setSessionPrFeedback("t1", null)
    expect(await getSessionPrObservation("t1")).not.toHaveProperty("pendingFeedback")

    // Feedback for a conversation that was never observed is not invented.
    await setSessionPrFeedback("nobody", feedback)
    expect(await getSessionPrObservation("nobody")).toBeUndefined()
  })
})
