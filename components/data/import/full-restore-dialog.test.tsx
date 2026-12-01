import { fireEvent, render, screen } from "@testing-library/react"
import { FullRestoreDialog } from "./full-restore-dialog"
import { useAccountSyncStore } from "@/stores/account-sync/account-sync-store"

const mockPick = jest.fn()
const mockApplyPreview = jest.fn()
let mockState: Record<string, unknown> = { status: "idle" }
jest.mock("@/hooks/data/use-import-flow", () => ({
  useImportFlow: () => ({
    state: mockState,
    pickFile: mockPick,
    applyPreview: mockApplyPreview,
    reset: jest.fn(),
  }),
}))

beforeEach(() => {
  mockState = { status: "idle" }
  mockPick.mockClear()
  mockApplyPreview.mockClear()
  useAccountSyncStore.getState().reset()
})

it("adapts restore settings to the card width and keeps file selection wired", () => {
  const { container } = render(<FullRestoreDialog />)
  expect(container.firstChild).toHaveClass("@container/full-restore", "[overflow-wrap:anywhere]")
  const trigger = screen.getByRole("combobox")
  expect(trigger).toHaveClass("max-w-full", "min-w-0")
  expect(trigger.parentElement?.parentElement).toHaveClass("@md/full-restore:grid-cols-2")
  fireEvent.click(screen.getByRole("button", { name: "Choose file…" }))
  expect(mockPick).toHaveBeenCalled()
})

it("offers restoreDeleted toggle under skip strategy and passes it on apply", () => {
  mockState = {
    status: "preview",
    pkg: {
      manifest: {
        version: "3.0",
        schemaVersion: 3,
        traceId: "t",
        exportedAt: "2026-01-01T00:00:00.000Z",
        appVersion: "1.0.0",
        backend: "web-dexie",
        integrity: { algorithm: "SHA-256", checksum: "abc" },
      },
      payload: {},
    },
  }
  render(<FullRestoreDialog />)
  const toggle = screen.getByText(/Restore previously deleted items/i)
  fireEvent.click(toggle)
  fireEvent.click(screen.getByRole("button", { name: /Apply/i }))
  expect(mockApplyPreview).toHaveBeenCalledWith(
    expect.objectContaining({ mergeStrategy: "skip", restoreDeleted: true })
  )
})
