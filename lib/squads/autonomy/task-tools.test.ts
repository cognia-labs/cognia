import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"

import { createSquadPlanDesk } from "./desk"
import {
  isSquadTaskTool,
  runSquadTaskTool,
  SQUAD_TASK_TOOL_NAMES,
  SQUAD_TASK_TOOLS,
} from "./task-tools"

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

const ada = { id: "ada", name: "Ada", taskId: "a" }
const bo = { id: "bo", name: "Bo", taskId: "b" }

function setup(attended = true) {
  const board = new Map(
    [
      task("a", { status: "in_progress", assignedTo: "ada", tags: ["research"] }),
      task("b", { status: "in_progress", assignedTo: "bo" }),
      task("c", { dependencies: ["b"] }),
      task("d", { assignedTo: "ada" }),
      task("gone", { status: "cancelled" }),
    ].map((row) => [row.id, row])
  )
  const desk = createSquadPlanDesk({
    runId: "run-1",
    teamId: "team-1",
    readTasks: () => [...board.values()],
    readMembers: () => [ada, bo],
    writer: {
      addTask: (input) => {
        const row = task("new", input as Partial<AgentTeamTask>)
        board.set(row.id, row)
        return row
      },
      updateTask: (id, updates) => void board.set(id, { ...board.get(id)!, ...updates }),
      addMessage: () => undefined,
    },
    budget: () => ({ used: 1_200, limit: 50_000 }),
    notifier: { notify: () => undefined },
    attended,
    signal: new AbortController().signal,
    review: () => new Promise(() => undefined),
    storedReviews: async () => [],
  })
  const told: string[] = []
  let reachable = true
  const run = (
    name: keyof typeof SQUAD_TASK_TOOL_NAMES,
    args: Record<string, unknown>,
    member = ada
  ) =>
    runSquadTaskTool(SQUAD_TASK_TOOL_NAMES[name], args, member, desk, {
      tell: async (toId, text) => {
        told.push(`${toId}: ${text}`)
        return reachable
      },
    })
  return { board, desk, run, told, unreachable: () => void (reachable = false) }
}

it("offers one entry per tool name", () => {
  expect(SQUAD_TASK_TOOLS.map((entry) => entry.name).sort()).toEqual(
    Object.values(SQUAD_TASK_TOOL_NAMES).sort()
  )
  expect(isSquadTaskTool("task_claim")).toBe(true)
  expect(isSquadTaskTool("task_get")).toBe(false)
})

it("shows the plan as one line per task, from the reader's side", async () => {
  const { desk, run } = setup()
  await run("handOver", { taskId: "d", to: "Bo" })
  expect(await run("listTasks", {}, bo)).toBe(
    [
      `Plan ${desk.planVersion()} · 1200 of 50000 tokens used`,
      "[a] Task a · running · Ada",
      "[b] Task b · running · yours",
      "[c] Task c · open · waits for b",
      "[d] Task d · open · Ada · offered to you by Ada",
      "Members: Ada [ada], Bo [bo]",
    ].join("\n")
  )
})

it("lets one member take a task and tells the next one who holds it", async () => {
  const { board, run } = setup()
  expect(await run("claimTask", { taskId: "c" }, bo)).toContain('"Task c" is yours')
  expect(board.get("c")).toMatchObject({ status: "claimed", claimedBy: "bo" })
  expect(await run("claimTask", { taskId: "c" })).toContain("Bo holds it")
  expect(await run("claimTask", { taskId: "b" })).toContain("already started")
  expect(await run("claimTask", { taskId: "zz" })).toContain("no such task")
  expect(await run("claimTask", {})).toContain("requires a `taskId`")
})

it("hands a task over once the other member accepts", async () => {
  const { board, run, told } = setup()
  expect(await run("handOver", { taskId: "d", to: "bo", note: "you know the API" })).toContain(
    "Offered to Bo"
  )
  expect(told).toEqual([
    'bo: Ada offers you the task "Task d" [d]: you know the API\nAnswer with task_answer_handover.',
  ])
  expect(await run("answerHandover", { taskId: "d", accept: true })).toContain("nobody is offering")
  expect(await run("answerHandover", { taskId: "d" }, bo)).toContain("requires `accept`")
  expect(await run("answerHandover", { taskId: "d", accept: true }, bo)).toContain("is yours")
  expect(board.get("d")).toMatchObject({ claimedBy: "bo", offer: undefined })
})

it("takes an offer back when nobody would answer it", async () => {
  const { board, run, unreachable } = setup()
  unreachable()
  expect(await run("handOver", { taskId: "d", to: "bo" })).toContain("nobody would answer")
  expect(board.get("d")).toMatchObject({ assignedTo: "ada", offer: undefined })
  expect(await run("handOver", { taskId: "d", to: "ada" })).toContain("no other member")
  expect(await run("handOver", { taskId: "d" })).toContain("open for anyone")
  expect(board.get("d")!.assignedTo).toBeUndefined()
  expect(await run("handOver", { taskId: "d" })).toContain("Claim it first")
})

describe("task_change_plan", () => {
  const add = [{ title: "Extra", description: "Do it", dependsOn: ["b"] }]

  it("applies, waits, declines and refuses in words the member can act on", async () => {
    const { desk, run } = setup()
    const request = { planVersion: desk.planVersion(), reason: "more to do", add, drop: ["c"] }
    expect(await run("changePlan", request, bo)).toBe(
      `Done. Plan ${desk.planVersion()} · added [new] Extra · dropped Task c`
    )
    const stale = await run("changePlan", request, bo)
    expect(stale).toContain("the plan changed since you read it")
    expect(stale).toContain(`Plan ${desk.planVersion()}`)

    const writes = {
      planVersion: desk.planVersion(),
      reason: "needs a fix",
      add: [{ title: "Fix", description: "Fix it", access: "write" }],
    }
    expect(await run("changePlan", writes)).toContain("A person decides")

    const alone = setup(false)
    expect(
      await alone.run("changePlan", { ...writes, planVersion: alone.desk.planVersion() })
    ).toContain("nobody can approve")
  })
})
