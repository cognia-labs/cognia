import { render, screen } from "@testing-library/react"
import { PendingDialogs } from "./pending-dialogs"

const mockState = { pendingReportRequest: false }
jest.mock("@/stores/ui", () => ({
  useUIStore: (select: (s: typeof mockState) => boolean) => select(mockState),
}))

it("mounts a pending report without displacing the other dialogs", () => {
  const dialogs = () => (
    <PendingDialogs reportHost={<div role="alertdialog" />}>
      <div role="dialog" />
    </PendingDialogs>
  )
  const { rerender } = render(dialogs())
  const existing = screen.getByRole("dialog")
  expect(screen.queryByRole("alertdialog")).toBeNull()
  mockState.pendingReportRequest = true
  rerender(dialogs())
  expect(screen.getByRole("alertdialog")).toBeInTheDocument()
  expect(screen.getByRole("dialog")).toBe(existing)
})
