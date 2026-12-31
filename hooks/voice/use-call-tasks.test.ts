/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { renderHook, waitFor } from "@testing-library/react"
import { useCallTasks } from "./use-call-tasks"

const listCallTasks = jest.fn()
jest.mock("@/lib/voice/live/tasks", () => ({
  ...jest.requireActual("@/lib/voice/live/tasks"),
  listCallTasks: (chatId: string) => listCallTasks(chatId),
}))
let mockQueue: { id: string; sessionKey?: string }[] = []
const respond = jest.fn()
const consent = jest.fn((_options: { enabled: boolean }) => ({ queue: mockQueue, respond }))
jest.mock("@/hooks/automation/use-automation-consent", () => ({
  useAutomationConsent: (options: { enabled: boolean }) => consent(options),
}))
jest.mock("@/lib/tauri", () => ({ ...jest.requireActual("@/lib/tauri"), isTauri: () => true }))
let waiting = new Set<string>()
jest.mock("@/hooks/agents/use-waiting-agent-tasks", () => ({
  useWaitingAgentTasks: () => waiting,
}))

const entry = (number: number, task: object) => ({
  number,
  approvals: [],
  task: { id: `t${number}`, status: "completed", updatedAt: 0, ...task },
})

beforeEach(() => {
  waiting = new Set()
  mockQueue = []
  listCallTasks.mockReset()
})

it("shows what still runs or waits, and what changed since the call began", async () => {
  waiting = new Set(["t3"])
  listCallTasks.mockResolvedValue([
    entry(1, { updatedAt: 50 }),
    entry(2, { status: "in_progress", updatedAt: 50 }),
    entry(3, { status: "pending", updatedAt: 50 }),
    entry(4, { status: "review", updatedAt: 150 }),
  ])
  const { result } = renderHook(() => useCallTasks("chat-1", 100))
  await waitFor(() => expect(result.current.tasks).toHaveLength(3))
  expect(listCallTasks).toHaveBeenCalledWith("chat-1")
  // The number is the one the voice says, whatever is left out here.
  expect(result.current.tasks.map(({ number, queued }) => [number, queued])).toEqual([
    [2, false],
    [3, true],
    [4, false],
  ])
  expect(result.current.unread).toBe(false)
})

it("does not take a failed look for no tasks", async () => {
  listCallTasks.mockRejectedValue(new Error("dexie is closed"))
  const { result } = renderHook(() => useCallTasks("chat-1", 0))
  await waitFor(() => expect(result.current).toMatchObject({ tasks: [], unread: true }))
})

it("has none before the call has a chat", async () => {
  const { result } = renderHook(() => useCallTasks(null, 0))
  await waitFor(() => expect(result.current).toMatchObject({ tasks: [], unread: false }))
  expect(listCallTasks).not.toHaveBeenCalled()
  expect(consent).toHaveBeenLastCalledWith({ enabled: false })
})

it("says which tasks wait for the person, for a tool or for a step on the desktop", async () => {
  mockQueue = [
    { id: "first", sessionKey: "work-2" },
    { id: "second", sessionKey: "work-2" },
    { id: "over", sessionKey: "work-3" },
    { id: "elsewhere", sessionKey: "other" },
    { id: "nobody" },
  ]
  listCallTasks.mockResolvedValue([
    { ...entry(1, { status: "in_progress", conversationId: "work-1" }), approvals: [{}] },
    entry(2, { status: "in_progress", conversationId: "work-2" }),
    entry(3, { status: "review", conversationId: "work-3" }),
  ])
  const { result } = renderHook(() => useCallTasks("chat-1", 0))
  await waitFor(() => expect(result.current.tasks).toHaveLength(3))
  expect(result.current.tasks.map(({ step }) => step?.id)).toEqual([undefined, "first", undefined])
  expect(result.current.asking).toBe(2)
  expect(result.current.answerStep).toBe(respond)
})
