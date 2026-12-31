/** @jest-environment jsdom */
import { act, render } from "@testing-library/react"

let mockIsDesktop = true
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockIsDesktop }))
let hear: ((taken: object) => void) | undefined
const leave = jest.fn()
jest.mock("@/lib/agent-tasks/takeover", () => ({
  onTakeover: (listener: typeof hear) => {
    hear = listener
    return leave
  },
}))
const over = jest.fn(async () => undefined)
const tell = jest.fn(async (..._args: unknown[]) => over)
jest.mock("@/lib/automation/ask-person", () => ({
  tellPersonAsked: (...args: unknown[]) => tell(...args),
}))
let mockSessions: Record<string, { status: string }> = {}
let changed: ((state: object) => void) | undefined
const leaveStore = jest.fn()
jest.mock("@/stores/chat", () => ({
  useChatStore: {
    getState: () => ({ sessions: mockSessions }),
    subscribe: (listener: typeof changed) => {
      changed = listener
      return leaveStore
    },
  },
}))
const toast = { info: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    info: (...args: unknown[]) => toast.info(...args),
    error: (...args: unknown[]) => toast.error(...args),
  },
}))
jest.mock("next-intl", () => {
  const t = (key: string, values?: { title?: string }) =>
    values?.title ? `${key}: ${values.title}` : key
  return { useTranslations: () => t }
})

import { DesktopTakeoverInitializer } from "./desktop-takeover-initializer"

const task = { title: "Fill the form" }
const chats = async (sessions: typeof mockSessions) => {
  mockSessions = sessions
  await act(async () => changed!({ sessions }))
}

beforeEach(() => {
  jest.clearAllMocks()
  mockIsDesktop = true
  mockSessions = {}
  hear = undefined
  changed = undefined
})

it.each([
  [{ task, now: "paused" }, "info", ["paused: Fill the form", { description: "pausedHelp" }]],
  [{ task, now: "stopping" }, "info", ["stopping: Fill the form", { description: "stoppingHelp" }]],
  [{ task, now: "not-paused" }, "error", ["notPaused", { description: "notPausedHelp" }]],
  // A turn the person wrote themself has no task to pause.
  [{}, "info", ["byHand", { description: "byHandHelp" }]],
] as const)("says what became of the work: %j", (taken, kind, said) => {
  render(<DesktopTakeoverInitializer />)
  hear!(taken)
  expect(toast[kind].mock.calls).toEqual([said])
})

it("says nothing of a task that had just ended", () => {
  render(<DesktopTakeoverInitializer />)
  hear!({ task, now: "ended" })
  expect(toast.info).not.toHaveBeenCalled()
  expect(toast.error).not.toHaveBeenCalled()
})

it("tells the desktop of a chat for as long as it waits for an approval", async () => {
  mockSessions = { a: { status: "streaming" }, b: { status: "awaiting_approval" } }
  const { unmount } = render(<DesktopTakeoverInitializer />)
  expect(tell.mock.calls.map(([chatId]) => chatId)).toEqual(["b"])
  await chats({ a: { status: "awaiting_approval" }, b: { status: "awaiting_approval" } })
  expect(tell.mock.calls.map(([chatId]) => chatId)).toEqual(["b", "a"])
  expect(over).not.toHaveBeenCalled()
  await chats({ a: { status: "streaming" }, b: { status: "awaiting_approval" } })
  expect(over).toHaveBeenCalledTimes(1)
  // Asked again, it is another question.
  await chats({ a: { status: "awaiting_approval" }, b: { status: "awaiting_approval" } })
  expect(tell.mock.calls[2][1]).not.toBe(tell.mock.calls[1][1])
  unmount()
  await act(async () => undefined)
  expect(over).toHaveBeenCalledTimes(3)
  expect(leaveStore).toHaveBeenCalled()
  expect(leave).toHaveBeenCalled()
})

it("does nothing outside the desktop app", () => {
  mockIsDesktop = false
  render(<DesktopTakeoverInitializer />)
  expect(hear).toBeUndefined()
  expect(changed).toBeUndefined()
})
