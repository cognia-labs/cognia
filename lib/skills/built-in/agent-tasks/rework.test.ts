/** @jest-environment jsdom */
const mockPerform = jest.fn(async (..._args: unknown[]) => ({ ok: true, start: "queued" }))
jest.mock("@/lib/agent-tasks/dispatch", () => ({
  performAssistantGesture: (...args: unknown[]) => mockPerform(...args),
}))
jest.mock("@/lib/agent-tasks/runtime", () => ({ hasOutstandingStart: async () => false }))

import {
  beginAgentTaskAttempt,
  createAgentTask,
  judgeAgentTaskAttempt,
  settleAgentTaskAttempt,
} from "@/lib/db/agent-tasks"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getSharedBuiltInSkillRegistry } from "../registry"
import type { BuiltInSkillContext, BuiltInSkillReview } from "../types"
import "./rework"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const ctx: BuiltInSkillContext = { sessionId: "chat-1", projectId: "w1" }
const skill = () => getSharedBuiltInSkillRegistry().get("agent_task.rework")!
const input = { taskId: "t1", attemptId: "one", reason: "Shorter" } as never

async function deliver(over: Partial<Parameters<typeof createAgentTask>[0]> = {}) {
  await createAgentTask({
    id: "t1",
    agentId: "worker",
    projectId: "w1",
    title: "Report",
    description: "",
    approvalPolicy: "manual",
    ...over,
  })
  await beginAgentTaskAttempt("t1", { id: "one" })
  await settleAgentTaskAttempt("one", { status: "completed", result: "Done" })
}
beforeEach(() => jest.clearAllMocks())

it("sends the result it read back, and shows a person which one", async () => {
  await deliver()
  const review = (await skill().preflight!(input, ctx)) as BuiltInSkillReview
  expect(review.confirmation).toBeUndefined()
  const card = JSON.stringify(review.hitlSurface!())
  expect(card).toContain("Report")
  expect(card).toContain("Shorter")
  await expect(
    skill().execute(input, { ...ctx, ...review, humanConfirmed: true })
  ).resolves.toEqual({ status: "done", taskId: "t1", start: "queued" })
  expect(mockPerform).toHaveBeenCalledWith({
    taskId: "t1",
    gesture: { kind: "continue", as: "rework", attemptId: "one", reason: "Shorter" },
    by: { kind: "agent" },
    confirmed: true,
  })
})

it("leaves a result alone that was decided, or that a delivery decides", async () => {
  await deliver({ parentRunId: "delivery" })
  await expect(skill().preflight!(input, ctx)).rejects.toThrow("with its delivery")
  await dbFixture.restore()
  await deliver()
  await judgeAgentTaskAttempt({
    taskId: "t1",
    attemptId: "one",
    outcome: "accepted",
    by: { kind: "human" },
  })
  await expect(skill().preflight!(input, ctx)).rejects.toThrow("already decided")
})
