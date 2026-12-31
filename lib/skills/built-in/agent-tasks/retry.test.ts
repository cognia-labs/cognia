/** @jest-environment jsdom */
const mockPerform = jest.fn(async (..._args: unknown[]) => ({ ok: true, start: "running" }))
jest.mock("@/lib/agent-tasks/dispatch", () => ({
  performAssistantGesture: (...args: unknown[]) => mockPerform(...args),
}))
jest.mock("@/lib/agent-tasks/runtime", () => ({ hasOutstandingStart: async () => false }))

import {
  beginAgentTaskAttempt,
  createAgentTask,
  prepareNextAgentTaskAttempt,
  settleAgentTaskAttempt,
} from "@/lib/db/agent-tasks"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getSharedBuiltInSkillRegistry } from "../registry"
import type { BuiltInSkillContext } from "../types"
import "./retry"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const ctx: BuiltInSkillContext = { sessionId: "chat-1", projectId: "w1" }
const retry = async (args: { attemptId?: string; note?: string } = {}) => {
  const skill = getSharedBuiltInSkillRegistry().get("agent_task.retry")!
  const input = { taskId: "t1", attemptId: "one", ...args } as never
  const review = await skill.preflight!(input, ctx)
  return skill.execute(input, { ...ctx, ...(review as object) })
}
const gesture = () => (mockPerform.mock.lastCall![0] as { gesture: unknown }).gesture

beforeEach(async () => {
  jest.clearAllMocks()
  await createAgentTask({
    id: "t1",
    agentId: "worker",
    projectId: "w1",
    title: "Report",
    description: "",
    approvalPolicy: "manual",
  })
  await beginAgentTaskAttempt("t1", { id: "one" })
})

it("goes on from an attempt that failed, with what to do differently", async () => {
  await settleAgentTaskAttempt("one", { status: "failed", errorCode: "agent_execution_failed" })
  await expect(retry()).resolves.toEqual({ status: "done", taskId: "t1", start: "running" })
  expect(gesture()).toEqual({ kind: "continue", as: "continue", attemptId: "one" })
  await retry({ note: "Skip the tests" })
  expect(gesture()).toMatchObject({ reason: "Skip the tests" })
  await expect(retry({ attemptId: "zero" })).rejects.toThrow("not the latest")
})

it("starts what was decided and did not start, for the reason it had", async () => {
  await settleAgentTaskAttempt("one", { status: "completed", result: "Done" })
  await expect(retry()).rejects.toThrow("is review")
  await prepareNextAgentTaskAttempt({
    taskId: "t1",
    attemptId: "one",
    kind: "rework",
    by: { kind: "human" },
    reason: "Shorter",
  })
  await retry()
  expect(gesture()).toEqual({ kind: "start" })
  await retry({ note: "And a table" })
  expect(gesture()).toEqual({
    kind: "continue",
    as: "rework",
    attemptId: "one",
    reason: "And a table",
  })
})
