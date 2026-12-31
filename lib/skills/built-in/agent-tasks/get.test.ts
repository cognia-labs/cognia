/** @jest-environment jsdom */
import {
  beginAgentTaskAttempt,
  createAgentTask,
  prepareNextAgentTaskAttempt,
  settleAgentTaskAttempt,
} from "@/lib/db/agent-tasks"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getSharedBuiltInSkillRegistry } from "../registry"
import type { BuiltInSkillContext } from "../types"
import "./get"

jest.mock("@/lib/agent-tasks/runtime", () => ({ hasOutstandingStart: async () => false }))

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const ctx: BuiltInSkillContext = { sessionId: "chat-1", projectId: "w1" }
const get = (over: Partial<BuiltInSkillContext> = {}) =>
  getSharedBuiltInSkillRegistry()
    .get("agent_task.get")!
    .execute({ taskId: "t1" } as never, { ...ctx, ...over }) as Promise<Record<string, unknown>>
const finish = async (id: string, result: string) => {
  await beginAgentTaskAttempt("t1", { id })
  await settleAgentTaskAttempt(id, { status: "completed", result })
}

beforeEach(() =>
  createAgentTask({
    id: "t1",
    agentId: "worker",
    projectId: "w1",
    title: "Report",
    description: "Write it down",
    approvalPolicy: "manual",
    dispatchedBy: { sessionId: "chat-1" },
  })
)

it("tells the whole latest result, what came before it and what can be done", async () => {
  await finish("one", JSON.stringify({ text: "x".repeat(3_000), sessionId: "s1" }))
  await prepareNextAgentTaskAttempt({
    taskId: "t1",
    attemptId: "one",
    kind: "rework",
    by: { kind: "agent" },
    reason: "Shorter",
  })
  await finish("two", "y".repeat(3_000))
  const board = await get()
  expect(board).toMatchObject({
    instructions: "Write it down",
    startedHere: true,
    canDo: ["rework"],
    asksTheUser: false,
  })
  const [latest, earlier] = board.history as Record<string, unknown>[]
  expect(latest).toMatchObject({
    id: "two",
    result: "y".repeat(3_000),
    wentOnFrom: { attemptId: "one", kind: "rework", reason: "Shorter" },
  })
  expect(earlier).toMatchObject({
    resultTruncated: true,
    sessionId: "s1",
    decided: { outcome: "rework", by: "agent", reason: "Shorter" },
  })
})

it("says when the user will be asked", async () => {
  await finish("one", "Done")
  await expect(get({ sessionId: "chat-2" })).resolves.toMatchObject({
    startedHere: false,
    asksTheUser: true,
  })
  for (const [from, to] of [
    ["one", "two"],
    ["two", "three"],
  ]) {
    await prepareNextAgentTaskAttempt({
      taskId: "t1",
      attemptId: from,
      kind: "rework",
      by: { kind: "agent" },
      reason: "Again",
    })
    await finish(to, "Done")
  }
  await expect(get()).resolves.toMatchObject({ startedHere: true, asksTheUser: true })
})

it("keeps the tasks of other workspaces to themselves", async () => {
  await expect(get({ projectId: "w2" })).rejects.toThrow("another workspace")
})
