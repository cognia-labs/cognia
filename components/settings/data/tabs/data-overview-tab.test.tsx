/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { render, screen } from "@testing-library/react"
import { DataOverviewTab } from "./data-overview-tab"
import userEvent from "@testing-library/user-event"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { StorageStats } from "@/lib/storage"

let mockStats: StorageStats | null = null
const mockRefresh = jest.fn()
const mockCleanup = { request: jest.fn(async () => {}), isRunning: false }
const mockUseCategoryCleanup = jest.fn((_onCleaned: () => void) => mockCleanup)
jest.mock("@/components/data/storage/category-cleanup", () => ({
  canCleanCategory: () => true,
  useCategoryCleanup: (onCleaned: () => void) => mockUseCategoryCleanup(onCleaned),
  CategoryCleanupDialog: () => <div data-testid="category-cleanup-dialog" />,
}))
jest.mock("@/components/data/storage/storage-health-display", () => ({
  StorageHealthDisplay: ({ onCleanCategory }: { onCleanCategory: (category: string) => void }) => (
    <button type="button" onClick={() => onCleanCategory("canvas")}>
      suggested
    </button>
  ),
}))

let mockSnapshot: unknown = null
jest.mock("@/lib/storage/retention", () => ({ getStorageRetentionSnapshot: () => mockSnapshot }))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
jest.mock("@/hooks/data/use-backup-history", () => ({
  useBackupHistory: () => [],
  useLatestSuccessfulBackup: () => null,
  clearBackupHistory: jest.fn(),
  deleteBackupHistory: jest.fn(),
}))
jest.mock("@/hooks/storage", () => ({
  useStorageBreakdown: () => ({
    stats: mockStats,
    health: null,
    isLoading: false,
    refresh: mockRefresh,
    formatBytes: String,
  }),
}))
jest.mock("@/components/data/shared/storage-usage-display", () => ({
  StorageUsageDisplay: () => null,
}))
jest.mock("@/components/data/import/reminder-banner", () => ({ ReminderBanner: () => null }))
jest.mock("@/components/data/storage/local-persistence-visibility-panel", () => ({
  LocalPersistenceVisibilityPanel: () => null,
}))
jest.mock("@/components/settings/data/credential-inventory-card", () => ({
  CredentialInventoryCard: () => null,
}))

beforeEach(() => {
  mockSnapshot = null
  mockStats = null
  jest.clearAllMocks()
})

it("shows unknown when this runtime has no sweep evidence", async () => {
  render(<DataOverviewTab />)
  expect(await screen.findByText("retentionHealth.unknown")).toBeInTheDocument()
  expect(screen.getByText("retentionHealth.title").closest("details")).not.toHaveAttribute("open")
})

it("renders failed and partial stages in passive details without error content", async () => {
  mockSnapshot = {
    completedAt: 1000,
    results: [
      {
        id: "mediaGenerationJobs",
        removed: 1,
        status: "partial",
        reason: "file-delete-failed",
        stages: [{ id: "files", removed: 0, status: "failed", reason: "prune-failed" }],
      },
    ],
  }
  render(<DataOverviewTab />)
  expect(await screen.findByText(/retentionHealth\.status\.partial/)).toBeInTheDocument()
  expect(screen.getByText(/retentionHealth\.status\.failed/)).toBeInTheDocument()
  expect(screen.getByText(/retentionHealth\.reasons\.file-delete-failed/)).toBeInTheDocument()
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})

it("cleans a category from the breakdown or a suggestion through the shared flow", async () => {
  mockStats = {
    total: { used: 100, quota: 1000, usagePercent: 10 },
    indexedDB: { used: 100 },
    localStorage: { used: 0 },
    generatedAt: 1,
    byCategory: [
      {
        category: "backupHistory",
        displayName: "Backup history",
        itemCount: 1,
        totalSize: 100,
        sources: ["backupHistory"],
      },
    ],
  }
  const user = userEvent.setup()
  render(
    <TooltipProvider>
      <DataOverviewTab />
    </TooltipProvider>
  )
  expect(mockUseCategoryCleanup).toHaveBeenLastCalledWith(mockRefresh)
  expect(screen.getByTestId("category-cleanup-dialog")).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "viewDetails" }))
  await user.click(screen.getByRole("button", { name: "clearCategory" }))
  expect(mockCleanup.request).toHaveBeenLastCalledWith("backupHistory")
  await user.click(screen.getByRole("button", { name: "suggested" }))
  expect(mockCleanup.request).toHaveBeenLastCalledWith("canvas")
})
