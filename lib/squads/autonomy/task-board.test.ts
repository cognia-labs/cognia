import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"

import {
  answerOffer,
  claimTask,
  giveTask,
  holderOf,
  offerTask,
  planVersionOf,
  releaseTask,
  type TaskMove,
} from "./task-board"

function task(id: string, over: Partial<AgentTeamTask> = {}): AgentTeamTask {
  return {
    id,
    teamId: "team-1",
    title: id,
    description: "",
    status: "pending",
    priority: "normal",
    dependencies: [],
    tags: [],
    createdAt: new Date(0),
    order: 0,
    ...over,
  }
}

const applied = (row: AgentTeamTask, move: TaskMove): AgentTeamTask => {
  if (!move.ok) throw new Error(`refused: ${move.reason}`)
  return { ...row, ...move.patch }
}

describe("claimTask", () => {
  it("gives a free task to the member, waiting or not", () => {
    const free = task("a", { dependencies: ["b"] })
    const taken = applied(free, claimTask([free], "a", "ada"))
    expect(taken).toMatchObject({ status: "claimed", claimedBy: "ada", assignedTo: "ada" })
    // The second to ask reads the row the first one wrote.
    expect(claimTask([taken], "a", "bo")).toEqual({
      ok: false,
      reason: "held_by_other",
      holderId: "ada",
    })
    expect(claimTask([taken], "a", "ada")).toMatchObject({ ok: true })
  })

  it("leaves planned, started and finished tasks alone", () => {
    expect(claimTask([task("a", { assignedTo: "ada" })], "a", "bo")).toMatchObject({
      reason: "held_by_other",
    })
    for (const status of ["in_progress", "review", "completed", "cancelled", "failed"] as const)
      expect(claimTask([task("a", { status })], "a", "bo")).toEqual({
        ok: false,
        reason: "already_started",
      })
    expect(claimTask([], "a", "bo")).toEqual({ ok: false, reason: "not_found" })
  })

  it("lets a member hold one claim at a time", () => {
    const held = task("a", { status: "claimed", claimedBy: "ada", assignedTo: "ada" })
    expect(claimTask([held, task("b")], "b", "ada")).toEqual({
      ok: false,
      reason: "holds_another",
      taskId: "a",
    })
    expect(claimTask([{ ...held, status: "in_progress" }, task("b")], "b", "ada").ok).toBe(true)
  })
})

describe("handing a task over", () => {
  const mine = task("a", { status: "claimed", claimedBy: "ada", assignedTo: "ada" })
  const offer = { taskId: "a", fromId: "ada", toId: "bo" }

  it("moves the task only when the other member accepts", () => {
    const offered = applied(mine, offerTask([mine], offer))
    expect(holderOf(offered)).toBe("ada")
    expect(offered.offer).toEqual({ fromId: "ada", toId: "bo" })
    const answer = { taskId: "a", memberId: "bo" }
    const accepted = applied(offered, answerOffer([offered], { ...answer, accept: true }))
    expect(accepted).toMatchObject({ claimedBy: "bo", assignedTo: "bo", offer: undefined })
    const declined = applied(offered, answerOffer([offered], { ...answer, accept: false }))
    expect(declined).toMatchObject({ claimedBy: "ada", offer: undefined })
  })

  it("lets only the holder offer and only the named member answer", () => {
    expect(offerTask([mine], { ...offer, fromId: "cy" })).toEqual({
      ok: false,
      reason: "not_holder",
      holderId: "ada",
    })
    const offered = applied(mine, offerTask([mine], offer))
    const answer = { taskId: "a", accept: true }
    expect(answerOffer([offered], { ...answer, memberId: "cy" })).toMatchObject({
      reason: "no_offer",
    })
    expect(answerOffer([mine], { ...answer, memberId: "bo" })).toMatchObject({
      reason: "no_offer",
    })
  })

  it("ends with the task's start", () => {
    const offered = applied(mine, offerTask([mine], offer))
    const started = { ...offered, status: "in_progress" as const }
    expect(answerOffer([started], { taskId: "a", memberId: "bo", accept: true })).toEqual({
      ok: false,
      reason: "already_started",
    })
  })

  it("puts a task back for anyone", () => {
    expect(applied(mine, releaseTask([mine], "a", "ada"))).toMatchObject({
      status: "pending",
      claimedBy: undefined,
      assignedTo: undefined,
    })
    expect(releaseTask([mine], "a", "bo")).toMatchObject({ reason: "not_holder" })
  })
})

it("lets a person assign a task over a claim and an offer", () => {
  const held = task("a", {
    status: "claimed",
    claimedBy: "ada",
    offer: { fromId: "ada", toId: "bo" },
  })
  const given = applied(held, giveTask([held], "a", "cy"))
  expect(given).toMatchObject({ status: "pending", assignedTo: "cy", offer: undefined })
  expect(holderOf(given)).toBe("cy")
  expect(giveTask([task("a", { status: "in_progress" })], "a", "cy")).toMatchObject({
    reason: "already_started",
  })
})

describe("planVersionOf", () => {
  const plan = [task("a"), task("b", { dependencies: ["a"] })]

  it("changes with the tasks and their dependencies, not with progress", () => {
    const version = planVersionOf(plan)
    expect(planVersionOf([{ ...plan[0]!, status: "completed" }, plan[1]!])).toBe(version)
    expect(planVersionOf([plan[1]!, plan[0]!])).toBe(version)
    expect(planVersionOf([...plan, task("c")])).not.toBe(version)
    expect(planVersionOf([plan[0]!, { ...plan[1]!, dependencies: [] }])).not.toBe(version)
    expect(planVersionOf([plan[0]!, { ...plan[1]!, status: "cancelled" }])).not.toBe(version)
  })
})
