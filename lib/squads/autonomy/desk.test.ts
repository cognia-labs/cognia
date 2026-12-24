import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import type {
  ExecutionRunInterrupt,
  SquadPlanChange,
} from "@cognia/plugin-contract/types/execution/run"

import type { SquadReviewOutcome } from "../gates/squad-review-gate"
import { createSquadPlanDesk, type SquadPlanDeskDeps } from "./desk"
import { claimTask } from "./task-board"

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

function setup(tasks: AgentTeamTask[], over: Partial<SquadPlanDeskDeps> = {}) {
  const board = new Map(tasks.map((row) => [row.id, row]))
  const said: string[] = []
  const notified: string[] = []
  const reviews: SquadPlanChange[] = []
  const answers: Array<(outcome: SquadReviewOutcome) => void> = []
  let ids = 0
  const desk = createSquadPlanDesk({
    runId: "run-1",
    teamId: "team-1",
    readTasks: () => [...board.values()],
    readMembers: () => [],
    writer: {
      addTask: (input) => {
        const row = task(`new-${board.size}`, input as Partial<AgentTeamTask>)
        board.set(row.id, row)
        return row
      },
      updateTask: (id, updates) => void board.set(id, { ...board.get(id)!, ...updates }),
      addMessage: (input) => void said.push(`${input.senderId}: ${input.content}`),
    },
    budget: () => ({ used: 0, limit: 100_000 }),
    notifier: { notify: (payload) => void notified.push(`${payload.level}: ${payload.title}`) },
    attended: true,
    signal: new AbortController().signal,
    review: (change) => {
      reviews.push(change)
      return new Promise((resolve) => void answers.push(resolve))
    },
    storedReviews: async () => [],
    newId: () => `chg-${(ids += 1)}`,
    ...over,
  })
  return { desk, board, said, notified, reviews, answers }
}

/** ada works on a read-only task, bo on one that may write. */
const working = [
  task("look", {
    status: "in_progress",
    tags: ["research"],
    metadata: { repositoryId: "repo-2" },
  }),
  task("fix", { status: "in_progress" }),
  task("ship", { dependencies: ["fix"] }),
]
const ada = { id: "ada", name: "Ada", taskId: "look" }
const bo = { id: "bo", name: "Bo", taskId: "fix" }

const request = (
  desk: { planVersion(): string },
  add: Array<Record<string, unknown>>,
  drop: string[] = []
) => ({ planVersion: desk.planVersion(), reason: "found more work", add, drop })

const N = { title: "N", description: "Do N" }

describe("a plan change within the limits", () => {
  it("is applied at once and told as the member's message", async () => {
    const { desk, board, said, reviews } = setup(working)
    const answer = await desk.propose(request(desk, [{ ...N, blocks: ["ship"] }]), bo)
    expect(answer).toMatchObject({ status: "applied", added: [{ title: "N" }] })
    expect(board.get("ship")!.dependencies).toEqual(["fix", "new-3"])
    expect(said).toEqual(["bo: found more work\n+ N"])
    expect(reviews).toEqual([])
    expect(desk.waiting()).toBe(0)
    await desk.nextAnswer()
  })

  it("keeps the repository its proposer works in", async () => {
    const { desk, board } = setup(working)
    await desk.propose(request(desk, [{ ...N, access: "read" }]), ada)
    expect(board.get("new-3")!.metadata).toMatchObject({
      repositoryId: "repo-2",
      access: "read",
      planChangeId: "chg-1",
    })
  })

  it("is refused on an outdated plan", async () => {
    const { desk, board } = setup(working)
    const stale = request(desk, [N])
    board.set("late", task("late"))
    expect(await desk.propose(stale, bo)).toMatchObject({ status: "refused" })
  })

  it("reaches the board and the record without personal data", async () => {
    const { desk, board, said } = setup(working)
    const mail = "Write to jane.doe@example.com"
    const answer = await desk.propose(
      request(desk, [
        { title: mail, description: mail },
        { ...N, dependsOn: [mail] },
      ]),
      bo
    )
    expect(answer).toMatchObject({ status: "applied" })
    expect(board.size).toBe(5)
    expect(JSON.stringify([...board.values(), ...said])).not.toContain("jane.doe")
  })
})

describe("a plan change beyond the limits", () => {
  const writes = [{ ...N, access: "write" }]

  it("waits for a person and is applied to the plan of that moment", async () => {
    const { desk, board, notified, reviews, answers } = setup(working)
    expect(await desk.propose(request(desk, writes), ada)).toEqual({
      status: "waiting",
      beyond: ["write_access"],
    })
    expect(reviews[0]).toMatchObject({ id: "chg-1", byName: "Ada", taskId: "look" })
    expect(notified).toEqual(["critical: Plan change awaiting approval"])
    expect(board.size).toBe(3)
    expect(desk.waiting()).toBe(1)
    // One question per member at a time.
    expect(await desk.propose(request(desk, writes), ada)).toMatchObject({ status: "refused" })

    const answered = desk.nextAnswer()
    answers[0]!({ kind: "replan", outcome: "approve" })
    await answered
    expect(desk.waiting()).toBe(0)
    expect(board.get("new-3")).toMatchObject({ title: "N", metadata: { planChangeId: "chg-1" } })
  })

  it("changes nothing when it is declined or when the run stops waiting", async () => {
    const { desk, board, answers } = setup(working)
    await desk.propose(request(desk, writes), ada)
    answers[0]!({ kind: "replan", outcome: "deny" })
    await desk.nextAnswer()
    expect(board.size).toBe(3)

    const stopped = setup(working, { review: () => Promise.reject(new Error("paused")) })
    await stopped.desk.propose(request(stopped.desk, writes), ada)
    await stopped.desk.nextAnswer()
    expect(stopped.board.size).toBe(3)
  })

  it("says so when the plan moved on while it waited", async () => {
    const { desk, board, notified, answers } = setup(working)
    await desk.propose(request(desk, [{ ...N, access: "write", blocks: ["ship"] }]), ada)
    board.set("ship", { ...board.get("ship")!, status: "in_progress" })
    answers[0]!({ kind: "replan", outcome: "approve" })
    await desk.nextAnswer()
    expect(board.size).toBe(3)
    expect(notified).toContain("warn: Plan change not applied")
  })

  it("is declined at once when nobody can be asked", async () => {
    const { desk, reviews } = setup(working, { attended: false })
    expect(await desk.propose(request(desk, writes), ada)).toEqual({
      status: "declined",
      beyond: ["write_access"],
    })
    expect(reviews).toEqual([])
  })
})

describe("resume", () => {
  const stored = (id: string, status: ExecutionRunInterrupt["status"]): ExecutionRunInterrupt =>
    ({
      id: `interrupt-${id}`,
      status,
      planChange: {
        id,
        byId: "ada",
        byName: "Ada",
        taskId: "look",
        reason: "found more work",
        add: [{ ...N, title: `N ${id}`, dependsOn: [], blocks: [], access: "write" }],
        drop: [],
        beyond: ["write_access"],
      },
    }) as unknown as ExecutionRunInterrupt

  it("applies what was approved while the run was down, once, and waits for the rest", async () => {
    const storedReviews = async () => [
      stored("done", "approved"),
      stored("late", "approved"),
      stored("no", "denied"),
      stored("open", "pending"),
    ]
    const { desk, board, reviews } = setup(
      [...working, task("n", { metadata: { planChangeId: "done" } })],
      { storedReviews }
    )
    await desk.resume()
    expect([...board.values()].map((row) => row.title)).toEqual([
      "Task look",
      "Task fix",
      "Task ship",
      "Task n",
      "N late",
    ])
    expect(reviews.map((change) => change.id)).toEqual(["open"])
    expect(desk.waiting()).toBe(1)
  })
})

it("moves a task in one step and reads dependencies live", () => {
  const { desk, board } = setup(working)
  expect(desk.move("ship", (tasks) => claimTask(tasks, "ship", "ada")).ok).toBe(true)
  expect(desk.move("ship", (tasks) => claimTask(tasks, "ship", "bo"))).toMatchObject({
    reason: "held_by_other",
  })
  expect(board.get("ship")!.claimedBy).toBe("ada")

  expect(desk.unmetDependencies(board.get("ship")!)).toEqual(["fix"])
  board.set("fix", { ...board.get("fix")!, status: "review" })
  expect(desk.unmetDependencies(board.get("ship")!)).toEqual([])
  // Finished outside this run.
  expect(desk.unmetDependencies(task("x", { dependencies: ["elsewhere"] }))).toEqual([])
})
