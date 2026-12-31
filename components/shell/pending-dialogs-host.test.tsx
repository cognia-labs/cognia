import { render, screen } from "@testing-library/react"
import { loggers } from "@cognia/logging"
import { PendingDialogsHost } from "./pending-dialogs-host"

const mockState = {
  active: false,
  gates: [] as number[],
  pendingReportRequest: false,
  used: false,
  drop: jest.fn(),
}
jest.mock("@/stores/agent/ask-user-store", () => ({
  useAskUserStore: (select: (s: typeof mockState) => boolean) => select(mockState),
}))
jest.mock("@/stores/agent/pending-gates-store", () => ({
  usePendingGatesStore: (select: (s: typeof mockState) => boolean) => select(mockState),
}))
jest.mock("@/lib/voice/live/call-request", () => ({
  useLiveVoiceCallRequests: (select: (s: typeof mockState) => boolean) => select(mockState),
}))
jest.mock("@/stores/ui", () => ({
  useUIStore: (select: (s: typeof mockState) => boolean) => select(mockState),
}))
let mockBroken = false
jest.mock("next/dynamic", () => (load: () => unknown) => {
  const isCall = String(load).includes("live-voice-dialog")
  return function Chunk() {
    if (isCall && mockBroken) throw new Error("Loading chunk 7 failed")
    return <div role="dialog" />
  }
})
const mockToastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (text: string) => mockToastError(text) } }))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

it("mounts the matching dialog chunks only while requests are pending", () => {
  const { rerender } = render(<PendingDialogsHost />)
  expect(screen.queryAllByRole("dialog")).toHaveLength(0)
  mockState.gates.push(1, 2)
  rerender(<PendingDialogsHost />)
  expect(screen.getAllByRole("dialog")).toHaveLength(1)
  mockState.active = true
  mockState.pendingReportRequest = true
  rerender(<PendingDialogsHost />)
  expect(screen.getAllByRole("dialog")).toHaveLength(3)
  mockState.gates.length = 0
  mockState.active = mockState.pendingReportRequest = false
  rerender(<PendingDialogsHost />)
  expect(screen.queryAllByRole("dialog")).toHaveLength(0)
})

it("holds the live voice call from the first time one is asked for", () => {
  mockState.used = true
  render(<PendingDialogsHost />)
  expect(screen.getAllByRole("dialog")).toHaveLength(1)
  mockState.used = false
})

it("keeps the approvals and questions up when the call breaks, and says so", () => {
  const quiet = [
    jest.spyOn(console, "error").mockImplementation(() => {}),
    jest.spyOn(loggers.app, "error").mockImplementation(() => {}),
  ]
  mockState.gates.push(1)
  const { rerender } = render(<PendingDialogsHost />)
  mockState.used = mockBroken = true
  rerender(<PendingDialogsHost />)

  expect(mockToastError).toHaveBeenCalledWith("errors.crashed")
  expect(mockState.drop).toHaveBeenCalledTimes(1)
  expect(screen.getAllByRole("dialog")).toHaveLength(1)
  mockState.used = mockBroken = false
  mockState.gates.length = 0
  for (const spy of quiet) spy.mockRestore()
})
