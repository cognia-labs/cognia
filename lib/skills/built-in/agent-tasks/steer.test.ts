/** @jest-environment jsdom */
const mockPerform = jest.fn(async (..._args: unknown[]) => ({ ok: true }))
jest.mock("@/lib/agent-tasks/dispatch", () => ({
  performAssistantGesture: (...args: unknown[]) => mockPerform(...args),
}))
jest.mock("@/lib/agent-tasks/runtime", () => ({ hasOutstandingStart: async () => false }))

import { beginAgentTaskAttempt, createAgentTask, moveAgentTask } from "@/lib/db/agent-tasks"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getSharedBuiltInSkillRegistry } from "../registry"
import type { BuiltInSkillContext } from "../types"
import "./steer"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const ctx: BuiltInSkillContext = { sessionId: "chat-1", projectId: "w1" }
const steer = async (when?: "now" | "next") => {
  const skill = getSharedBuiltInSkillRegistry().get("agent_task.steer")!
  const input = { taskId: "t1", message: "Use the new API", when } as never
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
  })
})

it("tells the agent that works on it now, and says when it was not delivered", async () => {
  await beginAgentTaskAttempt("t1", { id: "one" })
  await expect(steer()).resolves.toMatchObject({ status: "done" })
  expect(gesture()).toEqual({ kind: "comment", text: "Use the new API", sendTo: "agent" })
  mockPerform.mockResolvedValueOnce({ ok: false, reason: "not-delivered" } as never)
  await expect(steer("now")).resolves.toMatchObject({ status: "refused", reason: "not-delivered" })
})

it("keeps an instruction for the next attempt, while there can be one", async () => {
  await expect(steer()).rejects.toThrow("is pending")
  await steer("next")
  expect(gesture()).toEqual({ kind: "comment", text: "Use the new API", sendTo: "next" })
  await moveAgentTask("t1", "cancelled")
  await expect(steer("next")).rejects.toThrow("no next attempt")
})
