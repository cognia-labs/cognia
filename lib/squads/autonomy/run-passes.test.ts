import type { AgentTeam, AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

import type { SquadPlanDesk } from "./desk"
import { runSquadPasses, type SquadPassesDeps } from "./run-passes"
import { planVersionOf } from "./task-board"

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

const team = { id: "team-1", name: "Squad", description: "", config: {} } as unknown as AgentTeam

type Board = Map<string, AgentTeamTask>

/** Runs a pass as the engine and the dispatch node do: in graph order, on the live board. */
function setup(
  tasks: AgentTeamTask[],
  options: { whileRunning?: (taskId: string, board: Board) => void } = {}
) {
  const board: Board = new Map(tasks.map((row) => [row.id, row]))
  const waiting: Array<() => void> = []
  const open = new Set<Promise<void>>()
  const desk: SquadPlanDesk = {
    tasks: () => [...board.values()],
    unmetDependencies: (row) =>
      row.dependencies.filter((id) => board.has(id) && board.get(id)!.status !== "completed"),
    planVersion: () => planVersionOf([...board.values()]),
    members: () => [],
    budget: () => ({ used: 0, limit: 0 }),
    move: () => ({ ok: false, reason: "not_found" }),
    propose: async () => ({ status: "refused", issues: [] }),
    waiting: () => open.size,
    nextAnswer: async () => void (await Promise.race(open)),
    resume: async () => undefined,
  }
  const passes: string[][] = []
  const controller = new AbortController()
  const deps: SquadPassesDeps = {
    teamCtx: { team, blockedByCancelledTaskIds: new Set() },
    desk,
    initialConcurrency: 2,
    signal: controller.signal,
    runWave: async (workflow: VisualWorkflow) => {
      const ids = workflow.nodes.map((node) => node.id)
      const done: string[] = []
      for (let left = [...ids], before = -1; left.length !== before;) {
        before = left.length
        for (const id of left) {
          const upstream = workflow.edges.filter((e) => e.target === id).map((e) => e.source)
          if (upstream.some((source) => left.includes(source))) continue
          left = left.filter((other) => other !== id)
          const row = board.get(id)!
          if (row.status === "cancelled" || desk.unmetDependencies(row).length > 0) continue
          options.whileRunning?.(id, board)
          board.set(id, { ...board.get(id)!, status: "completed" })
          done.push(id)
        }
      }
      passes.push(done)
      return { runId: "run-1", status: "succeeded" as const }
    },
  }
  const ask = () => {
    const wait = new Promise<void>((resolve) => void waiting.push(resolve)).then(
      () => void open.delete(wait)
    )
    open.add(wait)
  }
  return { board, passes, deps, controller, ask, answer: () => waiting.shift()!() }
}

it("runs the whole plan in one pass when nobody changes it", async () => {
  const { deps, passes } = setup([task("a"), task("b", { dependencies: ["a"] })])
  expect(await runSquadPasses(deps)).toMatchObject({ status: "succeeded", waves: 1 })
  expect(passes).toEqual([["a", "b"]])
})

it("puts off a task that now waits for a new one, and runs both next", async () => {
  const { deps, passes } = setup([task("a"), task("b", { dependencies: ["a"] })], {
    whileRunning: (id, board) => {
      if (id !== "a") return
      board.set("n", task("n"))
      board.set("b", { ...board.get("b")!, dependencies: ["a", "n"] })
    },
  })
  expect(await runSquadPasses(deps)).toMatchObject({ status: "succeeded", waves: 2 })
  expect(passes).toEqual([["a"], ["n", "b"]])
})

it("leaves out what a cancelled task blocks and names it for the run's outcome", async () => {
  const { deps, passes } = setup([
    task("a", { status: "cancelled" }),
    task("b", { dependencies: ["a"] }),
    task("c", { dependencies: ["b"] }),
    task("d"),
  ])
  expect(await runSquadPasses(deps)).toMatchObject({ status: "succeeded" })
  expect(passes).toEqual([["d"]])
  expect([...deps.teamCtx.blockedByCancelledTaskIds!]).toEqual(["b", "c"])
})

it("never starts a task the leg leaves alone, nor blames a cancelled one for it", async () => {
  const { deps, passes } = setup(
    [task("a"), task("held"), task("b", { dependencies: ["a", "held"] })],
    { whileRunning: (id, board) => void (id === "a" && board.set("n", task("n"))) }
  )
  const alone = new Set(["held", "b"])
  expect(await runSquadPasses({ ...deps, taskFilter: (row) => !alone.has(row.id) })).toMatchObject({
    status: "succeeded",
  })
  expect(passes).toEqual([["a"], ["n"]])
  expect([...deps.teamCtx.blockedByCancelledTaskIds!]).toEqual([])
})

it("waits for a plan change a person has not answered, then runs what it added", async () => {
  const { deps, board, passes, ask, answer } = setup([task("a")])
  ask()
  const run = runSquadPasses(deps)
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(passes).toEqual([["a"]])
  board.set("n", task("n"))
  answer()
  expect(await run).toMatchObject({ status: "succeeded", waves: 2 })
  expect(passes).toEqual([["a"], ["n"]])
})

it("stops waiting when the run is stopped", async () => {
  const { deps, ask, controller } = setup([task("a")])
  ask()
  const run = runSquadPasses(deps)
  await new Promise((resolve) => setTimeout(resolve, 5))
  controller.abort(new Error("paused"))
  expect(await run).toMatchObject({ status: "cancelled" })
})

it("fails instead of repeating a pass that started nothing", async () => {
  const { deps } = setup([task("a")])
  const runWave = jest.fn(async () => ({ runId: "run-1", status: "succeeded" as const }))
  const result = await runSquadPasses({ ...deps, runWave })
  expect(result).toMatchObject({ status: "failed", error: { message: "no task could start: a" } })
  expect(runWave).toHaveBeenCalledTimes(1)
})

it("ends with a failed pass and with a plan that cannot run", async () => {
  const { deps } = setup([task("a")])
  expect(
    await runSquadPasses({
      ...deps,
      runWave: async () => ({ runId: "run-1", status: "failed", error: { message: "boom" } }),
    })
  ).toMatchObject({ status: "failed", waves: 1, error: { message: "boom" } })

  const circle = setup([task("a", { dependencies: ["b"] }), task("b", { dependencies: ["a"] })])
  expect(await runSquadPasses(circle.deps)).toMatchObject({ status: "failed", waves: 0 })
})

it("accepts dependencies finished outside the run", async () => {
  const { deps } = setup([task("a", { dependencies: ["earlier"] })])
  expect(await runSquadPasses(deps)).toMatchObject({ status: "failed" })
  expect(
    await runSquadPasses({ ...deps, satisfiedDependencyIds: new Set(["earlier"]) })
  ).toMatchObject({ status: "succeeded" })
})
