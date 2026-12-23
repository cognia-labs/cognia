/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"
import { StorageHealthDisplay } from "./storage-health-display"
import { suggestCleanup, type StorageCategoryInfo, type StorageHealth } from "@/lib/storage"

// next-intl is mocked globally in jest.setup with the real English messages.
beforeAll(() => {
  Object.assign(
    jest.requireActual("@/i18n/messages/en.json").settings.data,
    jest.requireActual("@/i18n/messages/en/settings/data.json")
  )
})
jest.mock("@/lib/storage", () => ({ suggestCleanup: jest.fn(() => []) }))

const backups: StorageCategoryInfo = {
  category: "backupHistory",
  displayName: "Backup history",
  itemCount: 12,
  totalSize: 2048,
  sources: ["backupHistory"],
}

function renderHealth(health: StorageHealth | null, disabled = false) {
  const onCleanCategory = jest.fn()
  const utils = render(
    <StorageHealthDisplay
      health={health}
      categories={[backups]}
      formatBytes={(n) => `${n} B`}
      onCleanCategory={onCleanCategory}
      disabled={disabled}
    />
  )
  return { ...utils, onCleanCategory }
}

beforeEach(() => jest.mocked(suggestCleanup).mockReset().mockReturnValue([]))

it("renders nothing without a measurement", () => {
  expect(renderHealth(null).container.firstChild).toBeNull()
})

it("renders the healthy state without issues", () => {
  renderHealth({ status: "healthy", usagePercent: 12.345 })
  expect(screen.getByText("Healthy")).toBeInTheDocument()
  expect(screen.getByText("Your storage is in good condition.")).toBeInTheDocument()
  expect(screen.getByText("12.3% used")).toBeInTheDocument()
  expect(screen.queryByText("Issues")).toBeNull()
})

it("renders unknown quota without a healthy message or a fabricated percentage", () => {
  renderHealth({ status: "unknown", usagePercent: 0 })
  expect(screen.getByText("Unknown")).toBeInTheDocument()
  expect(screen.queryByText("Healthy")).toBeNull()
  expect(screen.queryByText(/0.0%/)).toBeNull()
})

it.each([
  ["warning", "Clean up what you no longer need."],
  ["critical", "Free up space now, or new data may not be saved."],
] as const)("says how full a %s origin is and what to do", (status, advice) => {
  renderHealth({ status, usagePercent: 82.14 })
  expect(screen.getByText("Storage is 82.1% full.")).toBeInTheDocument()
  expect(screen.getByText(advice)).toBeInTheDocument()
})

it("turns each suggestion into the cleanup of its category, without promising savings", () => {
  jest.mocked(suggestCleanup).mockReturnValue([{ ...backups, estimated: true }])
  const { onCleanCategory } = renderHealth({ status: "healthy", usagePercent: 5 })
  expect(suggestCleanup).toHaveBeenCalledWith([backups])
  expect(screen.getByText("12 rows · ≈ 2048 B")).toBeInTheDocument()
  expect(screen.queryByText(/saving/i)).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Clean up Backup history" }))
  expect(onCleanCategory).toHaveBeenCalledWith("backupHistory")
})

it("holds its suggestions while a cleanup runs", () => {
  jest.mocked(suggestCleanup).mockReturnValue([backups])
  renderHealth({ status: "healthy", usagePercent: 5 }, true)
  expect(screen.getByRole("button", { name: "Clean up Backup history" })).toBeDisabled()
})
