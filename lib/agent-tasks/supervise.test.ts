/** @jest-environment node */
import type { AgentTask } from "@/types/agent/agent-task"

const getAgentTask = jest.fn()
const listAgentTaskAttempts = jest.fn()
jest.mock("@/lib/db/agent-tasks", () => ({
  getAgentTask: (id: string) => getAgentTask(id),
  listAgentTaskAttempts: (id: string) => listAgentTaskAttempts(id),
}))
const hasOutstandingStart = jest.fn()
const withdraw = jest.fn(async (_id: string) => undefined)
jest.mock("./runtime", () => ({
  hasOutstandingStart: (task: unknown) => hasOutstandingStart(task),
  withdrawAgentTaskStart: (id: string) => withdraw(id),
}))
const gesture = jest.fn(async (_input: unknown) => ({ ok: true }))
jest.mock("./dispatch", () => ({ performAssistantGesture: (input: unknown) => gesture(input) }))

import {
  carryOut,
  openRequests,
  readBoardTask,
  retryRequest,
  reworkRequest,
  stopRequest,
} from "./supervise"

const task = { id: "t1", status: "pending" } as AgentTask
const attempt = { id: "a", taskId: "t1", attemptNo: 1, status: "review" } as never

beforeEach(() => jest.clearAllMocks())

it("reads a task with its attempts, and whether its start waits", async () => {
  getAgentTask.mockResolvedValueOnce(undefined)
  await expect(readBoardTask("gone")).resolves.toBeUndefined()

  listAgentTaskAttempts.mockResolvedValue([attempt])
  hasOutstandingStart.mockResolvedValue(true)
  getAgentTask.mockResolvedValueOnce(task)
  await expect(readBoardTask("t1")).resolves.toEqual({ task, attempts: [attempt], queued: true })
  const working = { ...task, status: "in_progress" }
  getAgentTask.mockResolvedValueOnce(working)
  await expect(readBoardTask("t1")).resolves.toMatchObject({ task: working, queued: false })
})

it("offers for each state only what an assistant may do", () => {
  const open = (over: object, attempts: never[] = [attempt], queued = false) =>
    openRequests({ task: { ...task, ...over }, attempts, queued })
  expect(open({ status: "in_progress" })).toEqual(["steer", "stop"])
  expect(open({ status: "in_progress", pauseRequestedAt: 1 })).toEqual([])
  expect(open({ status: "paused" })).toEqual(["retry"])
  expect(open({ status: "failed" })).toEqual(["retry"])
  // The first start is a person's.
  expect(open({ status: "pending" })).toEqual([])
  expect(open({ status: "pending" }, [], true)).toEqual(["stop"])
  expect(open({ status: "pending", nextAttempt: { attemptId: "a" } })).toEqual(["retry"])
  expect(open({ status: "review" })).toEqual(["rework"])
  expect(open({ status: "review", parentRunId: "delivery" })).toEqual([])
  const decided = { ...(attempt as object), verdict: { outcome: "accepted" } } as never
  expect(open({ status: "completed" }, [decided])).toEqual([])
  expect(open({ status: "cancelled" })).toEqual([])
})

it("goes on from an attempt, and starts what was decided but did not start", () => {
  const board = (over: object) => ({
    task: { ...task, ...over } as AgentTask,
    attempts: [],
    queued: false,
  })
  expect(retryRequest(board({ status: "paused" }), "a")).toEqual({
    kind: "continue",
    as: "continue",
    attemptId: "a",
  })
  const waiting = board({ nextAttempt: { attemptId: "a", kind: "rework" } })
  expect(retryRequest(waiting, "a")).toEqual({ kind: "start" })
  expect(retryRequest(waiting, "a", "Use blue")).toEqual({
    kind: "continue",
    as: "rework",
    attemptId: "a",
    reason: "Use blue",
  })
})

it("takes back a start that waits, and stops work that runs", async () => {
  const by = { kind: "agent" as const }
  const waiting = stopRequest({ queued: true })
  await expect(carryOut("t1", waiting, { by })).resolves.toEqual({ ok: true })
  expect(withdraw).toHaveBeenCalledWith("t1")
  expect(gesture).not.toHaveBeenCalled()

  await carryOut("t1", stopRequest({ queued: false }), { by })
  expect(gesture).toHaveBeenCalledWith({
    taskId: "t1",
    gesture: { kind: "move", to: "paused" },
    by,
  })
  await carryOut("t1", reworkRequest("a", "Too long"), { by, confirmed: true })
  expect(gesture).toHaveBeenLastCalledWith({
    taskId: "t1",
    gesture: { kind: "continue", as: "rework", attemptId: "a", reason: "Too long" },
    by,
    confirmed: true,
  })
})
