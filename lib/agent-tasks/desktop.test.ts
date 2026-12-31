import type { ChatSession } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { AgentTask } from "@/types/agent/agent-task"

const waiting = new Set<string>()
jest.mock("./outstanding-start", () => ({
  hasOutstandingStart: async ({ id }: AgentTask) => waiting.has(id),
}))

import {
  AgentTaskDesktopError,
  assertDesktopFree,
  taskHoldingDesktop,
  worksOnDesktop,
} from "./desktop"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

const window = { processId: 1, windowId: 2, appName: "Notes", title: "" }
const put = async (
  id: string,
  status: AgentTask["status"],
  desktopWindow: typeof window | null | undefined = window
) => {
  const conversationId = `chat-${id}`
  await getDb().sessions.put({ id: conversationId, desktopWindow } as unknown as ChatSession)
  const task = { id, conversationId, status, title: `Title ${id}`, agentId: "a" } as AgentTask
  await getDb().agentTasks.put(task)
  return task
}

beforeEach(async () => {
  waiting.clear()
  await getDb().agentTasks.clear()
  await getDb().sessions.clear()
})

it("is work with a window of its own", async () => {
  expect(await worksOnDesktop(await put("a", "pending"))).toBe(true)
  expect(await worksOnDesktop(await put("b", "pending", null))).toBe(false)
  expect(await worksOnDesktop({})).toBe(false)
})

describe("one at a time", () => {
  it("is held by the task that works there, or waits for its slot", async () => {
    const mine = await put("mine", "in_progress")
    await put("idle", "pending")
    await put("over", "completed")
    await put("elsewhere", "in_progress", null)
    expect(await taskHoldingDesktop("mine")).toBeUndefined()
    await expect(assertDesktopFree(mine)).resolves.toBeUndefined()

    waiting.add("idle")
    expect(await taskHoldingDesktop("mine")).toMatchObject({ id: "idle" })
    await expect(assertDesktopFree(mine)).rejects.toMatchObject({
      reason: "desktop-busy",
      what: "Title idle",
    })
    await expect(assertDesktopFree(mine)).rejects.toBeInstanceOf(AgentTaskDesktopError)
  })

  it("is no limit for work that uses no desktop", async () => {
    await put("busy", "in_progress")
    const other = await put("other", "pending", null)
    await expect(assertDesktopFree(other)).resolves.toBeUndefined()
  })
})
