/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import type { ConnectorDraftRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import type { DBScheduledTask, DBTaskExecution } from "@/lib/db/scheduled-task-types"
import { getDb } from "@/lib/db/schema"
import type { AgentTask } from "@/types/agent/agent-task"
import type { Goal } from "@cognia/plugin-contract/types/goal"
import {
  listFailedTasks,
  listOpenDrafts,
  listOverdueConversations,
  listStalledGoals,
  listStuckAgentTasks,
  obligationRef,
  readOpenObligation,
} from "./obligations"

const NOW = Date.UTC(2026, 11, 24, 9)

const draft = (id: string, over: Partial<ConnectorDraftRow> = {}) =>
  ({ id, status: "pending", segments: [], createdAt: NOW, ...over }) as ConnectorDraftRow
const conversation = (id: string, over: Partial<ConversationOverrideRow> = {}) =>
  ({ id, conversationKey: id, sessionId: id, ...over }) as ConversationOverrideRow
const goal = (id: string, status: Goal["status"]) =>
  ({ id, status, sessionId: "s", createdAt: NOW, updatedAt: NOW }) as unknown as Goal
const task = (id: string, over: Partial<DBScheduledTask> = {}) =>
  ({
    id,
    name: id,
    type: "chat",
    status: "active",
    failureCount: 1,
    consecutiveFailures: 1,
    updatedAt: new Date(NOW),
    ...over,
  }) as unknown as DBScheduledTask
const run = (id: string, taskId: string, startedAt: number, output?: unknown) =>
  ({
    id,
    taskId,
    status: "failed",
    startedAt: new Date(startedAt),
    ...(output === undefined ? {} : { output: JSON.stringify(output) }),
  }) as unknown as DBTaskExecution

const boardTask = (id: string, over: Partial<AgentTask> = {}) =>
  ({
    id,
    agentId: "a",
    title: `Task ${id}`,
    status: "review",
    dependencies: [],
    updatedAt: 7,
    ...over,
  }) as unknown as AgentTask

const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort()

beforeEach(async () => {
  const db = getDb()
  await Promise.all(
    [
      db.connectorDrafts,
      db.conversationOverrides,
      db.chatGoals,
      db.scheduledTasks,
      db.scheduledTaskRuns,
      db.agentTasks,
    ].map((table) => table.clear())
  )
}, 30_000)

it("counts a draft as open until it is decided or runs out", async () => {
  await getDb().connectorDrafts.bulkPut([
    draft("open"),
    draft("open-with-deadline", { expiresAt: NOW + 1 }),
    draft("expired", { expiresAt: NOW }),
    draft("approved", { status: "approved" }),
  ])
  expect(ids(await listOpenDrafts(NOW))).toEqual(["open", "open-with-deadline"])
  expect(ids(await listOpenDrafts(NOW + 1))).toEqual(["open"])
})

it("counts a conversation as overdue from its deadline until it is resolved", async () => {
  await getDb().conversationOverrides.bulkPut([
    conversation("late", { nextResponseDueAt: NOW - 1 }),
    conversation("later", { nextResponseDueAt: NOW + 1 }),
    conversation("resolved", { nextResponseDueAt: NOW - 1, status: "resolved" }),
    conversation("no-deadline"),
  ])
  expect(ids(await listOverdueConversations(NOW))).toEqual(["late"])
  expect(ids(await listOverdueConversations(NOW + 2))).toEqual(["late", "later"])
})

it("lists the goals that go no further on their own", async () => {
  await getDb().chatGoals.bulkPut([
    goal("paused", "paused"),
    goal("limited", "budget_limited"),
    goal("running", "active"),
    goal("done", "completed"),
  ])
  expect(ids(await listStalledGoals())).toEqual(["limited", "paused"])
})

it("lists a resumed goal until the person's message starts a turn", async () => {
  const waiting = { ...goal("resumed", "active"), awaitingInstruction: true }
  await getDb().chatGoals.bulkPut([waiting, goal("running", "active")])
  expect(ids(await listStalledGoals())).toEqual(["resumed"])
  expect(await readOpenObligation(obligationRef("goal", "resumed"), NOW)).toMatchObject({
    kind: "goal",
  })
  await getDb().chatGoals.update("resumed", { awaitingInstruction: false })
  expect(await listStalledGoals()).toEqual([])
  expect(await readOpenObligation(obligationRef("goal", "resumed"), NOW)).toBeNull()
})

describe("failed tasks", () => {
  it("lists a task whose last word is a failure, not one a later run made good", async () => {
    await getDb().scheduledTasks.bulkPut([
      task("broken"),
      task("in-error", { status: "error", failureCount: 0, consecutiveFailures: 0 }),
      task("recovered", { failureCount: 4, consecutiveFailures: 0 }),
      task("fine", { failureCount: 0, consecutiveFailures: 0 }),
    ])
    expect(ids(await listFailedTasks())).toEqual(["broken", "in-error"])
  })

  // N02: a goal and the task that drives it are one commitment.
  it("leaves a goal's run to the goal, before and after it is accepted", async () => {
    await getDb().scheduledTasks.bulkPut([
      task("awaiting", { type: "goal", lastTerminalReason: "needs-approval" }),
      task("made-a-goal", { type: "goal" }),
      task("never-made-one", { type: "goal" }),
      task("chat-approval", { lastTerminalReason: "needs-approval" }),
    ])
    await getDb().scheduledTaskRuns.bulkPut([
      run("old", "never-made-one", NOW - 2, { goalId: "g0" }),
      run("new", "never-made-one", NOW - 1),
      run("r", "made-a-goal", NOW - 1, { goalId: "g1" }),
    ])
    expect(ids(await listFailedTasks())).toEqual(["chat-approval", "never-made-one"])
  })

  // E02: every failing task's run was read at once, and one that failed to read lost them all.
  it("reads one run at a time, and keeps a task whose run cannot be read", async () => {
    await getDb().scheduledTasks.bulkPut([
      task("a", { type: "goal" }),
      task("b", { type: "goal" }),
      task("c", { type: "goal" }),
    ])
    await getDb().scheduledTaskRuns.put(run("r", "c", NOW, { goalId: "g" }))
    let reading = 0
    let most = 0
    const where = getDb().scheduledTaskRuns.where.bind(getDb().scheduledTaskRuns)
    const spy = jest.spyOn(getDb().scheduledTaskRuns, "where").mockImplementation(((
      index: string
    ) => ({
      between: (from: unknown[], to: unknown[]) => ({
        last: async () => {
          most = Math.max(most, ++reading)
          try {
            if (from[0] === "a") throw new Error("this run cannot be read")
            return await where(index).between(from, to).last()
          } finally {
            reading -= 1
          }
        },
      }),
    })) as never)
    try {
      expect(ids(await listFailedTasks())).toEqual(["a", "b"])
      expect(most).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })
})

it("lists a blocked task only when what it waits for can never finish", async () => {
  const blocked = (id: string, dependencies: string[]) =>
    boardTask(id, { status: "blocked", dependencies })
  await getDb().agentTasks.bulkPut([
    boardTask("cancelled", { status: "cancelled" }),
    boardTask("failed", { status: "failed" }),
    boardTask("done", { status: "completed" }),
    blocked("on-cancelled", ["done", "cancelled"]),
    blocked("on-deleted", ["gone"]),
    blocked("on-failed", ["failed"]),
    blocked("on-blocked", ["on-cancelled"]),
  ])
  const stuck = await listStuckAgentTasks()
  expect(ids(stuck)).toEqual(["on-cancelled", "on-deleted"])
  expect(stuck.map((row) => row.waitsFor)).toEqual(
    expect.arrayContaining([{ title: "Task cancelled" }, null])
  )
})

describe("readOpenObligation", () => {
  it("answers with the row while it is open, and with null once it is settled", async () => {
    const db = getDb()
    await Promise.all([
      db.connectorDrafts.put(draft("d")),
      // A conversation id holds colons of its own.
      db.conversationOverrides.put(conversation("lark:bot:chat", { nextResponseDueAt: NOW - 1 })),
      db.chatGoals.put(goal("g", "paused")),
      db.scheduledTasks.put(task("t")),
    ])
    const refs = [
      obligationRef("draft", "d"),
      obligationRef("sla", "lark:bot:chat"),
      obligationRef("goal", "g"),
      obligationRef("task", "t"),
    ]
    const read = () => Promise.all(refs.map((ref) => readOpenObligation(ref, NOW)))
    expect((await read()).map((row) => row?.kind)).toEqual(["draft", "sla", "goal", "task"])

    await Promise.all([
      db.connectorDrafts.update("d", { status: "rejected" }),
      db.conversationOverrides.update("lark:bot:chat", { nextResponseDueAt: undefined }),
      db.chatGoals.update("g", { status: "completed" }),
      db.scheduledTasks.update("t", { consecutiveFailures: 0 }),
    ])
    expect(await read()).toEqual([null, null, null, null])
    expect(await readOpenObligation("draft:never-existed", NOW)).toBeNull()
    expect(await readOpenObligation("something-else", NOW)).toBeNull()
  })

  it("throws when it cannot look, which is not the same as settled", async () => {
    const get = jest
      .spyOn(getDb().connectorDrafts, "get")
      .mockRejectedValueOnce(new Error("disk full") as never)
    await expect(readOpenObligation("draft:d", NOW)).rejects.toThrow("disk full")
    get.mockRestore()
  })
})
