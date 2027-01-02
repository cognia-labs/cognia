import type { ChatSession } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"

const gesture = jest.fn()
jest.mock("./dispatch", () => ({
  performAssistantGesture: (input: unknown) => gesture(input),
}))
let send: ((event: unknown) => void) | undefined
const unsubscribe = jest.fn(() => (send = undefined))
const subscribe = jest.fn((_event: string, listener: (event: unknown) => void) => {
  send = listener
  return unsubscribe
})
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  transport: {
    subscribe: (event: string, listener: (event: unknown) => void) => subscribe(event, listener),
  },
}))
jest.mock("@cognia/logging", () => {
  const actual = jest.requireActual("@cognia/logging")
  return {
    ...actual,
    loggers: { ...actual.loggers, scheduler: { error: jest.fn(), warn: jest.fn() } },
  }
})

import { onTakeover, type Takeover } from "./takeover"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

async function put(id: string, status: AgentTask["status"]) {
  const conversationId = `chat-${id}`
  const desktopWindow = { processId: 1, windowId: 2, appName: "Notes", title: "" }
  await getDb().sessions.put({ id: conversationId, desktopWindow } as unknown as ChatSession)
  const activeAttemptId = `attempt-${id}`
  await getDb().agentTaskAttempts.put({
    id: activeAttemptId,
    taskId: id,
    startedAt: 100,
  } as AgentTaskAttempt)
  await getDb().agentTasks.put({
    id,
    conversationId,
    status,
    title: id,
    activeAttemptId,
  } as AgentTask)
}

let leave: Array<() => void> = []
/** What a listener hears of the next time the person takes over. */
const hear = () =>
  new Promise<Takeover>((resolve) => {
    leave.push(onTakeover(resolve))
  })
const take = async (sessionKey: string, runStartedAt = 101) => {
  const heard = hear()
  send!({ sessionKey, runStartedAt, cause: "pointer", at: 200 })
  return heard
}

beforeEach(async () => {
  jest.clearAllMocks()
  gesture.mockResolvedValue({ ok: true })
  await getDb().agentTasks.clear()
  await getDb().agentTaskAttempts.clear()
  await getDb().sessions.clear()
})
afterEach(() => {
  leave.forEach((stop) => stop())
  leave = []
})

it("pauses the task at work in that window, as the person", async () => {
  await put("a", "in_progress")
  await expect(take("chat-a")).resolves.toMatchObject({
    conversationId: "chat-a",
    cause: "pointer",
    task: { id: "a" },
    now: "paused",
  })
  expect(gesture).toHaveBeenCalledWith({
    taskId: "a",
    gesture: { kind: "move", to: "paused" },
    by: { kind: "human" },
    confirmed: true,
  })
})

it.each([
  ["ended-first", "ended"],
  ["still-running", "stopping"],
  ["offline", "not-paused"],
])("says what the task does now after %s", async (reason, now) => {
  gesture.mockResolvedValue({ ok: false, reason })
  await put("a", "in_progress")
  await expect(take("chat-a")).resolves.toMatchObject({ now })
})

it("does not call a task paused when that broke", async () => {
  gesture.mockRejectedValue(new Error("no database"))
  await put("a", "in_progress")
  await expect(take("chat-a")).resolves.toMatchObject({ task: { id: "a" }, now: "not-paused" })
})

it("names no task when the person wrote the turn themself, or the work is over", async () => {
  await put("a", "review")
  for (const conversation of ["chat-a", "elsewhere"]) {
    const taken = await take(conversation)
    expect(taken).toEqual({ conversationId: conversation, cause: "pointer", task: undefined })
  }
  expect(gesture).not.toHaveBeenCalled()
})

it("leaves an attempt alone that began after the work the person took over from", async () => {
  await put("a", "in_progress")
  const taken = await take("chat-a", 99)
  expect(taken).toEqual({ conversationId: "chat-a", cause: "pointer", task: undefined })
  expect(gesture).not.toHaveBeenCalled()
  // The run of the attempt itself, begun in the same millisecond.
  await expect(take("chat-a", 100)).resolves.toMatchObject({ now: "paused" })
})

it("pauses once for all who listen, and lets go with the last", async () => {
  await put("a", "in_progress")
  const other = hear()
  await take("chat-a")
  await expect(other).resolves.toMatchObject({ now: "paused" })
  expect(subscribe).toHaveBeenCalledTimes(1)
  expect(gesture).toHaveBeenCalledTimes(1)
  leave[0]()
  expect(unsubscribe).not.toHaveBeenCalled()
  leave[1]()
  expect(unsubscribe).toHaveBeenCalledTimes(1)
})
