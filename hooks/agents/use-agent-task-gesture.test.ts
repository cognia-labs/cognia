import { renderHook } from "@testing-library/react"
import type { HostProfile } from "@/lib/platform/capabilities"
import type { AgentTaskGestureOutcome } from "@/lib/agent-tasks/dispatch"

const mockDispatch = jest.fn<Promise<AgentTaskGestureOutcome>, unknown[]>()
jest.mock("@/lib/agent-tasks/dispatch", () => ({
  dispatchAgentTaskGesture: (...args: unknown[]) => mockDispatch(...args),
}))
let mockProfile: HostProfile = "desktop"
let mockDrivesHost = false
jest.mock("@/hooks/use-host-profile", () => ({
  useHostProfile: () => mockProfile,
  useRemoteHostActive: () => mockDrivesHost,
}))
let mockHostName: string | undefined = "Studio"
jest.mock("@/hooks/companion/use-paired-host-name", () => ({
  usePairedHostName: () => mockHostName,
}))
const askForWindow = jest.fn<Promise<boolean>, [string]>()
jest.mock("@/lib/agent-tasks/task-window", () => ({
  askForTaskWindow: (taskId: string) => askForWindow(taskId),
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}))

import { toast } from "sonner"
import { useAgentTaskGesture } from "./use-agent-task-gesture"

const task = { id: "task-1", agentId: "agent-1" }
const start = { kind: "start" } as const

beforeEach(() => {
  jest.clearAllMocks()
  mockProfile = "desktop"
  mockDrivesHost = false
  mockHostName = "Studio"
})

it("sends the gesture with this device's profile and says nothing when it simply worked", async () => {
  mockDispatch.mockResolvedValue({ ok: true, start: "running" })
  const { result } = renderHook(() => useAgentTaskGesture())
  expect(result.current.remote).toBe(false)
  await expect(result.current.send(task, start)).resolves.toEqual({ ok: true, start: "running" })
  expect(mockDispatch).toHaveBeenCalledWith({ task, gesture: start, hostProfile: "desktop" })
  expect(toast.success).not.toHaveBeenCalled()
  expect(toast.error).not.toHaveBeenCalled()
})

describe("when the window of the task is gone", () => {
  const gone = { ok: false, reason: "window-gone", message: "Notes" } as const

  it("goes on in the one the person chooses", async () => {
    mockDispatch.mockResolvedValueOnce(gone).mockResolvedValueOnce({ ok: true, start: "running" })
    askForWindow.mockResolvedValue(true)
    const { result } = renderHook(() => useAgentTaskGesture())
    await expect(result.current.send(task, start)).resolves.toEqual({ ok: true, start: "running" })
    expect(askForWindow).toHaveBeenCalledWith("task-1")
    expect(mockDispatch).toHaveBeenCalledTimes(2)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("stays as it is when they choose none", async () => {
    mockDispatch.mockResolvedValue(gone)
    askForWindow.mockResolvedValue(false)
    const { result } = renderHook(() => useAgentTaskGesture())
    await expect(result.current.send(task, start)).resolves.toEqual(gone)
    expect(mockDispatch).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("is put right on the computer that has the window", async () => {
    mockProfile = "mobile-companion"
    mockDispatch.mockResolvedValue(gone)
    const { result } = renderHook(() => useAgentTaskGesture())
    await result.current.send(task, start)
    expect(askForWindow).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Studio"))
  })
})

it("says when a start was accepted but waits", async () => {
  mockDispatch.mockResolvedValue({ ok: true, start: "queued" })
  const { result } = renderHook(() => useAgentTaskGesture())
  await result.current.send(task, start)
  expect(toast.success).toHaveBeenCalledWith("Queued. It starts when a slot is free.")
})

it.each<[HostProfile, boolean, boolean]>([
  ["desktop", false, false],
  ["desktop", true, true],
  ["mobile-companion", false, true],
  ["cloud-companion", false, true],
])("knows that %s (driving a Host: %s) holds a copy: %s", (profile, drives, remote) => {
  mockProfile = profile
  mockDrivesHost = drives
  expect(renderHook(() => useAgentTaskGesture()).result.current.remote).toBe(remote)
})

it("names the computer that did it", async () => {
  mockProfile = "mobile-companion"
  mockDispatch.mockResolvedValue({ ok: true, remote: true, start: "running" })
  const { result, rerender } = renderHook(() => useAgentTaskGesture())
  await result.current.send(task, start)
  expect(toast.success).toHaveBeenCalledWith("Started on Studio.")
  expect(result.current.hostLabel).toBe("Studio")
  mockHostName = undefined
  rerender()
  await result.current.send(task, { kind: "comment", text: "x" })
  expect(toast.success).toHaveBeenLastCalledWith("Note added on the other computer.")
  expect(result.current.hostLabel).toBe("Another computer")
  // Accepted there is not started there.
  mockDispatch.mockResolvedValue({ ok: true, remote: true, start: "queued" })
  await result.current.send(task, start)
  expect(toast.success).toHaveBeenLastCalledWith(
    "Queued on the other computer. It starts when a slot is free."
  )
})

it.each<[Extract<AgentTaskGestureOutcome, { ok: false }>, string]>([
  [{ ok: false, reason: "illegal-transition" }, "A task can't move from that column to this one."],
  [{ ok: false, reason: "verdict-required" }, "Open the result to accept or reject it."],
  [
    { ok: false, reason: "not-startable", status: "blocked" },
    'The task cannot start while it is "Blocked".',
  ],
  [
    { ok: false, reason: "not-startable" },
    "The task did not start. Open it on the computer that runs it.",
  ],
  [
    { ok: false, reason: "expired" },
    "There is a newer result, or this one was already decided. Look at it again.",
  ],
  [{ ok: false, reason: "consent", consentCode: "AB12" }, "Allow this on Studio first. Code: AB12"],
  [{ ok: false, reason: "consent" }, "Allow this on Studio first."],
  [{ ok: false, reason: "offline" }, "Could not reach Studio. Nothing was changed."],
  [
    { ok: false, reason: "unanswered" },
    "No answer from Studio. Check the task before you try again.",
  ],
  [{ ok: false, reason: "did-not-start" }, "The task did not start. Try again."],
  [{ ok: false, reason: "schedule-refused" }, "The schedule did not accept the change. Try again."],
  [
    { ok: false, reason: "not-started" },
    "Your decision is kept, but the next attempt did not start. Start it again from the card.",
  ],
  [
    { ok: false, reason: "not-delivered" },
    "The Agent did not take the message. Keep it for the next attempt instead.",
  ],
  [{ ok: false, reason: "failed", message: "disk full" }, "Task action failed: disk full"],
  [{ ok: false, reason: "failed" }, "The task did not change. Try again."],
])("says why it was refused: %j", async (outcome, text) => {
  mockDispatch.mockResolvedValue(outcome)
  const { result } = renderHook(() => useAgentTaskGesture())
  await expect(result.current.send(task, start)).resolves.toBe(outcome)
  expect(toast.error).toHaveBeenCalledWith(text)
  expect(toast.success).not.toHaveBeenCalled()
})

it("does not call a stop that is still on its way refused", async () => {
  mockDispatch.mockResolvedValue({ ok: false, reason: "still-running" })
  const { result } = renderHook(() => useAgentTaskGesture())
  await result.current.send(task, { kind: "move", to: "paused" })
  expect(toast.info).toHaveBeenCalledWith(
    "The Agent has not stopped yet. The task changes once it has."
  )
  expect(toast.error).not.toHaveBeenCalled()
})

it("says what became of words sent to another computer", async () => {
  mockProfile = "mobile-companion"
  mockDispatch.mockResolvedValue({ ok: true, remote: true })
  const { result } = renderHook(() => useAgentTaskGesture())
  await result.current.send(task, { kind: "comment", text: "x", sendTo: "agent" })
  expect(toast.success).toHaveBeenLastCalledWith("Sent to the Agent on Studio.")
  await result.current.send(task, { kind: "comment", text: "x", sendTo: "next" })
  expect(toast.success).toHaveBeenLastCalledWith("Kept on Studio for the next attempt.")
  await result.current.send(task, { kind: "continue", as: "rework", attemptId: "a1", reason: "x" })
  expect(toast.success).toHaveBeenLastCalledWith("Started again on Studio.")
})
