
import * as personalSinkHost from "@/lib/execution/personal-sink"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { NotificationRecord } from "@/types/notifications"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${ns}.${key}:${JSON.stringify(vals)}` : `${ns}.${key}`,
  useFormatter: () => ({ relativeTime: () => "now" }),
  useNow: () => new Date("2024-01-01T00:00:00Z"),
}))

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

const toastError = jest.fn()
const toastInfo = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    error: (...a: unknown[]) => toastError(...a),
    info: (...a: unknown[]) => toastInfo(...a),
  },
}))

const listDone = jest.fn().mockResolvedValue([])
jest.mock("@/lib/db/notifications", () => ({
  listNotifications: (...a: unknown[]) => listDone(...a),
}))

const dispatchCmd = jest.fn()
jest.mock("@/lib/notifications/action-registry", () => ({
  dispatchNotificationCommand: (...a: unknown[]) => dispatchCmd(...a),
  notificationActionFailureMessageKey: jest.requireActual("@/lib/notifications/action-registry")
    .notificationActionFailureMessageKey,
}))

const hook = {
  items: [] as NotificationRecord[],
  markSeen: jest.fn(),
  markVisibleSeen: jest.fn().mockResolvedValue(undefined),
  markRead: jest.fn(),
  markDone: jest.fn(),
  restore: jest.fn().mockResolvedValue(undefined),
  markAllRead: jest.fn(),
  snooze: jest.fn(),
  remove: jest.fn().mockResolvedValue(undefined),
  sourceFilter: undefined as string | undefined,
  setSourceFilter: jest.fn(),
  refresh: jest.fn().mockResolvedValue(undefined),
}
jest.mock("@/hooks/notifications/use-notifications", () => ({ useNotifications: () => hook }))

import { registerPushTapRouter } from "@/lib/companion/push-host"
import { NotificationFeedMobile } from "./notification-feed-mobile"

function rec(over: Partial<NotificationRecord> = {}): NotificationRecord {
  return { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
    id: "n1",
    source: "connector",
    level: "info",
    title: "Hello",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    readState: "unseen",
    count: 1,
    directed: false,
    deliveredVia: ["center"],
    ...over,
  }
}

const nativeObserver = globalThis.IntersectionObserver
let visible: (rows: Element[]) => void

beforeEach(() => {
  globalThis.IntersectionObserver = class extends nativeObserver {
    constructor(callback: IntersectionObserverCallback) {
      super(callback)
      visible = (rows) =>
        callback(
          rows.map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry),
          this
        )
    }
  }
  jest.clearAllMocks()
  hook.items = []
  hook.sourceFilter = undefined
  listDone.mockResolvedValue([])
})

afterEach(() => {
  globalThis.IntersectionObserver = nativeObserver
})

it("defers reading and navigation until the sending Host accepts the tap", async () => {
  hook.items = [
    rec({ id: "other", title: "From A", href: "/?session=a", meta: { pushDeviceId: "device-A" } }),
  ]
  let allow!: () => void
  const route = jest.fn((_device: string, open: () => void) => {
    allow = open
  })
  const dispose = registerPushTapRouter(route)
  try {
    render(<NotificationFeedMobile />)
    await userEvent.click(screen.getByText("From A"))
    expect(route).toHaveBeenCalledWith("device-A", expect.any(Function))
    expect(hook.markRead).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    allow()
    expect(hook.markRead).toHaveBeenCalledWith("other")
    expect(push).toHaveBeenCalledWith("/?session=a")
  } finally {
    dispose()
  }
})

it("batches only intersecting rows and skips pending marks across unrelated updates", () => {
  hook.items = Array.from({ length: 20 }, (_, i) => rec({ id: String(i) }))
  const view = render(<NotificationFeedMobile />)
  const rows = screen.getAllByTestId("notification-item")
  expect(hook.markSeen).not.toHaveBeenCalled()
  expect(hook.markVisibleSeen).not.toHaveBeenCalled()
  visible(rows.slice(0, 5))
  for (let i = 0; i < 5; i++) {
    hook.items = hook.items.map((r, j) => (i === j ? { ...r, readState: "seen" } : r))
    view.rerender(<NotificationFeedMobile />)
    visible(rows.slice(i + 1, 5))
  }
  expect(hook.markVisibleSeen.mock.calls).toEqual([[["0", "1", "2", "3", "4"]]])
  visible(rows.slice(5, 7))
  expect(hook.markVisibleSeen).toHaveBeenLastCalledWith(["5", "6"])
})

it("shows the empty state when there are no notifications", () => {
  render(<NotificationFeedMobile />)
  expect(screen.getByTestId("notification-feed-empty")).toBeInTheDocument()
})

it("carries no heading of its own, because the page header already names it", () => {
  // The page said "Notifications" three times: the sticky header, this feed's
  // own title, and the section under it. The actions keep their aria labels.
  hook.items = []
  const { container } = render(<NotificationFeedMobile />)
  expect(container.textContent).not.toContain("center.title")
  expect(
    screen.getByRole("button", { name: "notificationCenter.center.markAllRead" })
  ).toBeInTheDocument()
})

it("refreshes the feed on mount", () => {
  render(<NotificationFeedMobile />)
  expect(hook.refresh).toHaveBeenCalled()
})

it("renders items and shows the row menu without hover (touch)", () => {
  hook.items = [rec({ title: "Alpha" })]
  render(<NotificationFeedMobile />)
  expect(screen.getByText("Alpha")).toBeInTheDocument()
  const menu = screen.getByRole("button", { name: "notificationCenter.center.itemActions" })
  expect(menu.className).toContain("opacity-100")
  expect(menu.className).not.toContain("opacity-0")
})

it("mark-all-read calls the store", async () => {
  hook.items = [rec()]
  render(<NotificationFeedMobile />)
  await userEvent.click(screen.getByRole("button", { name: "notificationCenter.center.markAllRead" }))
  expect(hook.markAllRead).toHaveBeenCalled()
})

it("opening a notification navigates and marks read", async () => {
  hook.items = [rec({ id: "a", title: "Alpha", href: "/inbox/c/x" })]
  render(<NotificationFeedMobile />)
  await userEvent.click(screen.getByText("Alpha"))
  expect(hook.markRead).toHaveBeenCalledWith("a")
  expect(push).toHaveBeenCalledWith("/inbox/c/x")
})

it("refresh button re-pulls", async () => {
  render(<NotificationFeedMobile />)
  await userEvent.click(
    screen.getByRole("button", { name: "notificationCenter.center.refresh" })
  )
  expect(hook.refresh).toHaveBeenCalledTimes(2) // mount + click
})

it("marks visible unseen items seen, filters by source, and restores archived items on mobile (F22, F20)", async () => {
  const user = userEvent.setup()
  hook.items = [
    rec({
      id: "unseen-1",
      source: "scheduler",
      title: "Scheduled",
      readState: "unseen",
      actions: [{ id: "act", label: "Run", command: "run.now" }],
    }),
    rec({ id: "read-1", source: "connector", title: "Message", readState: "read" }),
  ]
  dispatchCmd.mockResolvedValueOnce({ ok: false, error: "nope" })
  render(<NotificationFeedMobile />)

  visible(screen.getAllByTestId("notification-item"))
  expect(hook.markVisibleSeen).toHaveBeenCalledWith(["unseen-1"])
  expect(hook.markVisibleSeen).toHaveBeenCalledTimes(1)

  // Failed action keeps row unread and toasts error (F20):
  await user.click(screen.getByRole("button", { name: "Run" }))
  expect(hook.markRead).not.toHaveBeenCalled()
  expect(toastError).toHaveBeenCalledWith("notificationCenter.center.actionFailed")

  // A refusal that names its reason says so, and still leaves the row unread (B03):
  dispatchCmd.mockResolvedValueOnce({ ok: false, reason: "already-handled", error: "x" })
  await user.click(screen.getByRole("button", { name: "Run" }))
  expect(toastInfo).toHaveBeenCalledWith("notificationCenter.center.actionAlreadyHandled")
  expect(hook.markRead).not.toHaveBeenCalled()

  // Source filter dropdown (F22):
  await user.click(screen.getByRole("button", { name: "notificationCenter.center.filterAll" }))
  await user.click(
    await screen.findByRole("menuitemcheckbox", { name: "notificationCenter.sources.scheduler" })
  )
  expect(hook.setSourceFilter).toHaveBeenCalledWith("scheduler")

  // Archived view + restore (F22):
  listDone.mockResolvedValueOnce([
    rec({ id: "arch-1", title: "Archived mobile", readState: "done" }),
  ])
  await user.click(screen.getByRole("button", { name: "notificationCenter.center.archived" }))
  expect(await screen.findByText("Archived mobile")).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "notificationCenter.center.itemActions" }))
  await user.click(await screen.findByText("notificationCenter.center.restore"))
  expect(hook.restore).toHaveBeenCalledWith("arch-1")
})
