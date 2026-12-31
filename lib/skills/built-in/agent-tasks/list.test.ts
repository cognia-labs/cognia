/** @jest-environment jsdom */
import {
  beginAgentTaskAttempt,
  createAgentTask,
  settleAgentTaskAttempt,
} from "@/lib/db/agent-tasks"
import { createCharacter } from "@/lib/db/characters"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getSharedBuiltInSkillRegistry } from "../registry"
import type { BuiltInSkillContext } from "../types"
import type { TaskSummary } from "./_core"
import "./list"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const ctx: BuiltInSkillContext = { sessionId: "chat-1", projectId: "w1" }
const list = (args: object = {}) =>
  getSharedBuiltInSkillRegistry()
    .get("agent_task.list")!
    .execute(args as never, ctx) as Promise<{ total: number; tasks: TaskSummary[] }>

it("shows every task of the workspace, and which of them this conversation started", async () => {
  const worker = await createCharacter({ name: "Writer", systemPrompt: "" } as never)
  const base = { agentId: worker.id, description: "", projectId: "w1" }
  await createAgentTask({ ...base, id: "theirs", title: "Theirs", now: 1 })
  await createAgentTask({
    ...base,
    id: "ours",
    title: "Ours",
    approvalPolicy: "manual",
    dispatchedBy: { sessionId: "chat-1" },
    now: 2,
  })
  await createAgentTask({ ...base, id: "elsewhere", title: "x", projectId: "w2", now: 3 })
  await beginAgentTaskAttempt("ours", { id: "one", now: 4 })
  await settleAgentTaskAttempt("one", { status: "completed", result: "All done", now: 5 })

  const all = await list()
  expect(all.tasks.map((task) => [task.id, task.startedHere, task.waitsForPerson])).toEqual([
    ["ours", true, true],
    ["theirs", false, false],
  ])
  expect(all.tasks[0]).toMatchObject({
    agent: { id: worker.id, name: "Writer" },
    attempts: 1,
    askedBecause: ["always"],
    resultPreview: "All done",
  })
  expect((await list({ startedHere: true })).tasks.map((task) => task.id)).toEqual(["ours"])
  expect((await list({ statuses: ["pending"] })).tasks.map((task) => task.id)).toEqual(["theirs"])
  expect(await list({ limit: 1 })).toMatchObject({ total: 2, tasks: [{ id: "ours" }] })
})
