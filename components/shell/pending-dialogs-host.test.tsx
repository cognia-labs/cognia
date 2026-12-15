import { render, screen } from "@testing-library/react"
import { PendingDialogsHost } from "./pending-dialogs-host"

const mockState = { active: false, gates: [] as number[], pendingReportRequest: false }
jest.mock("@/stores/agent/ask-user-store", () => ({
  useAskUserStore: (select: (s: typeof mockState) => boolean) => select(mockState),
}))
jest.mock("@/stores/agent/pending-gates-store", () => ({
  usePendingGatesStore: (select: (s: typeof mockState) => boolean) => select(mockState),
}))
jest.mock("@/stores/ui", () => ({
  useUIStore: (select: (s: typeof mockState) => boolean) => select(mockState),
}))
jest.mock(
  "next/dynamic",
  () => () =>
    function Chunk() {
      return <div role="dialog" />
    }
)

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
