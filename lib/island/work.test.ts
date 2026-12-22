/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { acknowledgeRuns, startRunAcknowledgements } from "@/lib/db/run-acknowledgements"
import { getDb } from "@/lib/db/schema"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import { ISLAND_UNREAD_MAX_AGE_MS, ISLAND_UNREAD_MAX_ROWS } from "./types"
import { loadIslandWork } from "./work"

const NOW = 1_900_000_000_000
const HOUR = 3_600_000

let tasks: ScheduledTask[] = []
let runs: Record<string, TaskExecution[]> = {}
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    getAllTasks: async () => tasks,
    getTaskExecutions: async (id: string) => runs[id] ?? [],
  },
}))

const task = (over: Partial<ScheduledTask> = {}) =>
  ({ id: "t1", name: "Morning digest", type: "agent", ...over }) as ScheduledTask
const execution = (over: Partial<TaskExecution> = {}) =>
  ({
    id: "e1",
    status: "completed",
    startedAt: new Date(NOW - 2 * HOUR),
    completedAt: new Date(NOW - HOUR),
    ...over,
  }) as TaskExecution

const putWorkflow = (id: string, over: Record<string, unknown> = {}) =>
  getDb().workflowRuns.put({
    id,
    workflowId: "wf",
    status: "succeeded",
    startedAt: NOW - 2 * HOUR,
    completedAt: NOW - HOUR,
    workflowSnapshot: { name: "Report", nodes: [], edges: [] },
    ...over,
  } as never)

const summary = async (now = NOW) =>
  (await loadIslandWork(now)).map((work) => `${work.state} ${work.key}`)

beforeEach(async () => {
  tasks = []
  runs = {}
  const db = getDb()
  await Promise.all(
    [
      db.runAcknowledgements,
      db.workflowRuns,
      db.executionRuns,
      db.fleetSessions,
      db.sessions,
      db.sessionState,
    ].map((table) => table.clear())
  )
  await startRunAcknowledgements(NOW - 30 * 24 * HOUR)
}, 30_000)

describe("workflow runs", () => {
  it("stays unread until acknowledged, for a week", async () => {
    await putWorkflow("w1")
    expect(await loadIslandWork(NOW)).toEqual([
      {
        key: "workflow:w1",
        owner: { kind: "run", runId: "execution:workflow:w1" },
        title: "Report",
        state: "finished",
        startedAt: NOW - 2 * HOUR,
        finishedAt: NOW - HOUR,
      },
    ])
    expect(await summary(NOW - HOUR + ISLAND_UNREAD_MAX_AGE_MS)).toEqual([])
    await acknowledgeRuns(["workflow:w1"], NOW)
    expect(await summary()).toEqual([])
  })

  it("lists running ones after the finished, and only the newest of each workflow", async () => {
    await putWorkflow("old", { completedAt: NOW - 3 * HOUR, status: "failed" })
    await putWorkflow("new", { completedAt: NOW - HOUR })
    await putWorkflow("other", { workflowId: "wf2", status: "failed", completedAt: NOW - 2 * HOUR })
    await putWorkflow("live", { status: "running", completedAt: undefined })
    expect(await summary()).toEqual([
      "finished workflow:new",
      "failed workflow:other",
      "working workflow:live",
    ])
  })

  it("leaves out runs that report elsewhere, were cancelled or already dismissed", async () => {
    await putWorkflow("sub", { workflowId: "a", lineage: { rootRunId: "r", parentRunId: "r" } })
    await putWorkflow("tool", {
      workflowId: "b",
      lineage: { rootRunId: "tool", authorityParentRunId: "turn" },
    })
    await putWorkflow("draft", { workflowId: "c", draftScope: { kind: "step" } })
    await putWorkflow("cancelled", { workflowId: "d", status: "cancelled" })
    await putWorkflow("dismissed", { workflowId: "e", status: "failed", acknowledgedAt: 5 })
    expect(await summary()).toEqual([])
  })

  it("does not greet an update with what finished before tracking began", async () => {
    await getDb().runAcknowledgements.clear()
    await putWorkflow("w1")
    expect(await summary()).toEqual([])
    await startRunAcknowledgements(NOW)
    expect(await summary()).toEqual([])
  })

  it("lists a bounded number of finished runs", async () => {
    for (let index = 0; index < ISLAND_UNREAD_MAX_ROWS + 3; index += 1) {
      await putWorkflow(`w${index}`, { workflowId: `wf${index}`, completedAt: NOW - index - 1 })
    }
    const listed = await summary()
    expect(listed).toHaveLength(ISLAND_UNREAD_MAX_ROWS)
    expect(listed[0]).toBe("finished workflow:w0")
  })
})

describe("scheduled runs", () => {
  it("lists a task's running run and its last ended one", async () => {
    tasks = [task()]
    runs.t1 = [
      execution({ id: "e3", status: "running", completedAt: undefined }),
      execution({ id: "e2", status: "skipped" }),
      execution({ id: "e1", status: "failed" }),
      execution({ id: "e0" }),
    ]
    expect(await summary()).toEqual(["failed scheduled:e1", "working scheduled:e3"])
    const [failed] = await loadIslandWork(NOW)
    expect(failed).toMatchObject({
      title: "Morning digest",
      owner: { kind: "scheduled", item: "app", taskId: "t1", runId: "e1" },
    })
  })

  it("leaves out the app's maintenance and a paired host's tasks", async () => {
    tasks = [
      task({ id: "m", tags: ["system:housekeeping"] }),
      task({ id: "r", owner: { kind: "remote-host", hostId: "h" } as never }),
    ]
    runs = { m: [execution()], r: [execution()] }
    expect(await summary()).toEqual([])
  })

  it("speaks for the workflow run it started", async () => {
    tasks = [task({ type: "workflow" })]
    runs.t1 = [execution({ output: { runId: "w1" } as never })]
    await putWorkflow("w1")
    expect(await summary()).toEqual(["finished scheduled:e1"])
  })

  it("opens its conversation, and is read once that was read", async () => {
    tasks = [task()]
    runs.t1 = [execution({ output: { sessionId: "s1" } as never })]
    await getDb().sessions.put({ id: "s1", kind: "direct", title: "Digest", updatedAt: 1 } as never)
    expect((await loadIslandWork(NOW))[0].owner).toMatchObject({ sessionId: "s1" })
    await getDb().sessionState.put({ sessionId: "s1", lastReadAt: NOW, unreadCount: 0 } as never)
    expect(await summary()).toEqual([])
  })

  it("opens its own page when the conversation is not one the person can open", async () => {
    tasks = [task()]
    runs.t1 = [execution({ output: { sessionId: "s1" } as never })]
    await getDb().sessions.put({ id: "s1", visibility: "embedded", updatedAt: 1 } as never)
    expect((await loadIslandWork(NOW))[0].owner).not.toHaveProperty("sessionId")
  })
})

describe("Squad runs", () => {
  const putRun = (id: string, over: Record<string, unknown> = {}) =>
    getDb().executionRuns.put({
      id,
      kind: "team",
      sourceId: `src-${id}`,
      title: "Ship it",
      status: "completed",
      startedAt: NOW - 2 * HOUR,
      updatedAt: NOW - HOUR,
      endedAt: NOW - HOUR,
      currentRevision: 1,
      ...over,
    } as never)

  it("lists one that finished without a conversation", async () => {
    await putRun("s1")
    await putRun("chat", { sessionId: "c1" })
    await putRun("child", { parentRunId: "s1" })
    await putRun("live", { status: "running", endedAt: undefined })
    await putRun("execution:workflow:w9", { sourceId: "w9" })
    await putRun("goal", { kind: "goal" })
    expect(await summary()).toEqual(["finished squad:s1"])
  })
})

describe("external agents", () => {
  const putSession = (over: Record<string, unknown> = {}) =>
    getDb().fleetSessions.put({
      id: "claude-code:s1",
      agent: "claude-code",
      sessionId: "s1",
      projectName: "cognia",
      transcriptPath: "/t.jsonl",
      startedAt: NOW - 2 * HOUR,
      updatedAt: NOW,
      endedAt: null,
      outcome: "active",
      turnFinishedAt: NOW - HOUR,
      ...over,
    } as never)

  it("lists a finished turn, and the next one after the first was seen", async () => {
    await putSession()
    expect(await summary()).toEqual(["finished external:claude-code:s1"])
    await acknowledgeRuns(["external:claude-code:s1"], NOW - HOUR / 2)
    expect(await summary()).toEqual([])
    await putSession({ turnFinishedAt: NOW - 1, lastErrorKind: "turn" })
    expect(await summary()).toEqual(["failed external:claude-code:s1"])
  })

  it("lists nothing while a turn runs", async () => {
    await putSession({ turnFinishedAt: null })
    expect(await summary()).toEqual([])
  })
})
