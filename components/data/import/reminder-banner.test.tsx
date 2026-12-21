import { fireEvent, render, screen } from "@testing-library/react"

import { ReminderBanner } from "./reminder-banner"

const mockSave = jest.fn(async () => undefined)
let mockSettings: { backupReminderDays?: number; backupReminderDismissedAt?: number } | null = null
let mockLatest: { completedAt: number } | null = null

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values?.days !== undefined ? `${key}:${String(values.days)}` : key,
}))
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) =>
    selector({ settings: mockSettings, save: mockSave }),
}))
jest.mock("@/hooks/data/use-backup-history", () => ({
  useLatestSuccessfulBackup: () => mockLatest,
}))

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 20, 12)

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
  mockSave.mockClear()
  mockSettings = { backupReminderDays: 7 }
  mockLatest = null
})

afterEach(() => {
  jest.useRealTimers()
})

it("stays hidden while the reminder is off or the last backup is recent", () => {
  mockSettings = { backupReminderDays: 0 }
  const { container, rerender } = render(<ReminderBanner />)
  expect(container).toBeEmptyDOMElement()

  mockSettings = { backupReminderDays: 7 }
  mockLatest = { completedAt: NOW - 2 * DAY_MS }
  rerender(<ReminderBanner />)
  expect(container).toBeEmptyDOMElement()
})

it("says when nothing was ever backed up", () => {
  render(<ReminderBanner />)
  expect(screen.getByText("title")).toBeInTheDocument()
  expect(screen.getByText("bodyNeverBackedUp")).toBeInTheDocument()
})

it("counts whole days since the last successful backup", () => {
  mockLatest = { completedAt: NOW - 10 * DAY_MS - 60_000 }
  render(<ReminderBanner />)
  expect(screen.getByText("bodyKnownLast:10")).toBeInTheDocument()
})

it("stays hidden inside the window after a dismissal and records a new dismissal on click", () => {
  mockSettings = { backupReminderDays: 7, backupReminderDismissedAt: NOW - DAY_MS }
  const { container, rerender } = render(<ReminderBanner />)
  expect(container).toBeEmptyDOMElement()

  mockSettings = { backupReminderDays: 7 }
  rerender(<ReminderBanner />)
  fireEvent.click(screen.getByRole("button", { name: "dismiss" }))
  expect(mockSave).toHaveBeenCalledWith({ backupReminderDismissedAt: NOW })
})
