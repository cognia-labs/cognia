/** @jest-environment jsdom */
const mockPerform = jest.fn(async (..._args: unknown[]) => ({ ok: true }))
jest.mock("@/lib/agent-tasks/dispatch", () => ({
  performAssistantGesture: (...args: unknown[]) => mockPerform(...args),
}))
const mockWithdraw = jest.fn()
let mockQueued = false
jest.mock("@/lib/agent-tasks/runtime", () => ({
  hasOutstandingStart: async () => mockQueued,
  withdrawAgentTaskStart: (...args: unknown[]) => mockWithdraw(...args),
}))

import {
  beginAgentTaskAttempt,
  createAgentTask,
  settleAgentTaskAttempt,
} from "@/lib/db/agent-tasks"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getSharedBuiltInSkillRegistry } from "../registry"
import type { BuiltInSkillContext } from "../types"
import "./stop"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const ctx: BuiltInSkillContext = { sessionId: "chat-1", projectId: "w1" }
const stop = async (args: { giveUp?: boolean } = {}) => {
  const skill = getSharedBuiltInSkillRegistry().get("agent_task.stop")!
  const input = { taskId: "t1", ...args } as never
  const review = await skill.preflight!(input, ctx)
  return skill.execute(input, { ...ctx, ...(review as object) })
}

beforeEach(async () => {
  mockQueued = false
  jest.clearAllMocks()
  await createAgentTask({
    id: "t1",
    agentId: "worker",
    projectId: "w1",
    title: "Report",
    description: "",
    dispatchedBy: { sessionId: "chat-1" },
  })
})

it("pauses work that runs, and gives it up only when told to", async () => {
  await beginAgentTaskAttempt("t1", { id: "one" })
  await expect(stop()).resolves.toEqual({ status: "done", taskId: "t1" })
  expect(mockPerform).toHaveBeenLastCalledWith(
    expect.objectContaining({ taskId: "t1", gesture: { kind: "move", to: "paused" } })
  )
  await stop({ giveUp: true })
  expect(mockPerform).toHaveBeenLastCalledWith(
    expect.objectContaining({ gesture: { kind: "move", to: "cancelled" } })
  )
})

it("passes on that the work ended first", async () => {
  await beginAgentTaskAttempt("t1", { id: "one" })
  mockPerform.mockResolvedValueOnce({ ok: false, reason: "ended-first" } as never)
  await expect(stop()).resolves.toMatchObject({
    status: "refused",
    reason: "ended-first",
    message: expect.stringContaining("agent_task_get"),
  })
})

it("takes back a start that waits for a slot", async () => {
  mockQueued = true
  await expect(stop()).resolves.toEqual({ status: "done", taskId: "t1" })
  expect(mockWithdraw).toHaveBeenCalledWith("t1")
  expect(mockPerform).not.toHaveBeenCalled()
})

it("refuses a task that is not running, and one whose result is there", async () => {
  await expect(stop()).rejects.toThrow("is pending")
  await beginAgentTaskAttempt("t1", { id: "one" })
  await settleAgentTaskAttempt("one", { status: "completed", result: "Done" })
  await expect(stop({ giveUp: true })).rejects.toThrow("cannot be given up")
})
