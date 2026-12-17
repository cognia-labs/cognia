import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${ns}.${key}:${JSON.stringify(vals)}` : `${ns}.${key}`,
}))

const counts = { directedUnread: 0, ambientUnseen: 0 }
jest.mock("@/hooks/notifications/use-notifications", () => ({ useNotifications: () => counts }))

let mockBadgeEnabled = true
let mockSoundPrefs: Record<string, unknown> = {}
const saveSettings = jest.fn().mockResolvedValue(undefined)
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (sel: (s: unknown) => unknown) =>
    sel({
      settings: {
        notificationPreferences: { badge: mockBadgeEnabled, ...mockSoundPrefs },
      },
      save: (...args: unknown[]) => saveSettings(...args),
    }),
}))

// Stub the heavy center so the bell test stays focused on the badge/trigger.
jest.mock("./notification-center", () => ({
  NotificationCenter: ({
    onNavigate,
    soundMuted,
    onToggleSoundMute,
  }: {
    onNavigate?: () => void
    soundMuted?: boolean
    onToggleSoundMute?: () => void
  }) => (
    <div>
      <button type="button" data-testid="center-stub" onClick={onNavigate}>
        Center
      </button>
      <button
        type="button"
        data-testid="center-mute-stub"
        aria-pressed={soundMuted}
        onClick={onToggleSoundMute}
      >
        Mute
      </button>
    </div>
  ),
}))

import { requestNotificationCenter } from "@/lib/notifications/center-request"

import { NotificationBell } from "./notification-bell"

beforeEach(() => {
  counts.directedUnread = 0
  counts.ambientUnseen = 0
  mockBadgeEnabled = true
  mockSoundPrefs = {}
  saveSettings.mockClear()
})

it("shows no badge when there is nothing unread", () => {
  render(<NotificationBell />)
  expect(screen.queryByTestId("notification-badge-count")).not.toBeInTheDocument()
  expect(screen.queryByTestId("notification-badge-dot")).not.toBeInTheDocument()
})

it("shows a red numeric badge for directed-unread", () => {
  counts.directedUnread = 3
  render(<NotificationBell />)
  expect(screen.getByTestId("notification-badge-count")).toHaveTextContent("3")
  expect(screen.queryByTestId("notification-badge-dot")).not.toBeInTheDocument()
})

it("caps the numeric badge at 99+", () => {
  counts.directedUnread = 250
  render(<NotificationBell />)
  expect(screen.getByTestId("notification-badge-count")).toHaveTextContent("99+")
})

it("shows an ambient dot when there is only ambient activity", () => {
  counts.ambientUnseen = 5
  render(<NotificationBell />)
  expect(screen.getByTestId("notification-badge-dot")).toBeInTheDocument()
  expect(screen.queryByTestId("notification-badge-count")).not.toBeInTheDocument()
})

it("directed badge takes precedence over the ambient dot", () => {
  counts.directedUnread = 1
  counts.ambientUnseen = 5
  render(<NotificationBell />)
  expect(screen.getByTestId("notification-badge-count")).toBeInTheDocument()
  expect(screen.queryByTestId("notification-badge-dot")).not.toBeInTheDocument()
})

it("opens the center on click", async () => {
  render(<NotificationBell />)
  await userEvent.click(screen.getByTestId("status-notifications"))
  expect(await screen.findByTestId("center-stub")).toBeInTheDocument()
})

it("constrains the popover content to the viewport", async () => {
  render(<NotificationBell />)
  await userEvent.click(screen.getByTestId("status-notifications"))
  const content = await screen.findByTestId("center-stub")
  expect(content.parentElement?.parentElement).toHaveClass(
    "max-w-[calc(100vw-0.5rem)]",
    "overflow-hidden",
    "p-0"
  )
})

it("closes the popover after the center navigates", async () => {
  render(<NotificationBell />)
  await userEvent.click(screen.getByTestId("status-notifications"))
  await userEvent.click(await screen.findByTestId("center-stub"))
  expect(screen.queryByTestId("center-stub")).not.toBeInTheDocument()
})

it("labels the trigger with the unread count when directed", () => {
  counts.directedUnread = 2
  render(<NotificationBell />)
  expect(
    screen.getByRole("button", { name: 'notificationCenter.bell.unreadAria:{"count":2}' })
  ).toBeInTheDocument()
})

it("opens the center when another surface asks for it", async () => {
  render(<NotificationBell />)
  expect(screen.queryByTestId("center-stub")).not.toBeInTheDocument()
  let handled = false
  act(() => {
    handled = requestNotificationCenter()
  })
  expect(handled).toBe(true)
  expect(await screen.findByTestId("center-stub")).toBeInTheDocument()
})

it("stops answering center requests once unmounted", () => {
  const { unmount } = render(<NotificationBell />)
  unmount()
  expect(requestNotificationCenter()).toBe(false)
})

it("hides both numeric and ambient dot badges when notificationPreferences.badge is false (F17)", () => {
  mockBadgeEnabled = false
  counts.directedUnread = 4
  counts.ambientUnseen = 2
  render(<NotificationBell />)
  expect(screen.queryByTestId("notification-badge-count")).not.toBeInTheDocument()
  expect(screen.queryByTestId("notification-badge-dot")).not.toBeInTheDocument()
})

it("wires quick-mute toggle to notificationPreferences and restores previous mode", async () => {
  mockSoundPrefs = { sound: true, soundMode: "all" }
  const { rerender } = render(<NotificationBell />)
  await userEvent.click(screen.getByTestId("status-notifications"))

  const muteBtn = await screen.findByTestId("center-mute-stub")
  expect(muteBtn).toHaveAttribute("aria-pressed", "false")
  await userEvent.click(muteBtn)
  expect(saveSettings).toHaveBeenLastCalledWith({
    notificationPreferences: expect.objectContaining({
      sound: false,
      soundMode: "off",
      lastSoundMode: "all",
    }),
  })

  mockSoundPrefs = { sound: false, soundMode: "off", lastSoundMode: "all" }
  rerender(<NotificationBell />)
  const unmuteBtn = await screen.findByTestId("center-mute-stub")
  expect(unmuteBtn).toHaveAttribute("aria-pressed", "true")
  await userEvent.click(unmuteBtn)
  expect(saveSettings).toHaveBeenLastCalledWith({
    notificationPreferences: expect.objectContaining({
      sound: true,
      soundMode: "all",
    }),
  })
})
