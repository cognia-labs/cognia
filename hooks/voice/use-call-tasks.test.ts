/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { renderHook, waitFor } from "@testing-library/react"
import { useCallTasks } from "./use-call-tasks"

const listCallTasks = jest.fn()
jest.mock("@/lib/voice/live/tasks", () => ({
  listCallTasks: (chatId: string) => listCallTasks(chatId),
  tasksOfCall: jest.requireActual("@/lib/voice/live/tasks").tasksOfCall,
}))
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
  await waitFor(() => expect(result.current).toEqual({ tasks: [], unread: true }))
})

it("has none before the call has a chat", async () => {
  const { result } = renderHook(() => useCallTasks(null, 0))
  await waitFor(() => expect(result.current).toEqual({ tasks: [], unread: false }))
  expect(listCallTasks).not.toHaveBeenCalled()
})
