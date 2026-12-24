import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import type { SquadPlanChangeTask } from "@cognia/plugin-contract/types/execution/run"

import {
  applyPlanChange,
  isPlanChangeApplied,
  MAX_ADDED_TASKS_PER_CHANGE,
  MAX_RUN_TASKS,
  planChange,
  planChangeRequest,
  type PlanChangeResult,
  type PlanScope,
} from "./plan-change"
import { planVersionOf } from "./task-board"

function task(id: string, over: Partial<AgentTeamTask> = {}): AgentTeamTask {
  return {
    id,
    teamId: "team-1",
    title: `Task ${id}`,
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

const added = (title: string, over: Partial<SquadPlanChangeTask> = {}): SquadPlanChangeTask => ({
  title,
  description: `Do ${title}`,
  dependsOn: [],
  blocks: [],
  access: "write",
  ...over,
})

/** a is done, b runs, c waits for b, d waits for c. */
const plan = [
  task("a", { status: "completed", startedAt: new Date(1) }),
  task("b", { status: "in_progress", dependencies: ["a"], startedAt: new Date(2) }),
  task("c", { dependencies: ["b"] }),
  task("d", { dependencies: ["c"] }),
]

const scope = (over: Partial<PlanScope> = {}): PlanScope => ({
  tasks: plan,
  memberId: "ada",
  memberAccess: "write",
  budget: { used: 1_000, limit: 100_000 },
  ...over,
})

const change = (
  add: SquadPlanChangeTask[],
  drop: string[] = [],
  over: Partial<PlanScope> = {}
): PlanChangeResult => planChange({ reason: "found more work", add, drop }, scope(over))

const issuesOf = (result: PlanChangeResult) => (result.ok ? [] : result.issues.join("; "))

/** Applies onto a plain board, so the test reads what a member would see next. */
function apply(result: PlanChangeResult, tasks = plan) {
  if (!result.ok) throw new Error(result.issues.join("; "))
  const board = new Map(tasks.map((row) => [row.id, row]))
  const created = applyPlanChange(
    { runId: "run-1", teamId: "team-1", changeId: "chg-1", change: result.resolved, tasks },
    {
      addTask: (input) => {
        const row = task(`new-${board.size}`, input as Partial<AgentTeamTask>)
        board.set(row.id, row)
        return row
      },
      updateTask: (id, updates) => void board.set(id, { ...board.get(id)!, ...updates }),
    }
  )
  return { board, created }
}

describe("planChange", () => {
  it("adds tasks between existing ones, by id or title, and between each other", () => {
    const { board, created } = apply(
      change([
        added("Check", { dependsOn: ["Fix"], blocks: ["Task d"] }),
        added("Fix", { dependsOn: ["b"], expectedOutput: "a patch", stage: "Build" }),
      ])
    )
    const [fix, check] = created
    expect(fix).toMatchObject({ title: "Fix", dependencies: ["b"], stage: "Build" })
    expect(check).toMatchObject({ title: "Check", dependencies: [fix!.id] })
    expect(board.get("d")!.dependencies).toEqual(["c", check!.id])
    expect(fix!.metadata).toMatchObject({ addedByRunId: "run-1", access: "write" })
    expect(isPlanChangeApplied([...board.values()], "chg-1")).toBe(true)
    expect(isPlanChangeApplied(plan, "chg-1")).toBe(false)
  })

  it("replaces a task others wait for", () => {
    expect(issuesOf(change([], ["c"]))).toContain('"Task d" waits for "Task c"')
    const { board, created } = apply(change([added("Other way", { blocks: ["d"] })], ["c"]))
    expect(board.get("c")).toMatchObject({ status: "cancelled" })
    expect(board.get("d")!.dependencies).toEqual([created[0]!.id])
  })

  it("drops a task nothing waits for", () => {
    const { board, created } = apply(change([], ["Task d"]))
    expect(created).toEqual([])
    expect(board.get("d")).toMatchObject({ status: "cancelled" })
    expect(isPlanChangeApplied([...board.values()], "chg-1")).toBe(true)
  })

  it("refuses work that started, is held by another member, or is unknown", () => {
    expect(issuesOf(change([], ["b"]))).toContain("already started")
    expect(issuesOf(change([], ["zz"]))).toContain("no task of this run")
    const held = [task("x", { status: "claimed", claimedBy: "bo" })]
    expect(issuesOf(change([], ["x"], { tasks: held }))).toContain("held by another member")
    expect(change([], ["x"], { tasks: held, memberId: "bo" }).ok).toBe(true)
    expect(issuesOf(change([added("N", { blocks: ["b"] })]))).toContain("already started")
    expect(issuesOf(change([added("N", { dependsOn: ["zz"] })]))).toContain("no task of this run")
  })

  it("refuses circles, repeats, an empty change and more than a plan holds", () => {
    expect(issuesOf(change([added("N", { dependsOn: ["d"], blocks: ["c"] })]))).toContain(
      "in a circle"
    )
    expect(issuesOf(change([added("Task c")]))).toContain("already has a task called")
    expect(issuesOf(change([]))).toContain("empty")
    const many = Array.from({ length: MAX_ADDED_TASKS_PER_CHANGE + 1 }, (_, i) => added(`N${i}`))
    expect(issuesOf(change(many))).toContain("at a time")
    const full = Array.from({ length: MAX_RUN_TASKS }, (_, i) => task(`t${i}`))
    expect(issuesOf(change([added("N")], [], { tasks: full }))).toContain("holds at most")
    const twins = [task("x", { title: "Same" }), task("y", { title: "Same" })]
    expect(issuesOf(change([], ["Same"], { tasks: twins }))).toContain("use the id")
  })

  it("says when a change goes beyond the budget or the proposer's access", () => {
    const beyond = (result: PlanChangeResult) => (result.ok ? result.change.beyond : result.issues)
    expect(beyond(change([added("N")]))).toEqual([])
    // One task ended for 40 000; four would be open.
    expect(beyond(change([added("N")], [], { budget: { used: 40_000, limit: 100_000 } }))).toEqual([
      "budget",
    ])
    expect(beyond(change([], ["d"], { budget: { used: 90_000, limit: 100_000 } }))).toEqual([])
    expect(beyond(change([added("N")], [], { memberAccess: "read" }))).toEqual(["write_access"])
    expect(beyond(change([added("N", { access: "read" })], [], { memberAccess: "read" }))).toEqual(
      []
    )
  })

  it("has nothing to estimate from before a task ended", () => {
    const fresh = [task("a", { status: "in_progress", startedAt: new Date(1) })]
    const result = change([added("N")], [], {
      tasks: fresh,
      budget: { used: 90_000, limit: 100_000 },
    })
    expect(result).toMatchObject({ ok: true, change: { beyond: [] } })
  })
})

describe("planChangeRequest", () => {
  const request = {
    planVersion: planVersionOf(plan),
    reason: "found more work",
    add: [{ title: "N", description: "Do N" }],
  }

  it("gives new tasks the proposer's access unless the request says otherwise", () => {
    expect(planChangeRequest(request, scope({ memberAccess: "read" }))).toMatchObject({
      ok: true,
      change: { add: [{ access: "read", dependsOn: [], blocks: [] }], drop: [], beyond: [] },
    })
  })

  it("refuses a request made on a plan that changed since", () => {
    const grown = [...plan, task("e")]
    expect(planChangeRequest(request, scope({ tasks: grown }))).toMatchObject({
      ok: false,
      stale: true,
    })
    expect(
      planChangeRequest({ ...request, planVersion: planVersionOf(grown) }, scope({ tasks: grown }))
        .ok
    ).toBe(true)
  })

  it("names what is malformed", () => {
    expect(issuesOf(planChangeRequest({ ...request, reason: " " }, scope()))).toContain("reason")
    expect(issuesOf(planChangeRequest({ ...request, add: [{ title: "N" }] }, scope()))).toContain(
      "add.0.description"
    )
  })
})
